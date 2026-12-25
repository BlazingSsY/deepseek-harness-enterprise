/** Key-only client update endpoints and administrator release management routes. */
import { createHash } from 'node:crypto'
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { findActiveClientKeyId, recordClientKeyUsage } from '../db/repository.ts'
import type { AdminAuditRecorder } from '../services/audit-log-service.ts'
import type { AdminAuthorizationResult, AuthService } from '../services/auth-service.ts'
import type { ReleaseService, ReleaseServiceFailure, ReleaseServiceResult } from '../services/release-service.ts'
import type { ClientKeyId, EnterpriseUserId, ReleaseDto, ReleasePointerDto } from '../types.ts'
import { authenticateAdminRequest } from './admin-guard.ts'
import { readJsonObject, writeAuthResponse } from './auth-routes.ts'
import { serializeEnterpriseError, type EnterpriseErrorCode } from './errors.ts'
import { headerValue, streamFile, writeMethodNotAllowed, writeNotFound } from './range-stream.ts'

const RELEASES_PREFIX = '/admin/api/releases'

const ADMIN_AUTH_ERROR_CODES: Record<Exclude<AdminAuthorizationResult['kind'], 'authorized'>, EnterpriseErrorCode> = {
  unauthorized: 'unauthorized',
  token_expired: 'token_expired',
  account_disabled: 'account_disabled',
  admin_required: 'admin_required',
  password_change_required: 'password_change_required',
  unavailable: 'service_unavailable',
}

const RELEASE_ACTIONS = {
  publish: 'release.publish',
  rollback: 'release.rollback',
  deprecate: 'release.deprecate',
} as const

/**
 * Validate only the X-DSH-Client-Key installation header for client update endpoints.
 * @param db - Open enterprise database.
 * @param headers - Incoming request headers.
 * @param now - Current time in Unix milliseconds used to record key usage.
 * @returns The active client key ID, or undefined when absent or invalid.
 */
export function authenticateClientKeyOnly(
  db: DatabaseSync, headers: IncomingHttpHeaders, now: number,
): ClientKeyId | undefined {
  const key = headerValue(headers['x-dsh-client-key'])
  if (key === undefined) return undefined
  const keyId = findActiveClientKeyId(db, createHash('sha256').update(key).digest('hex'))
  if (keyId === undefined) return undefined
  recordClientKeyUsage(db, keyId, now)
  return keyId
}

function serviceFailure(result: ReleaseServiceFailure): Response {
  return serializeEnterpriseError(result.error, result.field === undefined ? {} : { field: result.field })
}

function recordAuditOk(
  audit: AdminAuditRecorder, adminUserId: EnterpriseUserId, action: string, targetId: string, summary?: string,
): void {
  audit.record({
    adminUserId,
    action,
    targetId,
    result: 'ok',
    ...(summary === undefined ? {} : { summary }),
  })
}

function recordAuditRejected(
  audit: AdminAuditRecorder, adminUserId: EnterpriseUserId, action: string, targetId: string, errorCode: EnterpriseErrorCode,
): void {
  audit.record({ adminUserId, action, targetId, result: 'rejected', errorCode })
}

function methodNotAllowed(allow: string): Response {
  const response = serializeEnterpriseError('method_not_allowed')
  response.headers.set('allow', allow)
  return response
}

function withMethod(
  req: IncomingMessage, method: string, handle: () => Promise<Response> | Response,
): Promise<Response> | Response {
  if (req.method !== method) return methodNotAllowed(method)
  return handle()
}

async function readJsonRoute(
  req: IncomingMessage,
  maxBytes: number,
  onInvalid: () => Response,
  handle: (body: Record<string, unknown>) => Promise<Response> | Response,
): Promise<Response> {
  const body = await readJsonObject(req, maxBytes)
  if (body === undefined) return onInvalid()
  return handle(body as Record<string, unknown>)
}

function decodeSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw)
  } catch {
    return undefined
  }
}

function guardedAdminRoute(
  auth: AuthService,
  respond: (req: IncomingMessage, userId: EnterpriseUserId) => Promise<Response> | Response,
): WebRoute['handler'] {
  return async (req, res) => {
    const guard = authenticateAdminRequest(auth, req.headers.authorization)
    if (guard.kind !== 'authorized') {
      req.resume()
      await writeAuthResponse(res, serializeEnterpriseError(ADMIN_AUTH_ERROR_CODES[guard.kind]))
      return
    }
    const response = await respond(req, guard.userId)
    req.resume()
    await writeAuthResponse(res, response)
  }
}

function createUpdatesHandler(
  db: DatabaseSync, service: ReleaseService, now: () => number,
): WebRoute['handler'] {
  return async (req, res) => {
    const url = new URL(req.url as string, 'http://x')
    const path = url.pathname
    if (path === '/updates/check') {
      if (req.method !== 'GET') {
        req.resume()
        await writeAuthResponse(res, methodNotAllowed('GET'))
        return
      }
      const keyId = authenticateClientKeyOnly(db, req.headers, now())
      if (keyId === undefined) {
        req.resume()
        await writeAuthResponse(res, serializeEnterpriseError('client_key_invalid'))
        return
      }
      req.resume()
      const result = service.checkUpdate(
        url.searchParams.get('targetKey'), url.searchParams.get('appVersion'), url.searchParams.get('revision'),
      )
      await writeAuthResponse(res, result.ok ? Response.json(result.value) : serviceFailure(result))
      return
    }

    const match = /^\/updates\/artifacts\/([^/]+)\/download$/u.exec(path)
    if (match === null) {
      writeNotFound(req, res)
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      writeMethodNotAllowed(req, res)
      return
    }
    const keyId = authenticateClientKeyOnly(db, req.headers, now())
    if (keyId === undefined) {
      req.resume()
      await writeAuthResponse(res, serializeEnterpriseError('client_key_invalid'))
      return
    }
    const artifactId = decodeSegment(match[1] as string)
    const download = artifactId === undefined ? undefined : await service.resolvePublishedArtifact(artifactId)
    if (download === undefined) {
      await writeAuthResponse(res, serializeEnterpriseError('not_found'))
      return
    }
    await streamFile(req, res, {
      path: download.path,
      filename: download.filename,
      size: download.size,
      mtimeMs: download.mtimeMs,
      contentType: 'application/octet-stream',
    })
  }
}

function createAdminReleasesHandler(
  auth: AuthService, service: ReleaseService, maxBytes: number, audit: AdminAuditRecorder,
): WebRoute['handler'] {
  const respond = async (req: IncomingMessage, adminUserId: EnterpriseUserId): Promise<Response> => {
    const pathname = new URL(req.url as string, 'http://x').pathname
    const rawSegments = pathname.slice(RELEASES_PREFIX.length).split('/').filter(segment => segment !== '')
    const segments: string[] = []
    for (const raw of rawSegments) {
      const decoded = decodeSegment(raw)
      if (decoded === undefined) return serializeEnterpriseError('not_found')
      segments.push(decoded)
    }

    if (segments.length === 0) {
      if (req.method === 'GET') return Response.json(service.list())
      if (req.method === 'POST') {
        return readJsonRoute(req, maxBytes, () => {
          recordAuditRejected(audit, adminUserId, 'release.create', '', 'invalid_request')
          return serializeEnterpriseError('invalid_request')
        }, (body) => {
          const result = service.createRelease(body, adminUserId)
          if (!result.ok) {
            recordAuditRejected(audit, adminUserId, 'release.create', '', result.error)
            return serviceFailure(result)
          }
          recordAuditOk(audit, adminUserId, 'release.create', result.value.id)
          return Response.json(result.value, { status: 201 })
        })
      }
      return methodNotAllowed('GET, POST')
    }

    if (segments[0] === 'uploads') {
      if (segments.length === 2) {
        const uploadId = segments[1] as string
        return withMethod(req, 'DELETE', async () => {
          const result = await service.cancelUpload(uploadId)
          if (!result.ok) {
            recordAuditRejected(audit, adminUserId, 'release.upload_cancel', uploadId, result.error)
            return serviceFailure(result)
          }
          recordAuditOk(audit, adminUserId, 'release.upload_cancel', uploadId)
          return Response.json(result.value)
        })
      }
      if (segments.length === 3 && segments[2] === 'complete') {
        const uploadId = segments[1] as string
        return withMethod(req, 'POST', () => readJsonRoute(req, maxBytes, () => {
          recordAuditRejected(audit, adminUserId, 'release.upload_complete', uploadId, 'invalid_request')
          return serializeEnterpriseError('invalid_request')
        }, async (body) => {
          const result = await service.completeUpload(uploadId, body, adminUserId)
          if (!result.ok) {
            recordAuditRejected(audit, adminUserId, 'release.upload_complete', uploadId, result.error)
            return serviceFailure(result)
          }
          recordAuditOk(audit, adminUserId, 'release.upload_complete', result.value.artifact.artifactId)
          return Response.json(result.value)
        }))
      }
      if (segments.length === 4 && segments[2] === 'parts') {
        const uploadId = segments[1] as string
        const partIndex = segments[3] as string
        return withMethod(req, 'PUT', async () => {
          const result = await service.writePart(uploadId, partIndex, req as AsyncIterable<Buffer>)
          return result.ok ? Response.json(result.value) : serviceFailure(result)
        })
      }
      return serializeEnterpriseError('not_found')
    }

    const releaseId = segments[0] as string
    if (segments.length === 1) {
      if (req.method === 'PATCH') {
        return readJsonRoute(req, maxBytes, () => {
          recordAuditRejected(audit, adminUserId, 'release.update', releaseId, 'invalid_request')
          return serializeEnterpriseError('invalid_request')
        }, (body) => {
          const result = service.updateRelease(releaseId, body)
          if (!result.ok) {
            recordAuditRejected(audit, adminUserId, 'release.update', releaseId, result.error)
            return serviceFailure(result)
          }
          recordAuditOk(audit, adminUserId, 'release.update', releaseId)
          return Response.json(result.value)
        })
      }
      if (req.method === 'DELETE') {
        return (async () => {
          const result = await service.deleteRelease(releaseId)
          if (!result.ok) {
            recordAuditRejected(audit, adminUserId, 'release.delete', releaseId, result.error)
            return serviceFailure(result)
          }
          recordAuditOk(audit, adminUserId, 'release.delete', releaseId)
          return Response.json(result.value)
        })()
      }
      return methodNotAllowed('PATCH, DELETE')
    }

    if (segments.length === 2) {
      const action = segments[1] as string
      if (action === 'uploads') {
        return withMethod(req, 'POST', () => readJsonRoute(req, maxBytes, () => {
          recordAuditRejected(audit, adminUserId, 'release.upload_init', releaseId, 'invalid_request')
          return serializeEnterpriseError('invalid_request')
        }, async (body) => {
          const result = await service.initUpload(releaseId, body, adminUserId)
          if (!result.ok) {
            recordAuditRejected(audit, adminUserId, 'release.upload_init', releaseId, result.error)
            return serviceFailure(result)
          }
          recordAuditOk(audit, adminUserId, 'release.upload_init', result.value.uploadId)
          return Response.json(result.value, { status: 201 })
        }))
      }
      if (action === 'publish' || action === 'rollback' || action === 'deprecate') {
        return withMethod(req, 'POST', () => readJsonRoute(req, maxBytes, () => {
          recordAuditRejected(audit, adminUserId, RELEASE_ACTIONS[action], releaseId, 'invalid_request')
          return serializeEnterpriseError('invalid_request')
        }, (body) => {
          let result: ReleaseServiceResult<{ release: ReleaseDto; pointers: ReleasePointerDto[] }>
          if (action === 'publish') result = service.publishRelease(releaseId, body, adminUserId)
          else if (action === 'rollback') result = service.rollbackRelease(releaseId, body, adminUserId)
          else result = service.deprecateRelease(releaseId, body, adminUserId)
          if (!result.ok) {
            recordAuditRejected(audit, adminUserId, RELEASE_ACTIONS[action], releaseId, result.error)
            return serviceFailure(result)
          }
          let summary: string | undefined
          if (action === 'rollback') {
            const reason = typeof body['reason'] === 'string' ? body['reason'] : ''
            summary = '回滚至 ' + result.value.release.displayVersion + (reason === '' ? '' : '：' + reason)
          }
          recordAuditOk(audit, adminUserId, RELEASE_ACTIONS[action], releaseId, summary)
          return Response.json(result.value)
        }))
      }
      return serializeEnterpriseError('not_found')
    }

    if (segments.length === 3 && segments[1] === 'artifacts') {
      const artifactId = segments[2] as string
      return withMethod(req, 'DELETE', async () => {
        const result = await service.deleteArtifact(releaseId, artifactId)
        if (!result.ok) {
          recordAuditRejected(audit, adminUserId, 'release.artifact_delete', artifactId, result.error)
          return serviceFailure(result)
        }
        recordAuditOk(audit, adminUserId, 'release.artifact_delete', artifactId)
        return Response.json(result.value)
      })
    }

    return serializeEnterpriseError('not_found')
  }
  return guardedAdminRoute(auth, respond)
}

/**
 * Create the key-only client update routes and guarded administrator release routes.
 * @param db - Open enterprise database.
 * @param auth - Authentication service validating administrator bearer tokens.
 * @param service - Release storage and update decision service.
 * @param maxBytes - Maximum JSON request body size in bytes.
 * @param audit - Audit recorder for release lifecycle writes.
 * @param now - Clock returning Unix milliseconds.
 * @returns The two prefix routes ready for registration on the enterprise listener.
 */
export function updateRoutes(
  db: DatabaseSync, auth: AuthService, service: ReleaseService, maxBytes: number, audit: AdminAuditRecorder,
  now: () => number,
): WebRoute[] {
  return [
    { kind: 'prefix', path: '/updates', handler: createUpdatesHandler(db, service, now) },
    { kind: 'prefix', path: RELEASES_PREFIX, handler: createAdminReleasesHandler(auth, service, maxBytes, audit) },
  ]
}
