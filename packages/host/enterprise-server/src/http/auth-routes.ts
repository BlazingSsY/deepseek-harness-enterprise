/** HTTP handlers for the enterprise authentication routes. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { AdminAuditRecorder } from '../services/audit-log-service.ts'
import { listCompanyOptions, type CompanyOption } from '../db/org-repository.ts'
import type { AuthAudience, AuthService, ChangePasswordResult, LoginResult } from '../services/auth-service.ts'
import { serializeEnterpriseError } from './errors.ts'

/**
 * Read at most maxBytes from the request body as raw bytes.
 * @param req - Incoming HTTP request.
 * @param maxBytes - Body size limit in bytes.
 * @returns The raw body, or undefined when the limit was exceeded.
 */
export async function readRequestBytes(req: IncomingMessage, maxBytes: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.byteLength
    if (size > maxBytes) {
      req.resume()
      return undefined
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

/**
 * Read at most maxBytes from the request body.
 * @param req - Incoming HTTP request.
 * @param maxBytes - Body size limit in bytes.
 * @returns UTF-8 body text, or undefined when the limit was exceeded.
 */
export async function readRequestText(req: IncomingMessage, maxBytes: number): Promise<string | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.byteLength
    if (size > maxBytes) {
      req.resume()
      return undefined
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

/**
 * Check whether a parsed JSON value is a non-null, non-array object.
 * @param value - Parsed JSON value.
 * @returns True when the value is a plain JSON object.
 */
export function isJsonObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read and parse an application/json request object within the byte limit.
 * @param req - Incoming HTTP request.
 * @param maxBytes - Maximum request body size in bytes.
 * @returns The parsed JSON object, or undefined when content type, size, or JSON syntax is invalid.
 */
export async function readJsonObject(req: IncomingMessage, maxBytes: number): Promise<object | undefined> {
  if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    req.resume()
    return undefined
  }
  try {
    const text = await readRequestText(req, maxBytes)
    if (text === undefined) return undefined
    const body: unknown = JSON.parse(text)
    return isJsonObject(body) ? body : undefined
  } catch {
    return undefined
  }
}

/**
 * Parse a bounded application/json body containing one record object.
 * @param req - Incoming HTTP request.
 * @param maxBytes - Maximum request body size in bytes.
 * @returns The record object, or undefined for unsupported media, syntax, shape, or size.
 */
export async function readJsonRequest(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown> | undefined> {
  return (await readJsonObject(req, maxBytes)) as Record<string, unknown> | undefined
}

async function authResponse(
  req: IncomingMessage,
  maxBytes: number,
  respond: (body: object, authorization: string | undefined) => Response | Promise<Response>,
): Promise<Response> {
  if (req.method !== 'POST') {
    req.resume()
    const response = serializeEnterpriseError('method_not_allowed')
    response.headers.set('allow', 'POST')
    return response
  }
  const body = await readJsonObject(req, maxBytes)
  if (body === undefined) return serializeEnterpriseError('invalid_request')
  return respond(body, req.headers.authorization)
}

function createAuthPostHandler(
  maxBytes: number,
  respond: (body: object, authorization: string | undefined) => Response | Promise<Response>,
): WebRoute['handler'] {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    await writeAuthResponse(res, await authResponse(req, maxBytes, respond))
  }
}

/**
 * Write an authentication response with the shared JSON and cache headers.
 * Binary payloads (spreadsheet downloads) pass through byte for byte.
 * @param res - The outgoing HTTP response.
 * @param response - The selected public authentication response.
 */
export async function writeAuthResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers = Object.fromEntries(response.headers)
  const contentType = headers['content-type'] ?? ''
  const isText = contentType.startsWith('application/json') || contentType.startsWith('text/')
  const body = isText ? await response.text() : Buffer.from(await response.arrayBuffer())
  if (headers['content-type'] === 'application/json') headers['content-type'] = 'application/json; charset=utf-8'
  res.writeHead(response.status, { ...headers, 'cache-control': 'no-store' })
  res.end(body)
}

/**
 * Read a compact Bearer token from an Authorization header.
 * @param authorization - The request's Authorization header.
 * @returns The token text if the header uses the Bearer scheme.
 */
export function readBearerToken(authorization: string | undefined): string | undefined {
  return /^Bearer +(\S+)$/iu.exec(authorization ?? '')?.[1]
}

function auditAdminLogin(audit: AdminAuditRecorder | undefined, username: string, result: LoginResult): void {
  if (audit === undefined) return
  if (result.kind === 'success') {
    audit.record({ adminUserId: result.body.userId, action: 'admin.login', result: 'ok' })
    return
  }
  audit.record({
    adminUserId: '',
    adminUsername: username,
    action: 'admin.login',
    result: 'rejected',
    errorCode: result.kind === 'unavailable' ? 'service_unavailable' : result.kind,
  })
}

function auditAdminChangePassword(audit: AdminAuditRecorder | undefined, result: ChangePasswordResult): void {
  if (audit === undefined) return
  if (result.kind === 'success') {
    audit.record({ adminUserId: result.body.userId, action: 'admin.change_password', result: 'ok' })
    return
  }
  audit.record({
    adminUserId: '',
    action: 'admin.change_password',
    result: 'rejected',
    errorCode: result.kind === 'unavailable' ? 'service_unavailable' : result.kind,
  })
}

/**
 * Create the handler for the exact enterprise login path.
 * @param auth - The service that verifies credentials and issues tokens.
 * @param maxBytes - Maximum JSON request body size in bytes.
 * @param audience - The client or administrator login surface.
 * @param audit - Optional recorder persisting administrator login audit records.
 * @returns A handler that writes the public login response.
 */
export function createLoginHandler(
  auth: AuthService, maxBytes: number, audience: AuthAudience = 'client', audit?: AdminAuditRecorder,
): WebRoute['handler'] {
  return createAuthPostHandler(maxBytes, async (body) => {
    if (!('username' in body) || typeof body.username !== 'string' || body.username.length === 0) {
      return serializeEnterpriseError('invalid_request', { field: 'username' })
    }
    if (!('password' in body) || typeof body.password !== 'string' || body.password.length === 0) {
      return serializeEnterpriseError('invalid_request', { field: 'password' })
    }
    if ('companyId' in body && typeof body.companyId !== 'string') {
      return serializeEnterpriseError('invalid_request', { field: 'companyId' })
    }
    const companyId = 'companyId' in body && typeof body.companyId === 'string' ? body.companyId : undefined

    const result = await auth.login(body.username, body.password, audience, companyId)
    if (audience === 'admin') auditAdminLogin(audit, body.username, result)
    if (result.kind === 'success') return Response.json(result.body)
    if (result.kind === 'unavailable') return serializeEnterpriseError('service_unavailable')
    if (result.kind === 'account_locked') return serializeEnterpriseError(result.kind, result)
    return serializeEnterpriseError(result.kind)
  })
}

/**
 * Create the handler for the exact public company options path.
 * @param db - The enterprise service's open SQLite connection.
 * @returns A handler that writes the sign-in company options without authentication.
 */
export function createCompaniesHandler(db: DatabaseSync): WebRoute['handler'] {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let response: Response
    if (req.method !== 'GET') {
      req.resume()
      response = serializeEnterpriseError('method_not_allowed')
      response.headers.set('allow', 'GET')
    } else {
      req.resume()
      const companies: CompanyOption[] = listCompanyOptions(db)
      response = Response.json({ companies })
    }
    await writeAuthResponse(res, response)
  }
}

/**
 * Create the handler for the exact enterprise refresh path.
 * @param auth - The service that validates and rotates refresh tokens.
 * @param maxBytes - Maximum request body size in bytes.
 * @returns A handler that writes a replacement token set or a public error.
 */
export function createRefreshHandler(auth: AuthService, maxBytes: number): WebRoute['handler'] {
  return createAuthPostHandler(maxBytes, (body) => {
    if (!('refreshToken' in body) || typeof body.refreshToken !== 'string') {
      return serializeEnterpriseError('invalid_request', { field: 'refreshToken' })
    }

    const result = auth.refresh(body.refreshToken)
    if (result.kind === 'success') return Response.json(result.body)
    if (result.kind === 'unavailable') return serializeEnterpriseError('service_unavailable')
    return serializeEnterpriseError(result.kind)
  })
}

/**
 * Create the handler for the exact enterprise logout path.
 * @param auth - The service that revokes the device's refresh tokens.
 * @param maxBytes - Maximum request body size in bytes.
 * @returns A handler that writes an empty 204 or a public error.
 */
export function createLogoutHandler(auth: AuthService, maxBytes: number): WebRoute['handler'] {
  return createAuthPostHandler(maxBytes, (body) => {
    if (!('refreshToken' in body) || typeof body.refreshToken !== 'string' || body.refreshToken.length === 0) {
      return serializeEnterpriseError('invalid_request', { field: 'refreshToken' })
    }

    if (auth.logout(body.refreshToken) === 'unavailable') return serializeEnterpriseError('service_unavailable')
    return new Response(null, { status: 204 })
  })
}

/**
 * Create the handler for the exact enterprise password change path.
 * @param auth - The service that verifies credentials and replaces tokens.
 * @param maxBytes - Maximum request body size in bytes.
 * @param audience - The client or administrator password change surface.
 * @param audit - Optional recorder persisting administrator change audit records.
 * @returns A handler that writes replacement credentials or a public error.
 */
export function createChangePasswordHandler(
  auth: AuthService, maxBytes: number, audience: AuthAudience = 'client', audit?: AdminAuditRecorder,
): WebRoute['handler'] {
  return createAuthPostHandler(maxBytes, async (body, authorization) => {
    const token = readBearerToken(authorization)
    if (token === undefined) return serializeEnterpriseError('unauthorized')
    if (!('oldPassword' in body) || typeof body.oldPassword !== 'string' || body.oldPassword.length === 0) {
      return serializeEnterpriseError('invalid_request', { field: 'oldPassword' })
    }
    if (!('newPassword' in body) || typeof body.newPassword !== 'string' || body.newPassword.length === 0) {
      return serializeEnterpriseError('invalid_request', { field: 'newPassword' })
    }

    const result = await auth.changePassword(token, body.oldPassword, body.newPassword, audience)
    if (audience === 'admin') auditAdminChangePassword(audit, result)
    if (result.kind === 'success') return Response.json(result.body)
    if (result.kind === 'unavailable') return serializeEnterpriseError('service_unavailable')
    if (result.kind === 'account_locked') return serializeEnterpriseError(result.kind, result)
    return serializeEnterpriseError(result.kind)
  })
}
