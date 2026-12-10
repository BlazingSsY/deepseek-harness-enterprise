/** Same-listener routes for administrator authentication and management authorization. */
import type { IncomingMessage } from 'node:http'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { UserProfilePatch } from '../db/repository.ts'
import type { AuthService } from '../services/auth-service.ts'
import type { ClientKeyService } from '../services/client-key-service.ts'
import type { ModelAdminService, ModelWriteResult } from '../services/model-admin-service.ts'
import type { SettingsService } from '../services/settings-service.ts'
import { parseNewUser, type UserAdminResult, type UserAdminService } from '../services/user-admin-service.ts'
import type { EnterpriseUserId } from '../types.ts'
import { authenticateAdminRequest } from './admin-guard.ts'
import {
  createChangePasswordHandler, createLoginHandler, readJsonObject, readJsonRequest, readRequestText, writeAuthResponse,
} from './auth-routes.ts'
import { serializeEnterpriseError, type EnterpriseErrorCode } from './errors.ts'

/** Structured logger interface for administrative audit events. */
export interface AdminAuditLogger {
  /**
   * Emit a structured audit log record excluding secrets.
   * @param format - Fixed event label.
   * @param details - Safe action metadata.
   */
  info(format: string, details: object): void
}

function logAdminAudit(
  logger: AdminAuditLogger | undefined,
  entry: {
    adminUserId: EnterpriseUserId
    action: string
    targetId?: string
    result: 'ok' | 'rejected'
    code?: EnterpriseErrorCode
  },
): void {
  logger?.info('enterprise.admin.audit', entry)
}

/**
 * Return the administrator authentication routes and guarded API fallback.
 * @param auth - The service that verifies administrator credentials and tokens.
 * @param maxBytes - Maximum request body size in bytes.
 * @returns The routes to register on the enterprise listener.
 */
export function adminRoutes(auth: AuthService, maxBytes: number): WebRoute[] {
  return [
    { kind: 'exact', path: '/admin/api/login', handler: createLoginHandler(auth, maxBytes, 'admin') },
    { kind: 'exact', path: '/admin/api/change-password', handler: createChangePasswordHandler(auth, maxBytes, 'admin') },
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
 * @param logger - Optional logger for structured administrative audit records.
 * @returns The protected client key API route.
 */
export function clientKeysRoute(
  auth: AuthService, keys: ClientKeyService, maxBytes: number, logger?: AdminAuditLogger,
): WebRoute {
  return {
    kind: 'prefix',
    path: CLIENT_KEYS_PATH,
    async handler(req, res) {
      const result = authenticateAdminRequest(auth, req.headers.authorization)
      if (result.kind !== 'authorized') {
        req.resume()
        const code = result.kind === 'unavailable' ? 'service_unavailable' : result.kind
        return writeAuthResponse(res, serializeEnterpriseError(code))
      }
      const response = await clientKeysResponse(req, keys, maxBytes, result.userId, logger)
      req.resume()
      return writeAuthResponse(res, response)
    },
  }
}

async function clientKeysResponse(
  req: IncomingMessage,
  keys: ClientKeyService,
  maxBytes: number,
  adminUserId: EnterpriseUserId,
  logger: AdminAuditLogger | undefined,
): Promise<Response> {
  const path = new URL(req.url ?? '/', 'http://x').pathname
  if (path === CLIENT_KEYS_PATH) {
    if (req.method === 'GET') return Response.json(keys.list())
    if (req.method === 'POST') {
      const body = await readJsonObject(req, maxBytes)
      if (body === undefined) {
        logAdminAudit(logger, { adminUserId, action: 'client_key.create', result: 'rejected', code: 'invalid_request' })
        return serializeEnterpriseError('invalid_request')
      }
      const name = 'name' in body && typeof body.name === 'string' ? body.name.trim() : ''
      if (name === '') {
        logAdminAudit(logger, { adminUserId, action: 'client_key.create', result: 'rejected', code: 'invalid_request' })
        return serializeEnterpriseError('invalid_request', { field: 'name' })
      }
      const created = keys.create(name)
      logAdminAudit(logger, { adminUserId, action: 'client_key.create', targetId: created.id, result: 'ok' })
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
    logAdminAudit(logger, { adminUserId, action: 'client_key.disable', targetId: id, result: 'rejected', code: result })
    return serializeEnterpriseError(result)
  }
  logAdminAudit(logger, { adminUserId, action: 'client_key.disable', targetId: id, result: 'ok' })
  return Response.json({ id, status: 'disabled' })
}

/**
 * Route security settings on the same listener as administrator login.
 * @param auth - The service that verifies administrator tokens.
 * @param settings - The service that reads and updates security settings.
 * @param maxBytes - Maximum JSON request body size in bytes.
 * @param logger - Optional logger for structured administrative audit records.
 * @returns The protected settings API route.
 */
export function settingsRoute(
  auth: AuthService, settings: SettingsService, maxBytes: number, logger?: AdminAuditLogger,
): WebRoute {
  return {
    kind: 'exact',
    path: '/admin/api/settings',
    async handler(req, res) {
      const result = authenticateAdminRequest(auth, req.headers.authorization)
      if (result.kind !== 'authorized') {
        req.resume()
        const code = result.kind === 'unavailable' ? 'service_unavailable' : result.kind
        return writeAuthResponse(res, serializeEnterpriseError(code))
      }
      if (req.method === 'GET') {
        req.resume()
        return writeAuthResponse(res, Response.json(settings.read()))
      }
      if (req.method === 'PATCH') {
        const body = await readJsonObject(req, maxBytes)
        if (body === undefined) {
          logAdminAudit(logger, {
            adminUserId: result.userId, action: 'settings.update', targetId: 'security', result: 'rejected', code: 'invalid_request',
          })
          return writeAuthResponse(res, serializeEnterpriseError('invalid_request'))
        }
        const updated = settings.update(body)
        if (updated.kind === 'success') {
          logAdminAudit(logger, { adminUserId: result.userId, action: 'settings.update', targetId: 'security', result: 'ok' })
          return writeAuthResponse(res, Response.json(updated.settings))
        }
        logAdminAudit(logger, {
          adminUserId: result.userId, action: 'settings.update', targetId: 'security', result: 'rejected', code: updated.kind,
        })
        return writeAuthResponse(res, serializeEnterpriseError(
          updated.kind, updated.field === undefined ? {} : { field: updated.field },
        ))
      }
      req.resume()
      const response = serializeEnterpriseError('method_not_allowed')
      response.headers.set('allow', 'GET, PATCH')
      return writeAuthResponse(res, response)
    },
  }
}

const USERS_PATH = '/admin/api/users'

/**
 * Route user management and CSV bulk import on the same listener as administrator login.
 * @param auth - The service that verifies administrator tokens.
 * @param users - The user management and CSV import service.
 * @param maxBytes - Maximum JSON request body size in bytes.
 * @param maxCsvBytes - Maximum CSV import request body size in bytes.
 * @param logger - Optional logger for structured administrative audit records.
 * @returns The protected user management API route.
 */
export function usersRoute(
  auth: AuthService,
  users: UserAdminService,
  maxBytes: number,
  maxCsvBytes: number,
  logger?: AdminAuditLogger,
): WebRoute {
  return {
    kind: 'prefix',
    path: USERS_PATH,
    async handler(req, res) {
      const result = authenticateAdminRequest(auth, req.headers.authorization)
      if (result.kind !== 'authorized') {
        req.resume()
        const code = result.kind === 'unavailable' ? 'service_unavailable' : result.kind
        return writeAuthResponse(res, serializeEnterpriseError(code))
      }
      const response = await usersResponse(req, users, maxBytes, maxCsvBytes, result.userId, logger)
      req.resume()
      return writeAuthResponse(res, response)
    },
  }
}

function methodNotAllowed(req: IncomingMessage, methods: string): Response {
  req.resume()
  const response = serializeEnterpriseError('method_not_allowed')
  response.headers.set('allow', methods)
  return response
}

function auditedUserMutation(
  logger: AdminAuditLogger | undefined,
  adminUserId: EnterpriseUserId,
  action: string,
  result: UserAdminResult,
  targetId?: string,
  status = 200,
): Response {
  if (result.kind === 'success') {
    logAdminAudit(logger, { adminUserId, action, targetId: targetId ?? result.user.id, result: 'ok' })
    return Response.json(result.user, { status })
  }
  logAdminAudit(logger, {
    adminUserId,
    action,
    ...(targetId === undefined ? {} : { targetId }),
    result: 'rejected',
    code: result.kind,
  })
  return serializeEnterpriseError(result.kind)
}

async function importResponse(
  req: IncomingMessage,
  users: UserAdminService,
  maxBytes: number,
  adminUserId: EnterpriseUserId,
  logger: AdminAuditLogger | undefined,
): Promise<Response> {
  if (req.method !== 'POST') return methodNotAllowed(req, 'POST')
  const media = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  let csv: unknown
  if (media === 'text/csv') {
    csv = await readRequestText(req, maxBytes).catch(() => undefined)
    if (csv === undefined) {
      logAdminAudit(logger, { adminUserId, action: 'user.import', result: 'rejected', code: 'invalid_request' })
      return serializeEnterpriseError('invalid_request')
    }
  } else {
    const body = await readJsonRequest(req, maxBytes)
    if (body === undefined) {
      logAdminAudit(logger, { adminUserId, action: 'user.import', result: 'rejected', code: 'invalid_request' })
      return serializeEnterpriseError('invalid_request')
    }
    csv = body['csv']
  }
  if (typeof csv !== 'string') {
    logAdminAudit(logger, { adminUserId, action: 'user.import', result: 'rejected', code: 'invalid_request' })
    return serializeEnterpriseError('invalid_request', { field: 'csv' })
  }
  const result = await users.importCsv(csv)
  if (result.kind === 'invalid_request') {
    logAdminAudit(logger, { adminUserId, action: 'user.import', result: 'rejected', code: result.kind })
    return serializeEnterpriseError(result.kind, { field: result.field })
  }
  if (result.kind === 'service_unavailable') {
    logAdminAudit(logger, { adminUserId, action: 'user.import', result: 'rejected', code: result.kind })
    return serializeEnterpriseError(result.kind)
  }
  logAdminAudit(logger, { adminUserId, action: 'user.import', result: 'ok' })
  return Response.json({ created: result.created, failed: result.errors.length, errors: result.errors })
}

async function usersResponse(
  req: IncomingMessage,
  users: UserAdminService,
  maxBytes: number,
  maxCsvBytes: number,
  adminUserId: EnterpriseUserId,
  logger: AdminAuditLogger | undefined,
): Promise<Response> {
  const url = new URL(req.url ?? '/', 'http://x')
  if (url.pathname === USERS_PATH + '/import') return importResponse(req, users, maxCsvBytes, adminUserId, logger)
  if (url.pathname === USERS_PATH) {
    if (req.method === 'GET') return Response.json(users.list(url.searchParams.get('q') ?? ''))
    if (req.method !== 'POST') return methodNotAllowed(req, 'GET, POST')
    const body = await readJsonRequest(req, maxBytes)
    if (body === undefined) {
      logAdminAudit(logger, { adminUserId, action: 'user.create', result: 'rejected', code: 'invalid_request' })
      return serializeEnterpriseError('invalid_request')
    }
    const parsed = parseNewUser(body)
    if (parsed.kind === 'invalid_request') {
      logAdminAudit(logger, { adminUserId, action: 'user.create', result: 'rejected', code: parsed.kind })
      return serializeEnterpriseError(parsed.kind, { field: parsed.field })
    }
    return auditedUserMutation(logger, adminUserId, 'user.create', await users.create(parsed.input), undefined, 201)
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
    return auditedUserMutation(logger, adminUserId, 'user.unlock', users.unlock(id), id)
  }
  if (action !== undefined && action !== 'status' && action !== 'reset-password') return serializeEnterpriseError('not_found')
  const method = action === undefined ? 'PATCH' : 'POST'
  if (req.method !== method) return methodNotAllowed(req, method)
  const auditAction = action === 'status' ? 'user.status' : action === 'reset-password' ? 'user.reset_password' : 'user.edit'
  const body = await readJsonRequest(req, maxBytes)
  if (body === undefined) {
    logAdminAudit(logger, { adminUserId, action: auditAction, targetId: id, result: 'rejected', code: 'invalid_request' })
    return serializeEnterpriseError('invalid_request')
  }
  if (action === 'status') {
    const status = body['status']
    if (status !== 'active' && status !== 'disabled') {
      logAdminAudit(logger, { adminUserId, action: auditAction, targetId: id, result: 'rejected', code: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'status' })
    }
    return auditedUserMutation(logger, adminUserId, auditAction, users.setStatus(id, status), id)
  }
  if (action === 'reset-password') {
    const password = body['password']
    if (typeof password !== 'string' || password.length === 0) {
      logAdminAudit(logger, { adminUserId, action: auditAction, targetId: id, result: 'rejected', code: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'password' })
    }
    const first = body['mustChangePassword']
    if (first !== undefined && typeof first !== 'boolean') {
      logAdminAudit(logger, { adminUserId, action: auditAction, targetId: id, result: 'rejected', code: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'mustChangePassword' })
    }
    return auditedUserMutation(logger, adminUserId, auditAction, await users.resetPassword(id, password, first ?? true), id)
  }
  return editResponse(users, id, body, adminUserId, logger)
}

function editResponse(
  users: UserAdminService,
  id: EnterpriseUserId,
  body: Record<string, unknown>,
  adminUserId: EnterpriseUserId,
  logger: AdminAuditLogger | undefined,
): Response {
  const patch: UserProfilePatch = {}
  for (const field of ['displayName', 'company', 'department'] as const) {
    const value = body[field]
    if (value === undefined) continue
    if (typeof value !== 'string' || value.length === 0) {
      logAdminAudit(logger, { adminUserId, action: 'user.edit', targetId: id, result: 'rejected', code: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field })
    }
    patch[field] = value
  }
  const role = body['role']
  if (role !== undefined) {
    if (role !== 'admin' && role !== 'user') {
      logAdminAudit(logger, { adminUserId, action: 'user.edit', targetId: id, result: 'rejected', code: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'role' })
    }
    patch.role = role
  }
  return auditedUserMutation(logger, adminUserId, 'user.edit', users.edit(id, patch), id)
}

const MODELS_PATH = '/admin/api/models'

/**
 * Route model configuration and visibility grants on the same listener as administrator login.
 * @param auth - The service that verifies administrator tokens.
 * @param models - Model configuration and grant management service.
 * @param maxBytes - Maximum JSON request body size in bytes.
 * @param logger - Optional logger for structured administrative audit records.
 * @returns The protected model management API route.
 */
export function modelsRoute(
  auth: AuthService, models: ModelAdminService, maxBytes: number, logger?: AdminAuditLogger,
): WebRoute {
  return {
    kind: 'prefix',
    path: MODELS_PATH,
    async handler(req, res) {
      const result = authenticateAdminRequest(auth, req.headers.authorization)
      if (result.kind !== 'authorized') {
        req.resume()
        const code = result.kind === 'unavailable' ? 'service_unavailable' : result.kind
        return writeAuthResponse(res, serializeEnterpriseError(code))
      }
      const response = await modelsResponse(req, models, maxBytes, result.userId, logger)
      req.resume()
      return writeAuthResponse(res, response)
    },
  }
}

function modelId(path: string): string | undefined {
  const segment = path.slice(MODELS_PATH.length + 1)
  if (segment === '' || segment.includes('/')) return undefined
  try {
    return decodeURIComponent(segment)
  } catch {
    return undefined
  }
}

function auditedModelMutation(
  logger: AdminAuditLogger | undefined,
  adminUserId: EnterpriseUserId,
  action: string,
  result: ModelWriteResult,
  targetId: string | undefined,
  status: number,
): Response {
  if (result.kind === 'success') {
    logAdminAudit(logger, { adminUserId, action, targetId: targetId ?? result.model.id, result: 'ok' })
    return Response.json(result.model, { status })
  }
  logAdminAudit(logger, {
    adminUserId,
    action,
    ...(targetId === undefined ? {} : { targetId }),
    result: 'rejected',
    code: result.kind,
  })
  return result.kind === 'invalid_request'
    ? serializeEnterpriseError(result.kind, { field: result.field })
    : serializeEnterpriseError(result.kind)
}

async function modelsResponse(
  req: IncomingMessage,
  models: ModelAdminService,
  maxBytes: number,
  adminUserId: EnterpriseUserId,
  logger: AdminAuditLogger | undefined,
): Promise<Response> {
  const { pathname } = new URL(req.url ?? '/', 'http://localhost')
  if (pathname === MODELS_PATH) {
    if (req.method === 'GET') return Response.json(models.list())
    if (req.method !== 'POST') return methodNotAllowed(req, 'GET, POST')
    const body = await readJsonRequest(req, maxBytes)
    if (body === undefined) {
      logAdminAudit(logger, { adminUserId, action: 'model.create', result: 'rejected', code: 'invalid_request' })
      return serializeEnterpriseError('invalid_request')
    }
    return auditedModelMutation(logger, adminUserId, 'model.create', models.create(body), undefined, 201)
  }

  const id = modelId(pathname)
  if (id === undefined) return serializeEnterpriseError('not_found')
  if (req.method === 'GET') {
    const model = models.get(id)
    return model === undefined ? serializeEnterpriseError('not_found') : Response.json(model)
  }
  if (req.method === 'DELETE') {
    if (!models.delete(id)) {
      logAdminAudit(logger, { adminUserId, action: 'model.delete', targetId: id, result: 'rejected', code: 'not_found' })
      return serializeEnterpriseError('not_found')
    }
    logAdminAudit(logger, { adminUserId, action: 'model.delete', targetId: id, result: 'ok' })
    return new Response(null, { status: 204 })
  }
  if (req.method !== 'PATCH') return methodNotAllowed(req, 'GET, PATCH, DELETE')
  const body = await readJsonRequest(req, maxBytes)
  if (body === undefined) {
    logAdminAudit(logger, { adminUserId, action: 'model.edit', targetId: id, result: 'rejected', code: 'invalid_request' })
    return serializeEnterpriseError('invalid_request')
  }
  return auditedModelMutation(logger, adminUserId, 'model.edit', models.edit(id, body), id, 200)
}
