/** Same-listener routes for administrator authentication and management authorization. */
import type { IncomingMessage } from 'node:http'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { UserProfilePatch } from '../db/repository.ts'
import type { AuditLogService } from '../services/audit-log-service.ts'
import { AdminAuditRecorder } from '../services/audit-log-service.ts'
import type { AuthService } from '../services/auth-service.ts'
import type { ClientKeyService } from '../services/client-key-service.ts'
import type { ModelAdminService, ModelWriteResult } from '../services/model-admin-service.ts'
import type { OverviewService } from '../services/overview-service.ts'
import type { SessionService } from '../services/session-service.ts'
import type { SettingsService } from '../services/settings-service.ts'
import type { UpstreamProbeService } from '../services/upstream-probe-service.ts'
import { parseUpstreamBaseUrl, sameUpstreamBaseUrl } from '../services/upstream-probe-service.ts'
import { parseNewUser, type UserAdminResult, type UserAdminService } from '../services/user-admin-service.ts'
import type { EnterpriseUserId } from '../types.ts'
import { authenticateAdminRequest } from './admin-guard.ts'
import {
  createChangePasswordHandler, createLoginHandler, readJsonObject, readJsonRequest, readRequestText, writeAuthResponse,
} from './auth-routes.ts'
import { serializeEnterpriseError } from './errors.ts'

/** Structured logger interface for administrative audit events. */
export interface AdminAuditLogger {
  /**
   * Emit a structured audit log record excluding secrets.
   * @param format - Fixed event label.
   * @param details - Safe action metadata.
   */
  info(format: string, details: object): void
}

/** A write action worth persisting, excluding every credential and key. */
export type AdminAuditEntry = {
  /** Acting administrator's user ID, or an empty string when unknown. */
  adminUserId: string
  /** Stable action label such as `user.unlock` or `model.rotate_key`. */
  action: string
  /** Public identifier of the affected record. */
  targetId?: string
  /** Safe human-readable summary without URLs, keys, or passwords. */
  summary?: string
  /** Whether the write was applied or refused. */
  result: 'ok' | 'rejected'
  /** Public error code when the write was refused. */
  errorCode?: string
}

function logAdminAudit(audit: AdminAuditRecorder | undefined, entry: AdminAuditEntry): void {
  audit?.record(entry)
}

function guardAdminRoute(
  auth: AuthService, req: IncomingMessage,
): { authorized: true; userId: EnterpriseUserId } | { authorized: false; response: Response } {
  const result = authenticateAdminRequest(auth, req.headers.authorization)
  if (result.kind === 'authorized') return { authorized: true, userId: result.userId }
  const code = result.kind === 'unavailable' ? 'service_unavailable' : result.kind
  return { authorized: false, response: serializeEnterpriseError(code) }
}

/**
 * Create a protected management route delegating to a handler for authorized admins.
 * @param auth - The service that verifies administrator tokens.
 * @param respond - The authorized request handler.
 * @returns The guarded route.
 */
function guardedAdminRoute(
  auth: AuthService,
  respond: (req: IncomingMessage, userId: EnterpriseUserId) => Promise<Response> | Response,
): WebRoute['handler'] {
  return async (req, res) => {
    const guard = guardAdminRoute(auth, req)
    if (!guard.authorized) {
      req.resume()
      return writeAuthResponse(res, guard.response)
    }
    const response = await respond(req, guard.userId)
    req.resume()
    return writeAuthResponse(res, response)
  }
}

/**
 * Return the administrator authentication routes and guarded API fallback.
 * @param auth - The service that verifies administrator credentials and tokens.
 * @param maxBytes - Maximum request body size in bytes.
 * @param audit - Optional recorder for structured and persisted audit records.
 * @returns The routes to register on the enterprise listener.
 */
export function adminRoutes(auth: AuthService, maxBytes: number, audit?: AdminAuditRecorder): WebRoute[] {
  return [
    { kind: 'exact', path: '/admin/api/login', handler: createLoginHandler(auth, maxBytes, 'admin', audit) },
    { kind: 'exact', path: '/admin/api/change-password', handler: createChangePasswordHandler(auth, maxBytes, 'admin', audit) },
    {
      kind: 'prefix',
      path: '/admin/api',
      handler: (req, res) => {
        req.resume()
        const result = authenticateAdminRequest(auth, req.headers.authorization)
        if (result.kind === 'authorized') return writeAuthResponse(res, serializeEnterpriseError('not_found'))
        const code = result.kind === 'unavailable' ? 'service_unavailable' : result.kind
        return writeAuthResponse(res, serializeEnterpriseError(code))
      },
    },
  ]
}

const CLIENT_KEYS_PATH = '/admin/api/client-keys'

/**
 * Route client key administration on the same listener as administrator login.
 * @param auth - The service that verifies administrator tokens.
 * @param keys - The service that manages client keys.
 * @param maxBytes - Maximum JSON request body size in bytes.
 * @param audit - Optional recorder for structured and persisted audit records.
 * @returns The protected client key API route.
 */
export function clientKeysRoute(
  auth: AuthService, keys: ClientKeyService, maxBytes: number, audit?: AdminAuditRecorder,
): WebRoute {
  return {
    kind: 'prefix',
    path: CLIENT_KEYS_PATH,
    handler: guardedAdminRoute(auth, (req, userId) => clientKeysResponse(req, keys, maxBytes, userId, audit)),
  }
}

async function clientKeysResponse(
  req: IncomingMessage,
  keys: ClientKeyService,
  maxBytes: number,
  adminUserId: EnterpriseUserId,
  audit: AdminAuditRecorder | undefined,
): Promise<Response> {
  const path = new URL(req.url ?? '/', 'http://x').pathname
  if (path === CLIENT_KEYS_PATH) {
    if (req.method === 'GET') return Response.json(keys.list())
    if (req.method === 'POST') {
      const body = await readJsonObject(req, maxBytes)
      if (body === undefined) {
        logAdminAudit(audit, { adminUserId, action: 'client_key.create', result: 'rejected', errorCode: 'invalid_request' })
        return serializeEnterpriseError('invalid_request')
      }
      const name = 'name' in body && typeof body.name === 'string' ? body.name.trim() : ''
      if (name === '') {
        logAdminAudit(audit, { adminUserId, action: 'client_key.create', result: 'rejected', errorCode: 'invalid_request' })
        return serializeEnterpriseError('invalid_request', { field: 'name' })
      }
      const created = keys.create(name)
      logAdminAudit(audit, { adminUserId, action: 'client_key.create', targetId: created.id, result: 'ok' })
      return Response.json(created, { status: 201 })
    }
    const response = serializeEnterpriseError('method_not_allowed')
    response.headers.set('allow', 'GET, POST')
    return response
  }

  const rawId = /^\/([^/]+)\/disable$/u.exec(path.slice(CLIENT_KEYS_PATH.length))?.[1]
  if (rawId === undefined) return serializeEnterpriseError('not_found')
  let id: string
  try {
    id = decodeURIComponent(rawId)
  } catch {
    return serializeEnterpriseError('not_found')
  }
  if (req.method !== 'POST') {
    const response = serializeEnterpriseError('method_not_allowed')
    response.headers.set('allow', 'POST')
    return response
  }
  const result = keys.disable(id)
  if (result !== 'success') {
    logAdminAudit(audit, { adminUserId, action: 'client_key.disable', targetId: id, result: 'rejected', errorCode: result })
    return serializeEnterpriseError(result)
  }
  logAdminAudit(audit, { adminUserId, action: 'client_key.disable', targetId: id, result: 'ok' })
  return Response.json({ id, status: 'disabled' })
}

/**
 * Route security settings on the same listener as administrator login.
 * @param auth - The service that verifies administrator tokens.
 * @param settings - The service that reads and updates security settings.
 * @param maxBytes - Maximum JSON request body size in bytes.
 * @param audit - Optional recorder for structured and persisted audit records.
 * @returns The protected settings API route.
 */
export function settingsRoute(
  auth: AuthService, settings: SettingsService, maxBytes: number, audit?: AdminAuditRecorder,
): WebRoute {
  return {
    kind: 'exact',
    path: '/admin/api/settings',
    handler: guardedAdminRoute(auth, async (req, userId) => {
      if (req.method === 'GET') return Response.json(settings.read())
      if (req.method === 'PATCH') {
        const body = await readJsonObject(req, maxBytes)
        if (body === undefined) {
          logAdminAudit(audit, {
            adminUserId: userId, action: 'settings.update', targetId: 'security', result: 'rejected', errorCode: 'invalid_request',
          })
          return serializeEnterpriseError('invalid_request')
        }
        const updated = settings.update(body)
        if (updated.kind === 'success') {
          logAdminAudit(audit, { adminUserId: userId, action: 'settings.update', targetId: 'security', result: 'ok' })
          return Response.json(updated.settings)
        }
        logAdminAudit(audit, {
          adminUserId: userId, action: 'settings.update', targetId: 'security', result: 'rejected', errorCode: updated.kind,
        })
        return serializeEnterpriseError(
          updated.kind, updated.field === undefined ? {} : { field: updated.field },
        )
      }
      const response = serializeEnterpriseError('method_not_allowed')
      response.headers.set('allow', 'GET, PATCH')
      return response
    }),
  }
}

const SESSIONS_PRUNE_PATH = '/admin/api/sessions/prune'

/**
 * Route on-demand refresh-token maintenance.
 * @param auth - The service that verifies administrator tokens.
 * @param sessions - The service that purges refresh tokens.
 * @param audit - Optional recorder for structured and persisted audit records.
 * @returns The protected session maintenance API route.
 */
export function sessionsRoute(
  auth: AuthService, sessions: SessionService, audit?: AdminAuditRecorder,
): WebRoute {
  return {
    kind: 'exact',
    path: SESSIONS_PRUNE_PATH,
    handler: guardedAdminRoute(auth, (req, userId) => {
      if (req.method !== 'POST') {
        const response = serializeEnterpriseError('method_not_allowed')
        response.headers.set('allow', 'POST')
        return response
      }
      const result = sessions.prune()
      logAdminAudit(audit, {
        adminUserId: userId,
        action: 'sessions.prune',
        summary: `pruned=${result.prunedCount}, active=${result.activeCount}`,
        result: 'ok',
      })
      return Response.json(result)
    }),
  }
}

/**
 * Route the management overview and service queue payload.
 * @param auth - The service that verifies administrator tokens.
 * @param overview - The service that aggregates overview data.
 * @param audit - Optional recorder for structured and persisted audit records.
 * @returns The protected overview API route.
 */
export function overviewRoute(auth: AuthService, overview: OverviewService): WebRoute {
  return {
    kind: 'exact',
    path: '/admin/api/overview',
    handler: guardedAdminRoute(auth, (req) => {
      if (req.method !== 'GET') {
        const response = serializeEnterpriseError('method_not_allowed')
        response.headers.set('allow', 'GET')
        return response
      }
      return Response.json(overview.read())
    }),
  }
}

const AUDIT_LOGS_PATH = '/admin/api/audit-logs'

function positiveIntParam(value: string | null, fallback: number): number {
  const parsed = Number(value)
  return value !== null && value !== '' && Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback
}

/**
 * Route the persisted administrative audit log search.
 * @param auth - The service that verifies administrator tokens.
 * @param logs - The service that searches audit records.
 * @param audit - Optional recorder for structured audit records.
 * @returns The protected audit log API route.
 */
export function auditLogsRoute(auth: AuthService, logs: AuditLogService): WebRoute {
  return {
    kind: 'exact',
    path: AUDIT_LOGS_PATH,
    handler: guardedAdminRoute(auth, (req) => {
      if (req.method !== 'GET') {
        const response = serializeEnterpriseError('method_not_allowed')
        response.headers.set('allow', 'GET')
        return response
      }
      const params = new URL(req.url ?? '/', 'http://x').searchParams
      const resultFilter = params.get('result')
      const search: { page: number; pageSize: number; action?: string; result?: 'ok' | 'rejected'; adminUsername?: string; keyword?: string } = {
        page: positiveIntParam(params.get('page'), 1),
        pageSize: positiveIntParam(params.get('pageSize'), 20),
      }
      const action = params.get('action')
      if (action !== null && action !== '') search.action = action
      if (resultFilter === 'ok' || resultFilter === 'rejected') search.result = resultFilter
      const adminUsername = params.get('adminUsername')
      if (adminUsername !== null && adminUsername !== '') search.adminUsername = adminUsername
      const keyword = params.get('keyword')
      if (keyword !== null && keyword !== '') search.keyword = keyword
      return Response.json(logs.search(search))
    }),
  }
}

const USERS_PATH = '/admin/api/users'

/**
 * Route user management and CSV bulk import on the same listener as administrator login.
 * @param auth - The service that verifies administrator tokens.
 * @param users - The user management and CSV import service.
 * @param maxBytes - Maximum JSON request body size in bytes.
 * @param maxCsvBytes - Maximum CSV import request body size in bytes.
 * @param audit - Optional recorder for structured and persisted audit records.
 * @returns The protected user management API route.
 */
export function usersRoute(
  auth: AuthService,
  users: UserAdminService,
  maxBytes: number,
  maxCsvBytes: number,
  audit?: AdminAuditRecorder,
): WebRoute {
  return {
    kind: 'prefix',
    path: USERS_PATH,
    handler: guardedAdminRoute(auth, (req, userId) => usersResponse(req, users, maxBytes, maxCsvBytes, userId, audit)),
  }
}

function methodNotAllowed(req: IncomingMessage, methods: string): Response {
  req.resume()
  const response = serializeEnterpriseError('method_not_allowed')
  response.headers.set('allow', methods)
  return response
}

function auditedUserMutation(
  audit: AdminAuditRecorder | undefined,
  adminUserId: EnterpriseUserId,
  action: string,
  result: UserAdminResult,
  targetId?: string,
  status = 200,
): Response {
  if (result.kind === 'success') {
    logAdminAudit(audit, { adminUserId, action, targetId: targetId ?? result.user.id, result: 'ok' })
    return Response.json(result.user, { status })
  }
  logAdminAudit(audit, {
    adminUserId,
    action,
    ...(targetId === undefined ? {} : { targetId }),
    result: 'rejected',
    errorCode: result.kind,
  })
  return serializeEnterpriseError(result.kind)
}

async function importResponse(
  req: IncomingMessage,
  users: UserAdminService,
  maxBytes: number,
  adminUserId: EnterpriseUserId,
  audit: AdminAuditRecorder | undefined,
): Promise<Response> {
  if (req.method !== 'POST') return methodNotAllowed(req, 'POST')
  const media = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  let csv: unknown
  if (media === 'text/csv') {
    csv = await readRequestText(req, maxBytes).catch(() => undefined)
    if (csv === undefined) {
      logAdminAudit(audit, { adminUserId, action: 'user.import', result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request')
    }
  } else {
    const body = await readJsonRequest(req, maxBytes)
    if (body === undefined) {
      logAdminAudit(audit, { adminUserId, action: 'user.import', result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request')
    }
    csv = body['csv']
  }
  if (typeof csv !== 'string') {
    logAdminAudit(audit, { adminUserId, action: 'user.import', result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request', { field: 'csv' })
  }
  const result = await users.importCsv(csv)
  if (result.kind === 'invalid_request') {
    logAdminAudit(audit, { adminUserId, action: 'user.import', result: 'rejected', errorCode: result.kind })
    return serializeEnterpriseError(result.kind, { field: result.field })
  }
  if (result.kind === 'service_unavailable') {
    logAdminAudit(audit, { adminUserId, action: 'user.import', result: 'rejected', errorCode: result.kind })
    return serializeEnterpriseError(result.kind)
  }
  logAdminAudit(audit, {
    adminUserId,
    action: 'user.import',
    summary: `created=${result.created}, failed=${result.errors.length}`,
    result: 'ok',
  })
  return Response.json({ created: result.created, failed: result.errors.length, errors: result.errors })
}

async function usersResponse(
  req: IncomingMessage,
  users: UserAdminService,
  maxBytes: number,
  maxCsvBytes: number,
  adminUserId: EnterpriseUserId,
  audit: AdminAuditRecorder | undefined,
): Promise<Response> {
  const url = new URL(req.url ?? '/', 'http://x')
  if (url.pathname === USERS_PATH + '/import') return importResponse(req, users, maxCsvBytes, adminUserId, audit)
  if (url.pathname === USERS_PATH) {
    if (req.method === 'GET') return Response.json(users.list(url.searchParams.get('q') ?? ''))
    if (req.method !== 'POST') return methodNotAllowed(req, 'GET, POST')
    const body = await readJsonRequest(req, maxBytes)
    if (body === undefined) {
      logAdminAudit(audit, { adminUserId, action: 'user.create', result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request')
    }
    const parsed = parseNewUser(body)
    if (parsed.kind === 'invalid_request') {
      logAdminAudit(audit, { adminUserId, action: 'user.create', result: 'rejected', errorCode: parsed.kind })
      return serializeEnterpriseError(parsed.kind, { field: parsed.field })
    }
    return auditedUserMutation(audit, adminUserId, 'user.create', await users.create(parsed.input), undefined, 201)
  }

  const match = /^\/([^/]+)(?:\/([^/]+))?$/u.exec(url.pathname.slice(USERS_PATH.length))
  if (match === null) return serializeEnterpriseError('not_found')
  let idText: string
  try {
    idText = decodeURIComponent(match[1] ?? '')
  } catch {
    return serializeEnterpriseError('not_found')
  }
  if (idText === '' || idText === 'import') return serializeEnterpriseError('not_found')
  const action = match[2]
  const id = brandString<EnterpriseUserId>(idText)

  if (action === 'unlock') {
    if (req.method !== 'POST') return methodNotAllowed(req, 'POST')
    req.resume()
    return auditedUserMutation(audit, adminUserId, 'user.unlock', users.unlock(id), id)
  }
  if (action !== undefined && action !== 'status' && action !== 'reset-password') return serializeEnterpriseError('not_found')
  const method = action === undefined ? 'PATCH' : 'POST'
  if (req.method !== method) return methodNotAllowed(req, method)
  const auditAction = action === 'status' ? 'user.status' : action === 'reset-password' ? 'user.reset_password' : 'user.edit'
  const body = await readJsonRequest(req, maxBytes)
  if (body === undefined) {
    logAdminAudit(audit, { adminUserId, action: auditAction, targetId: id, result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request')
  }
  if (action === 'status') {
    const status = body['status']
    if (status !== 'active' && status !== 'disabled') {
      logAdminAudit(audit, { adminUserId, action: auditAction, targetId: id, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'status' })
    }
    return auditedUserMutation(audit, adminUserId, auditAction, users.setStatus(id, status), id)
  }
  if (action === 'reset-password') {
    const password = body['password']
    if (typeof password !== 'string' || password.length === 0) {
      logAdminAudit(audit, { adminUserId, action: auditAction, targetId: id, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'password' })
    }
    const first = body['mustChangePassword']
    if (first !== undefined && typeof first !== 'boolean') {
      logAdminAudit(audit, { adminUserId, action: auditAction, targetId: id, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'mustChangePassword' })
    }
    return auditedUserMutation(audit, adminUserId, auditAction, await users.resetPassword(id, password, first ?? true), id)
  }
  return editResponse(users, id, body, adminUserId, audit)
}

function editResponse(
  users: UserAdminService,
  id: EnterpriseUserId,
  body: Record<string, unknown>,
  adminUserId: EnterpriseUserId,
  audit: AdminAuditRecorder | undefined,
): Response {
  const patch: UserProfilePatch = {}
  for (const field of ['displayName', 'company', 'department'] as const) {
    const value = body[field]
    if (value === undefined) continue
    if (typeof value !== 'string' || value.length === 0) {
      logAdminAudit(audit, { adminUserId, action: 'user.edit', targetId: id, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field })
    }
    patch[field] = value
  }
  const role = body['role']
  if (role !== undefined) {
    if (role !== 'admin' && role !== 'user') {
      logAdminAudit(audit, { adminUserId, action: 'user.edit', targetId: id, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'role' })
    }
    patch.role = role
  }
  return auditedUserMutation(audit, adminUserId, 'user.edit', users.edit(id, patch), id)
}

const MODELS_PATH = '/admin/api/models'
const MODELS_PROBE_PATH = MODELS_PATH + '/probe'
const MODELS_ROTATE_PATH = MODELS_PATH + '/rotate-upstream-key'

/**
 * Route model configuration, probing, and upstream key rotation.
 * @param auth - The service that verifies administrator tokens.
 * @param models - Model configuration and grant management service.
 * @param probe - Upstream connectivity probe service.
 * @param maxBytes - Maximum JSON request body size in bytes.
 * @param audit - Optional recorder for structured and persisted audit records.
 * @returns The protected model management API route.
 */
export function modelsRoute(
  auth: AuthService, models: ModelAdminService, probe: UpstreamProbeService, maxBytes: number, audit?: AdminAuditRecorder,
): WebRoute {
  return {
    kind: 'prefix',
    path: MODELS_PATH,
    handler: guardedAdminRoute(auth, (req, userId) => modelsResponse(req, models, probe, maxBytes, userId, audit)),
  }
}function modelId(path: string): string | undefined {
  const segment = path.slice(MODELS_PATH.length + 1)
  if (segment === '' || segment.includes('/')) return undefined
  try {
    return decodeURIComponent(segment)
  } catch {
    return undefined
  }
}

function auditedModelMutation(
  audit: AdminAuditRecorder | undefined,
  adminUserId: EnterpriseUserId,
  action: string,
  result: ModelWriteResult,
  targetId: string | undefined,
  status: number,
): Response {
  if (result.kind === 'success') {
    logAdminAudit(audit, { adminUserId, action, targetId: targetId ?? result.model.id, result: 'ok' })
    return Response.json(result.model, { status })
  }
  logAdminAudit(audit, {
    adminUserId,
    action,
    ...(targetId === undefined ? {} : { targetId }),
    result: 'rejected',
    errorCode: result.kind,
  })
  return result.kind === 'invalid_request'
    ? serializeEnterpriseError(result.kind, { field: result.field })
    : serializeEnterpriseError(result.kind)
}

type ProbeBody = {
  upstreamBaseUrl?: unknown
  upstreamModel?: unknown
  upstreamApiKey?: unknown
  modelId?: unknown
}

async function probeResponse(
  req: IncomingMessage,
  probe: UpstreamProbeService,
  maxBytes: number,
  adminUserId: EnterpriseUserId,
  audit: AdminAuditRecorder | undefined,
  pathModelId: string | undefined,
): Promise<Response> {
  if (req.method !== 'POST') return methodNotAllowed(req, 'POST')
  const body = await readJsonRequest(req, maxBytes)
  if (body === undefined) {
    logAdminAudit(audit, { adminUserId, action: 'model.probe', result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request')
  }
  const { upstreamBaseUrl, upstreamModel, upstreamApiKey, modelId } = body as ProbeBody
  const requestedModelId = pathModelId ?? (typeof modelId === 'string' && modelId.length > 0 ? modelId : undefined)

  let baseUrl: string | undefined
  let modelName: string | undefined
  let apiKey: string | undefined
  if (requestedModelId !== undefined) {
    const suppliedKey = typeof upstreamApiKey === 'string' ? upstreamApiKey : undefined
    const stored = probe.resolveModelTarget(requestedModelId, suppliedKey)
    if (stored === undefined) {
      logAdminAudit(audit, {
        adminUserId, action: 'model.probe', targetId: requestedModelId, result: 'rejected', errorCode: 'not_found',
      })
      return serializeEnterpriseError('not_found')
    }
    const override = typeof upstreamBaseUrl === 'string' && upstreamBaseUrl.trim().length > 0
      ? upstreamBaseUrl.trim()
      : undefined
    if (override !== undefined) {
      // The stored credential may only travel to the model's own gateway. Redirecting
      // the probe to a different base URL without a replacement key is refused.
      const validatedOverride = parseUpstreamBaseUrl(override)
      if (validatedOverride !== undefined && !sameUpstreamBaseUrl(validatedOverride, stored.upstreamBaseUrl)
        && (suppliedKey === undefined || suppliedKey.trim().length === 0)) {
        logAdminAudit(audit, {
          adminUserId, action: 'model.probe', targetId: requestedModelId, result: 'rejected', errorCode: 'invalid_request',
        })
        return serializeEnterpriseError('invalid_request', { field: 'upstreamApiKey' })
      }
      baseUrl = validatedOverride ?? override
    } else {
      baseUrl = stored.upstreamBaseUrl
    }
    modelName = typeof upstreamModel === 'string' && upstreamModel.length > 0 ? upstreamModel : stored.upstreamModel
    apiKey = stored.upstreamApiKey
  } else {
    baseUrl = typeof upstreamBaseUrl === 'string' ? upstreamBaseUrl : undefined
    modelName = typeof upstreamModel === 'string' ? upstreamModel : undefined
    apiKey = typeof upstreamApiKey === 'string' && upstreamApiKey.length > 0 ? upstreamApiKey : undefined
  }

  const validatedBaseUrl = parseUpstreamBaseUrl(baseUrl)
  if (validatedBaseUrl === undefined) {
    logAdminAudit(audit, { adminUserId, action: 'model.probe', result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request', { field: 'upstreamBaseUrl' })
  }
  if (modelName !== undefined && (typeof modelName !== 'string' || modelName.trim().length === 0)) {
    logAdminAudit(audit, { adminUserId, action: 'model.probe', result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request', { field: 'upstreamModel' })
  }

  const outcome = await probe.probe({
    upstreamBaseUrl: validatedBaseUrl,
    ...(modelName === undefined ? {} : { upstreamModel: modelName.trim() }),
    ...(apiKey === undefined ? {} : { upstreamApiKey: apiKey }),
  })
  logAdminAudit(audit, {
    adminUserId,
    action: 'model.probe',
    targetId: requestedModelId ?? 'adhoc',
    summary: `ok=${outcome.ok}`,
    result: outcome.ok ? 'ok' : 'rejected',
    ...(outcome.ok ? {} : { errorCode: 'upstream_error' }),
  })
  return Response.json(outcome)
}

async function rotateResponse(
  req: IncomingMessage,
  models: ModelAdminService,
  maxBytes: number,
  adminUserId: EnterpriseUserId,
  audit: AdminAuditRecorder | undefined,
): Promise<Response> {
  if (req.method !== 'POST') return methodNotAllowed(req, 'POST')
  const body = await readJsonRequest(req, maxBytes)
  if (body === undefined) {
    logAdminAudit(audit, { adminUserId, action: 'model.rotate_key', result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request')
  }
  const upstreamApiKey = body['upstreamApiKey']
  if (typeof upstreamApiKey !== 'string' || upstreamApiKey.length === 0) {
    logAdminAudit(audit, { adminUserId, action: 'model.rotate_key', result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request', { field: 'upstreamApiKey' })
  }
  const modelIds = body['modelIds']
  if (modelIds !== undefined && (!Array.isArray(modelIds) || !modelIds.every(id => typeof id === 'string'))) {
    logAdminAudit(audit, { adminUserId, action: 'model.rotate_key', result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request', { field: 'modelIds' })
  }
  const upstreamBaseUrl = body['upstreamBaseUrl']
  if (upstreamBaseUrl !== undefined && typeof upstreamBaseUrl !== 'string') {
    logAdminAudit(audit, { adminUserId, action: 'model.rotate_key', result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request', { field: 'upstreamBaseUrl' })
  }
  const probeFirst = body['probeFirst']
  if (probeFirst !== undefined && typeof probeFirst !== 'boolean') {
    logAdminAudit(audit, { adminUserId, action: 'model.rotate_key', result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request', { field: 'probeFirst' })
  }

  const result = await models.rotateUpstreamKey({
    ...(upstreamBaseUrl === undefined ? {} : { upstreamBaseUrl }),
    ...(modelIds === undefined ? {} : { modelIds }),
    upstreamApiKey,
    ...(probeFirst === undefined ? {} : { probeFirst }),
  })
  if (result.kind === 'success') {
    logAdminAudit(audit, {
      adminUserId,
      action: 'model.rotate_key',
      targetId: modelIds?.join(',') ?? 'gateway',
      summary: `updated=${result.updated}`,
      result: 'ok',
    })
    return Response.json({ updated: result.updated, models: result.models })
  }
  logAdminAudit(audit, {
    adminUserId,
    action: 'model.rotate_key',
    targetId: modelIds?.join(',') ?? 'gateway',
    result: 'rejected',
    ...(result.kind === 'invalid_request' ? { errorCode: 'invalid_request' } : { errorCode: result.kind }),
  })
  if (result.kind === 'probe_failed') return serializeEnterpriseError('upstream_error')
  return result.kind === 'invalid_request'
    ? serializeEnterpriseError(result.kind, { field: result.field })
    : serializeEnterpriseError(result.kind)
}

async function modelsResponse(
  req: IncomingMessage,
  models: ModelAdminService,
  probe: UpstreamProbeService,
  maxBytes: number,
  adminUserId: EnterpriseUserId,
  audit: AdminAuditRecorder | undefined,
): Promise<Response> {
  const { pathname } = new URL(req.url ?? '/', 'http://localhost')
  if (pathname === MODELS_PATH) {
    if (req.method === 'GET') return Response.json(models.list())
    if (req.method !== 'POST') return methodNotAllowed(req, 'GET, POST')
    const body = await readJsonRequest(req, maxBytes)
    if (body === undefined) {
      logAdminAudit(audit, { adminUserId, action: 'model.create', result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request')
    }
    return auditedModelMutation(audit, adminUserId, 'model.create', models.create(body), undefined, 201)
  }
  if (pathname === MODELS_PROBE_PATH) {
    return probeResponse(req, probe, maxBytes, adminUserId, audit, undefined)
  }
  if (pathname === MODELS_ROTATE_PATH) {
    return rotateResponse(req, models, maxBytes, adminUserId, audit)
  }

  const probeMatch = /^\/([^/]+)\/probe$/u.exec(pathname.slice(MODELS_PATH.length))
  if (probeMatch !== null) {
    let pathModelId: string
    try {
      pathModelId = decodeURIComponent(probeMatch[1] ?? '')
    } catch {
      return serializeEnterpriseError('not_found')
    }
    return probeResponse(req, probe, maxBytes, adminUserId, audit, pathModelId)
  }

  const id = modelId(pathname)
  if (id === undefined) return serializeEnterpriseError('not_found')
  if (req.method === 'GET') {
    const model = models.get(id)
    return model === undefined ? serializeEnterpriseError('not_found') : Response.json(model)
  }
  if (req.method === 'DELETE') {
    if (!models.delete(id)) {
      logAdminAudit(audit, { adminUserId, action: 'model.delete', targetId: id, result: 'rejected', errorCode: 'not_found' })
      return serializeEnterpriseError('not_found')
    }
    logAdminAudit(audit, { adminUserId, action: 'model.delete', targetId: id, result: 'ok' })
    return new Response(null, { status: 204 })
  }
  if (req.method !== 'PATCH') return methodNotAllowed(req, 'GET, PATCH, DELETE')
  const body = await readJsonRequest(req, maxBytes)
  if (body === undefined) {
    logAdminAudit(audit, { adminUserId, action: 'model.edit', targetId: id, result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request')
  }
  return auditedModelMutation(audit, adminUserId, 'model.edit', models.edit(id, body), id, 200)
}
