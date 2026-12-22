/** Same-listener routes for administrator authentication and management authorization. */
import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { mapUserImportHeaders, parseUserCsv, USER_IMPORT_FIELDS, type UserImportField } from '../csv/user-csv.ts'
import type { AdminUserQuery } from '../db/repository.ts'
import type { AuditLogService } from '../services/audit-log-service.ts'
import { AdminAuditRecorder } from '../services/audit-log-service.ts'
import { isValidPasswordLength, type AuthService } from '../services/auth-service.ts'
import type { ClientKeyService } from '../services/client-key-service.ts'
import type { ModelAdminService, ModelWriteResult } from '../services/model-admin-service.ts'
import { isNotificationStatus, type NotificationAdminService, type NotificationWriteResult } from '../services/notification-service.ts'
import type { OrgAdminService } from '../services/org-admin-service.ts'
import type { OverviewService } from '../services/overview-service.ts'
import type { SessionService } from '../services/session-service.ts'
import type { SettingsService } from '../services/settings-service.ts'
import type { TokenUsageQuery, TokenUsageService } from '../services/token-usage-service.ts'
import type { UpstreamProbeService } from '../services/upstream-probe-service.ts'
import { isCrossOriginUpstreamChange, parseUpstreamBaseUrl } from '../services/upstream-probe-service.ts'
import {
  parseNewUser, type UserAdminResult, type UserAdminService, type UserEditInput, type UserImportRow,
} from '../services/user-admin-service.ts'
import type { EnterpriseUserId } from '../types.ts'
import { buildUserXlsx, parseUserXlsx, type XlsxRow, type XlsxSheet } from '../xlsx/user-xlsx.ts'
import { authenticateAdminRequest } from './admin-guard.ts'
import {
  createAdminLogoutHandler, createAdminRefreshHandler, createChangePasswordHandler, createLoginHandler, readJsonObject, readJsonRequest,
  readRequestBytes, readRequestText, writeAuthResponse,
} from './auth-routes.ts'
import { serializeEnterpriseError } from './errors.ts'

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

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
    { kind: 'exact', path: '/admin/api/auth/refresh', handler: createAdminRefreshHandler(auth) },
    { kind: 'exact', path: '/admin/api/auth/logout', handler: createAdminLogoutHandler(auth, audit) },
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
  const path = new URL(req.url as string, 'http://x').pathname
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
      if (req.method === 'PATCH' || req.method === 'PUT') {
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
      response.headers.set('allow', 'GET, PATCH, PUT')
      return response
    }),
  }
}

const NOTIFICATIONS_PATH = '/admin/api/notifications'

function notificationWriteResponse(
  audit: AdminAuditRecorder | undefined,
  adminUserId: EnterpriseUserId,
  action: string,
  result: NotificationWriteResult,
  targetId: string | undefined,
  status: number,
): Response {
  if (result.kind === 'success') {
    logAdminAudit(audit, { adminUserId, action, targetId: targetId ?? String(result.notification.id), result: 'ok' })
    return Response.json(result.notification, { status })
  }
  logAdminAudit(audit, {
    adminUserId,
    action,
    ...(targetId === undefined ? {} : { targetId }),
    result: 'rejected',
    errorCode: result.kind,
  })
  return result.kind === 'invalid_request'
    ? serializeEnterpriseError(result.kind, result.field === undefined ? {} : { field: result.field })
    : serializeEnterpriseError(result.kind)
}

async function notificationsResponse(
  req: IncomingMessage,
  notifications: NotificationAdminService,
  maxBytes: number,
  adminUserId: EnterpriseUserId,
  audit: AdminAuditRecorder | undefined,
): Promise<Response> {
  const url = new URL(req.url as string, 'http://x')
  const suffix = url.pathname.slice(NOTIFICATIONS_PATH.length)

  if (suffix === '') {
    if (req.method === 'GET') {
      const status = url.searchParams.get('status')
      if (status === null || status === '') return Response.json(notifications.list())
      if (!isNotificationStatus(status)) return serializeEnterpriseError('invalid_request', { field: 'status' })
      return Response.json(notifications.list(status))
    }
    if (req.method !== 'POST') return methodNotAllowed(req, 'GET, POST')
    const body = await readJsonRequest(req, maxBytes)
    if (body === undefined) {
      logAdminAudit(audit, { adminUserId, action: 'notification.create', result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request')
    }
    return notificationWriteResponse(
      audit, adminUserId, 'notification.create', notifications.create(body, adminUserId), undefined, 201,
    )
  }

  const match = /^\/([^/]+)(?:\/([^/]+))?$/u.exec(suffix)
  if (match === null) return serializeEnterpriseError('not_found')
  let id: string
  try {
    id = decodeURIComponent(match[1] as string)
  } catch {
    return serializeEnterpriseError('not_found')
  }
  const action = match[2]

  if (action === undefined) {
    if (req.method === 'DELETE') {
      const result = notifications.remove(id)
      if (result.kind === 'success') {
        logAdminAudit(audit, { adminUserId, action: 'notification.delete', targetId: id, result: 'ok' })
        return new Response(null, { status: 204 })
      }
      logAdminAudit(audit, {
        adminUserId, action: 'notification.delete', targetId: id, result: 'rejected', errorCode: result.kind,
      })
      return serializeEnterpriseError(result.kind)
    }
    if (req.method !== 'PUT' && req.method !== 'PATCH') return methodNotAllowed(req, 'PUT, PATCH, DELETE')
    const body = await readJsonRequest(req, maxBytes)
    if (body === undefined) {
      logAdminAudit(audit, {
        adminUserId, action: 'notification.edit', targetId: id, result: 'rejected', errorCode: 'invalid_request',
      })
      return serializeEnterpriseError('invalid_request')
    }
    return notificationWriteResponse(audit, adminUserId, 'notification.edit', notifications.edit(id, body), id, 200)
  }
  if (action === 'publish') {
    if (req.method !== 'POST') return methodNotAllowed(req, 'POST')
    return notificationWriteResponse(audit, adminUserId, 'notification.publish', notifications.publish(id), id, 200)
  }
  if (action === 'unpublish') {
    if (req.method !== 'POST') return methodNotAllowed(req, 'POST')
    return notificationWriteResponse(audit, adminUserId, 'notification.unpublish', notifications.unpublish(id), id, 200)
  }
  return serializeEnterpriseError('not_found')
}

/**
 * Route administrative notification CRUD, publishing, and retraction.
 * @param auth - The service that verifies administrator tokens.
 * @param notifications - The notification management service.
 * @param maxBytes - Maximum JSON request body size in bytes.
 * @param audit - Optional recorder for structured and persisted audit records.
 * @returns The protected notification management API route.
 */
export function notificationsRoute(
  auth: AuthService, notifications: NotificationAdminService, maxBytes: number, audit?: AdminAuditRecorder,
): WebRoute {
  return {
    kind: 'prefix',
    path: NOTIFICATIONS_PATH,
    handler: guardedAdminRoute(auth, (req, userId) => notificationsResponse(req, notifications, maxBytes, userId, audit)),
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

function readTokenUsageQuery(req: IncomingMessage): TokenUsageQuery {
  const params = new URL(req.url as string, 'http://x').searchParams
  const value = (name: string): string | undefined => {
    const raw = params.get(name)
    return raw === null ? undefined : raw
  }
  const query: TokenUsageQuery = {}
  const range = value('range')
  const startDate = value('startDate')
  const endDate = value('endDate')
  const modelId = value('modelId')
  const companyId = value('companyId')
  if (range !== undefined) query.range = range
  if (startDate !== undefined) query.startDate = startDate
  if (endDate !== undefined) query.endDate = endDate
  if (modelId !== undefined) query.modelId = modelId
  if (companyId !== undefined) query.companyId = companyId
  return query
}

/**
 * Route the token usage dashboard report and its CSV export.
 * @param auth - The service that verifies administrator tokens.
 * @param usage - The service that aggregates token usage and exports CSV.
 * @returns The protected token usage API routes.
 */
export function tokenUsageRoutes(auth: AuthService, usage: TokenUsageService): WebRoute[] {
  return [
    {
      kind: 'exact',
      path: '/admin/api/token-usage',
      handler: guardedAdminRoute(auth, (req) => {
        if (req.method !== 'GET') return methodNotAllowed(req, 'GET')
        const result = usage.report(readTokenUsageQuery(req))
        if (result.kind !== 'success') return serializeEnterpriseError('invalid_request', { field: result.field })
        return Response.json(result.report)
      }),
    },
    {
      kind: 'exact',
      path: '/admin/api/token-usage/export.csv',
      handler: guardedAdminRoute(auth, (req) => {
        if (req.method !== 'GET') return methodNotAllowed(req, 'GET')
        const result = usage.exportCsv(readTokenUsageQuery(req))
        if (result.kind !== 'success') return serializeEnterpriseError('invalid_request', { field: result.field })
        return new Response(result.csv, {
          status: 200,
          headers: {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': `attachment; filename="${result.filename}"`,
            'cache-control': 'no-store',
          },
        })
      }),
    },
  ]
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
      const params = new URL(req.url as string, 'http://x').searchParams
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
const USERS_IMPORT_PATH = USERS_PATH + '/import'
const USERS_IMPORT_PREVIEW_PATH = USERS_PATH + '/import/preview'
const USERS_IMPORT_TEMPLATE_PATH = USERS_PATH + '/import-template'
const USERS_EXPORT_PATH = USERS_PATH + '/export'

const IMPORT_TEMPLATE_HEADERS = ['账号名', '用户名', '工号', '公司', '部门', '初始密码']
const EXPORT_HEADERS = ['账号名', '用户名', '工号', '公司', '部门', '角色', '状态', '锁定至', '待改密', '创建时间', '更新时间']

/**
 * Route user management, bulk import, preview, template download, and export on
 * the same listener as administrator login.
 * @param auth - The service that verifies administrator tokens.
 * @param users - The user management and bulk import service.
 * @param maxBytes - Maximum JSON request body size in bytes.
 * @param maxCsvBytes - Maximum CSV or XLSX upload body size in bytes.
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
    handler: guardedAdminRoute(auth, (req, userId) => usersResponse(req, auth, users, maxBytes, maxCsvBytes, userId, audit)),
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
  if (result.kind === 'company_not_found') return serializeEnterpriseError('invalid_request', { field: 'companyId' })
  if (result.kind === 'invalid_department') return serializeEnterpriseError('invalid_request', { field: 'departmentId' })
  if (result.kind === 'invalid_request') return serializeEnterpriseError(result.kind, { field: result.field })
  return serializeEnterpriseError(result.kind)
}

function contentDisposition(filename: string): string {
  const encoded = encodeURIComponent(filename)
  return `attachment; filename="${encoded}"; filename*=UTF-8''${encoded}`
}

function xlsxResponse(bytes: Buffer, filename: string): Response {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'content-type': XLSX_MIME,
      'content-disposition': contentDisposition(filename),
      'cache-control': 'no-store',
    },
  })
}

/** Rows parsed from an uploaded `.xlsx` or CSV import file. */
type ParsedImportFile = { rows: UserImportRow[] } | { invalid: 'invalid_request' | 'file' | 'csv' | UserImportField }

function rowsFromCells(rows: readonly XlsxRow[], mapping: Record<UserImportField, number>): UserImportRow[] {
  return rows.map((row) => {
    const values = {} as Record<UserImportField, string>
    for (const field of USER_IMPORT_FIELDS) {
      // The credential cell is preserved verbatim; every other field is trimmed.
      const cell = row.sparseCells.get(mapping[field]) ?? ''
      values[field] = field === 'password' ? cell : cell.trim()
    }
    return { line: row.line, values }
  })
}

async function readImportFile(req: IncomingMessage, maxBytes: number): Promise<ParsedImportFile> {
  const media = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  if (media === 'text/csv') {
    const text = await readRequestText(req, maxBytes).catch(() => undefined)
    if (text === undefined) return { invalid: 'invalid_request' }
    const records = parseUserCsv(text)
    if (records === undefined) return { invalid: 'csv' }
    const mapped = mapUserImportHeaders((records[0] as string[]).map(header => header.trim()))
    if ('missing' in mapped) return { invalid: mapped.missing }
    const rows: UserImportRow[] = []
    for (let index = 1; index < records.length; index += 1) {
      const record = records[index]
      if (record === undefined || record.length === 0) continue
      const values = {} as Record<UserImportField, string>
      for (const field of USER_IMPORT_FIELDS) {
        values[field] = field === 'password'
          ? (record[mapped[field]] ?? '')
          : (record[mapped[field]] ?? '').trim()
      }
      rows.push({ line: index, values })
    }
    return { rows }
  }
  const bytes = await readRequestBytes(req, maxBytes).catch(() => undefined)
  if (bytes === undefined) return { invalid: 'invalid_request' }
  let sheet: XlsxSheet
  try {
    sheet = parseUserXlsx(bytes, maxBytes)
  } catch {
    return { invalid: 'file' }
  }
  const mapped = mapUserImportHeaders(sheet.headers)
  if ('missing' in mapped) return { invalid: mapped.missing }
  return { rows: rowsFromCells(sheet.rows, mapped) }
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
  let rows: UserImportRow[] | undefined
  if (media === XLSX_MIME || media === 'text/csv') {
    const parsed = await readImportFile(req, maxBytes)
    if (!('rows' in parsed)) {
      logAdminAudit(audit, { adminUserId, action: 'user.import', result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: parsed.invalid === 'file' ? 'file' : parsed.invalid })
    }
    rows = parsed.rows
  } else {
    const body = await readJsonRequest(req, maxBytes)
    if (body === undefined) {
      logAdminAudit(audit, { adminUserId, action: 'user.import', result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request')
    }
    const csv = body['csv']
    if (typeof csv !== 'string') {
      logAdminAudit(audit, { adminUserId, action: 'user.import', result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'csv' })
    }
    const parsed = await users.importCsv(csv)
    return importResultResponse(parsed, adminUserId, audit)
  }
  const result = await users.importRows(rows)
  return importResultResponse(result, adminUserId, audit)
}

function importResultResponse(
  result: Awaited<ReturnType<UserAdminService['importRows']>>,
  adminUserId: EnterpriseUserId,
  audit: AdminAuditRecorder | undefined,
): Response {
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

async function importPreviewResponse(
  req: IncomingMessage,
  users: UserAdminService,
  maxBytes: number,
  adminUserId: EnterpriseUserId,
  audit: AdminAuditRecorder | undefined,
): Promise<Response> {
  if (req.method !== 'POST') return methodNotAllowed(req, 'POST')
  const parsed = await readImportFile(req, maxBytes)
  if (!('rows' in parsed)) {
    logAdminAudit(audit, { adminUserId, action: 'user.import.preview', result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request', { field: parsed.invalid === 'file' ? 'file' : parsed.invalid })
  }
  const result = users.previewRows(parsed.rows)
  if (result.kind !== 'success') return serializeEnterpriseError('service_unavailable')
  logAdminAudit(audit, {
    adminUserId,
    action: 'user.import.preview',
    summary: `total=${result.total}, errors=${result.errorCount}`,
    result: 'ok',
  })
  return Response.json({ total: result.total, validCount: result.validCount, errorCount: result.errorCount, rows: result.rows })
}

function importTemplateResponse(
  req: IncomingMessage,
  users: UserAdminService,
): Response {
  if (req.method !== 'GET') return methodNotAllowed(req, 'GET')
  const company = users.firstCompanyName() ?? '某单位'
  const bytes = buildUserXlsx({
    headers: IMPORT_TEMPLATE_HEADERS,
    rows: [[
      'zhang.san', '张三', '00101', company, '综合部', randomBytes(9).toString('base64url'),
    ]],
    textColumns: [2],
  })
  return xlsxResponse(bytes, '用户批量导入模板.xlsx')
}

function formatExportTime(value: number | null): string {
  return value === null ? '' : new Date(value).toISOString()
}

function usersExportResponse(
  req: IncomingMessage,
  users: UserAdminService,
): Response {
  if (req.method !== 'GET') return methodNotAllowed(req, 'GET')
  const params = new URL(req.url as string, 'http://x').searchParams
  const ids = params.get('ids')?.split(',').map(id => id.trim()).filter(id => id !== '')
  const companyId = params.get('companyId')
  const departmentId = params.get('departmentId')
  const listed = users.list({
    search: params.get('search') ?? params.get('q') ?? '',
    ...(companyId === null || companyId === '' ? {} : { companyId }),
    ...(departmentId === null || departmentId === '' ? {} : { departmentId }),
  })
  const selected = ids === undefined ? listed : listed.filter(user => ids.includes(user.id))
  const bytes = buildUserXlsx({
    headers: EXPORT_HEADERS,
    rows: selected.map(user => [
      user.username, user.displayName, user.employeeNo, user.company, user.department,
      user.role, user.status, formatExportTime(user.lockedUntil), user.mustChangePassword ? '是' : '否',
      formatExportTime(user.createdAt), formatExportTime(user.updatedAt),
    ]),
    textColumns: [2],
  })
  return xlsxResponse(bytes, '用户名单.xlsx')
}

function usersListQuery(url: URL): AdminUserQuery {
  const search = url.searchParams.get('search') ?? url.searchParams.get('q') ?? ''
  const companyId = url.searchParams.get('companyId')
  const departmentId = url.searchParams.get('departmentId')
  return {
    search,
    ...(companyId === null || companyId === '' ? {} : { companyId }),
    ...(departmentId === null || departmentId === '' ? {} : { departmentId }),
  }
}
async function usersResponse(
  req: IncomingMessage,
  auth: AuthService,
  users: UserAdminService,
  maxBytes: number,
  maxCsvBytes: number,
  adminUserId: EnterpriseUserId,
  audit: AdminAuditRecorder | undefined,
): Promise<Response> {
  const url = new URL(req.url as string, 'http://x')
  if (url.pathname === USERS_IMPORT_PATH) return importResponse(req, users, maxCsvBytes, adminUserId, audit)
  if (url.pathname === USERS_IMPORT_PREVIEW_PATH) {
    return importPreviewResponse(req, users, maxCsvBytes, adminUserId, audit)
  }
  if (url.pathname === USERS_IMPORT_TEMPLATE_PATH) return importTemplateResponse(req, users)
  if (url.pathname === USERS_EXPORT_PATH) return usersExportResponse(req, users)
  if (url.pathname === USERS_PATH) {
    if (req.method === 'GET') return Response.json(users.list(usersListQuery(url)))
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
    idText = decodeURIComponent(match[1] as string)
  } catch {
    return serializeEnterpriseError('not_found')
  }
  if (idText === '' || idText === 'import' || idText === 'import-template' || idText === 'export') {
    return serializeEnterpriseError('not_found')
  }
  const action = match[2]
  const id = brandString<EnterpriseUserId>(idText)

  if (action === 'unlock') {
    if (req.method !== 'POST') return methodNotAllowed(req, 'POST')
    req.resume()
    const result = users.unlock(id)
    auth.clearLoginLock(id)
    return auditedUserMutation(audit, adminUserId, 'user.unlock', result, id)
  }
  if (action !== undefined && action !== 'status' && action !== 'reset-password') {
    return serializeEnterpriseError('not_found')
  }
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
    if (typeof password !== 'string' || !isValidPasswordLength(password)) {
      logAdminAudit(audit, { adminUserId, action: auditAction, targetId: id, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'password' })
    }
    const first = body['mustChangePassword']
    if (first !== undefined && typeof first !== 'boolean') {
      logAdminAudit(audit, { adminUserId, action: auditAction, targetId: id, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'mustChangePassword' })
    }
    const reset = await users.resetPassword(id, password, first ?? true)
    auth.clearLoginLock(id)
    return auditedUserMutation(audit, adminUserId, auditAction, reset, id)
  }
  return editResponse(users, id, body, adminUserId, audit)
}

const EDIT_TEXT_FIELDS = ['displayName', 'employeeNo', 'companyId', 'departmentId', 'departmentName'] as const

function editResponse(
  users: UserAdminService,
  id: EnterpriseUserId,
  body: Record<string, unknown>,
  adminUserId: EnterpriseUserId,
  audit: AdminAuditRecorder | undefined,
): Response {
  const patch: Record<string, string> = {}
  for (const field of EDIT_TEXT_FIELDS) {
    const value = body[field]
    if (value === undefined) continue
    if (typeof value !== 'string' || value.trim().length === 0) {
      logAdminAudit(audit, { adminUserId, action: 'user.edit', targetId: id, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field })
    }
    patch[field] = value.trim()
  }
  const role = body['role']
  if (role !== undefined) {
    if (role !== 'admin' && role !== 'user') {
      logAdminAudit(audit, { adminUserId, action: 'user.edit', targetId: id, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'role' })
    }
    patch.role = role
  }
  const status = body['status']
  if (status !== undefined) {
    if (status !== 'active' && status !== 'disabled') {
      logAdminAudit(audit, { adminUserId, action: 'user.edit', targetId: id, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'status' })
    }
    patch.status = status
  }
  const mustChangePassword = body['mustChangePassword']
  if (mustChangePassword !== undefined) {
    if (typeof mustChangePassword !== 'boolean') {
      logAdminAudit(audit, { adminUserId, action: 'user.edit', targetId: id, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'mustChangePassword' })
    }
  }
  const editInput: UserEditInput = { ...patch, ...(mustChangePassword === undefined ? {} : { mustChangePassword }) }
  return auditedUserMutation(audit, adminUserId, 'user.edit', users.edit(id, editInput), id)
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
  audit: AdminAuditRecorder | undefined,
  adminUserId: EnterpriseUserId,
  action: string,
  result: ModelWriteResult,
  targetId: string | undefined,
  status: number,
): Response {
  if (result.kind === 'success') {
    logAdminAudit(audit, {
      adminUserId,
      action,
      targetId: targetId ?? result.model.id,
      summary: `description=${result.model.description}`,
      result: 'ok',
    })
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
  clearUpstreamApiKey?: unknown
  modelId?: unknown
  syncCapabilities?: unknown
}

async function probeResponse(
  req: IncomingMessage,
  models: ModelAdminService,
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
  const {
    upstreamBaseUrl, upstreamModel, upstreamApiKey, clearUpstreamApiKey: clearRaw, modelId, syncCapabilities: syncRaw,
  } = body as ProbeBody
  if (syncRaw !== undefined && typeof syncRaw !== 'boolean') {
    logAdminAudit(audit, { adminUserId, action: 'model.probe', result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request', { field: 'syncCapabilities' })
  }
  if (clearRaw !== undefined && typeof clearRaw !== 'boolean') {
    logAdminAudit(audit, { adminUserId, action: 'model.probe', result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request', { field: 'clearUpstreamApiKey' })
  }
  const syncCapabilities = syncRaw ?? true
  const clearUpstreamApiKey = clearRaw === true
  const suppliedKey = typeof upstreamApiKey === 'string' && upstreamApiKey.trim().length > 0 ? upstreamApiKey : undefined
  if (clearUpstreamApiKey && suppliedKey !== undefined) {
    logAdminAudit(audit, {
      adminUserId, action: 'model.probe', ...(pathModelId === undefined ? {} : { targetId: pathModelId }),
      result: 'rejected', errorCode: 'invalid_request',
    })
    return serializeEnterpriseError('invalid_request', { field: 'upstreamApiKey' })
  }
  const requestedModelId = pathModelId ?? (typeof modelId === 'string' && modelId.length > 0 ? modelId : undefined)

  let baseUrl: string | undefined
  let modelName: string | undefined
  let apiKey: string | undefined
  if (requestedModelId !== undefined) {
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
      // the probe to a different base URL without a replacement key or explicit clear is refused.
      const validatedOverride = parseUpstreamBaseUrl(override)
      if (validatedOverride !== undefined
        && stored.upstreamApiKey.length > 0
        && isCrossOriginUpstreamChange(stored.upstreamBaseUrl, validatedOverride)
        && suppliedKey === undefined) {
        if (!clearUpstreamApiKey) {
          logAdminAudit(audit, {
            adminUserId, action: 'model.probe', targetId: requestedModelId, result: 'rejected', errorCode: 'cross_origin_api_key_required',
          })
          return serializeEnterpriseError('cross_origin_api_key_required')
        }
        apiKey = undefined
      } else {
        apiKey = clearUpstreamApiKey ? undefined : stored.upstreamApiKey
      }
      baseUrl = validatedOverride ?? override
    } else {
      baseUrl = stored.upstreamBaseUrl
      apiKey = clearUpstreamApiKey ? undefined : stored.upstreamApiKey
    }
    modelName = typeof upstreamModel === 'string' && upstreamModel.length > 0 ? upstreamModel : stored.upstreamModel
  } else {
    baseUrl = typeof upstreamBaseUrl === 'string' ? upstreamBaseUrl : undefined
    modelName = typeof upstreamModel === 'string' ? upstreamModel : undefined
    apiKey = clearUpstreamApiKey ? undefined : suppliedKey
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
  const updatedModel = outcome.ok && requestedModelId !== undefined && syncCapabilities
    && outcome.supportsImage !== undefined
    ? models.syncProbeCapabilities(requestedModelId, outcome.supportsImage)
    : undefined
  const modalitySummary = outcome.ok && outcome.supportsImage !== undefined
    ? `, supportsImage=${String(outcome.supportsImage)}, modality=${outcome.modalityLabel as string}`
    : ''
  const descriptionSummary = updatedModel === undefined ? '' : `, description=${updatedModel.description}`
  logAdminAudit(audit, {
    adminUserId,
    action: 'model.probe',
    targetId: requestedModelId ?? 'adhoc',
    summary: `ok=${String(outcome.ok)}${modalitySummary}${descriptionSummary}`,
    result: outcome.ok ? 'ok' : 'rejected',
    ...(outcome.ok ? {} : { errorCode: 'upstream_error' }),
  })
  return Response.json(updatedModel === undefined ? outcome : { ...outcome, model: updatedModel })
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
  const { pathname } = new URL(req.url as string, 'http://localhost')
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
    return probeResponse(req, models, probe, maxBytes, adminUserId, audit, undefined)
  }
  if (pathname === MODELS_ROTATE_PATH) {
    return rotateResponse(req, models, maxBytes, adminUserId, audit)
  }

  const probeMatch = /^\/([^/]+)\/probe$/u.exec(pathname.slice(MODELS_PATH.length))
  if (probeMatch !== null) {
    let pathModelId: string
    try {
      pathModelId = decodeURIComponent(probeMatch[1] as string)
    } catch {
      return serializeEnterpriseError('not_found')
    }
    return probeResponse(req, models, probe, maxBytes, adminUserId, audit, pathModelId)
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

// ---------------------------------------------------------------------------
// Organization tree, departments, and company model grants
// ---------------------------------------------------------------------------

const ORG_TREE_PATH = '/admin/api/org/tree'
const COMPANIES_PATH = '/admin/api/companies'
const DEPARTMENTS_PATH = '/admin/api/departments'

function serializeOrgCompany(company: ReturnType<OrgAdminService['tree']>[number]): object {
  return {
    id: company.id,
    name: company.name,
    parentId: company.parentId,
    sortOrder: company.sortOrder,
    userCount: company.userCount,
    departments: company.departments.map(department => ({
      id: department.id,
      companyId: department.companyId,
      name: department.name,
      sortOrder: department.sortOrder,
      userCount: department.userCount,
    })),
    grantedModelIds: company.grantedModelIds,
    createdAt: company.createdAt,
    updatedAt: company.updatedAt,
  }
}

const INVALID_FIELD = Symbol('invalid-field')

/** A parsed optional text patch: a trimmed value, absence, or a type rejection. */
type TextPatch = string | undefined | typeof INVALID_FIELD

function optionalTextPatch(body: Record<string, unknown>, field: string): TextPatch {
  const value = body[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim().length === 0) return INVALID_FIELD
  return value.trim()
}

/** A parsed optional parent patch: an ID, null for detach, absence, or a type rejection. */
type ParentPatch = string | null | undefined | typeof INVALID_FIELD

function optionalParentPatch(body: Record<string, unknown>): ParentPatch {
  const value = body['parentId']
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string' || value.trim().length === 0) return INVALID_FIELD
  return value.trim()
}

function optionalSortPatch(body: Record<string, unknown>): number | undefined | typeof INVALID_FIELD {
  const value = body['sortOrder']
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return INVALID_FIELD
  return value
}

/**
 * Route the organization tree, company CRUD, company model grants, and
 * department management.
 * @param auth - The service that verifies administrator tokens.
 * @param org - The organization management service.
 * @param maxBytes - Maximum JSON request body size in bytes.
 * @param audit - Optional recorder for structured and persisted audit records.
 * @returns The protected organization API routes.
 */
export function orgRoutes(
  auth: AuthService, org: OrgAdminService, maxBytes: number, audit?: AdminAuditRecorder,
): WebRoute[] {
  return [
    {
      kind: 'exact',
      path: ORG_TREE_PATH,
      handler: guardedAdminRoute(auth, (req) => {
        if (req.method !== 'GET') return methodNotAllowed(req, 'GET')
        return Response.json({ companies: org.tree().map(serializeOrgCompany) })
      }),
    },
    {
      kind: 'prefix',
      path: COMPANIES_PATH,
      handler: guardedAdminRoute(auth, (req, userId) => companiesResponse(req, org, maxBytes, userId, audit)),
    },
    {
      kind: 'prefix',
      path: DEPARTMENTS_PATH,
      handler: guardedAdminRoute(auth, (req, userId) => departmentsResponse(req, org, maxBytes, userId, audit)),
    },
  ]
}

function companyBodyError(field: string): Response {
  return serializeEnterpriseError('invalid_request', { field })
}

async function companiesResponse(
  req: IncomingMessage,
  org: OrgAdminService,
  maxBytes: number,
  adminUserId: EnterpriseUserId,
  audit: AdminAuditRecorder | undefined,
): Promise<Response> {
  const { pathname } = new URL(req.url as string, 'http://x')
  const suffix = pathname.slice(COMPANIES_PATH.length)

  if (suffix === '') {
    if (req.method !== 'POST') return methodNotAllowed(req, 'POST')
    const body = await readJsonRequest(req, maxBytes)
    if (body === undefined) {
      logAdminAudit(audit, { adminUserId, action: 'company.create', result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request')
    }
    const name = optionalTextPatch(body, 'name')
    if (name === undefined || name === INVALID_FIELD) {
      logAdminAudit(audit, { adminUserId, action: 'company.create', result: 'rejected', errorCode: 'invalid_request' })
      return companyBodyError('name')
    }
    const parentId = optionalParentPatch(body)
    if (parentId === INVALID_FIELD) {
      logAdminAudit(audit, { adminUserId, action: 'company.create', result: 'rejected', errorCode: 'invalid_request' })
      return companyBodyError('parentId')
    }
    const sortOrder = optionalSortPatch(body)
    if (sortOrder === INVALID_FIELD) {
      logAdminAudit(audit, { adminUserId, action: 'company.create', result: 'rejected', errorCode: 'invalid_request' })
      return companyBodyError('sortOrder')
    }
    const result = org.createCompany({ name, parentId: parentId ?? null, sortOrder: sortOrder ?? 0 })
    if (result.kind === 'success') {
      logAdminAudit(audit, { adminUserId, action: 'company.create', targetId: result.company.id, result: 'ok' })
      return Response.json(result.company, { status: 201 })
    }
    logAdminAudit(audit, { adminUserId, action: 'company.create', result: 'rejected', errorCode: result.kind })
    return serializeEnterpriseError(result.kind)
  }

  const modelsMatch = /^\/([^/]+)\/models$/u.exec(suffix)
  if (modelsMatch !== null) {
    if (req.method !== 'PUT') return methodNotAllowed(req, 'PUT')
    let companyId: string
    try {
      companyId = decodeURIComponent(modelsMatch[1] as string)
    } catch {
      return serializeEnterpriseError('not_found')
    }
    const body = await readJsonRequest(req, maxBytes)
    if (body === undefined) {
      logAdminAudit(audit, { adminUserId, action: 'company.models.update', targetId: companyId, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request')
    }
    const modelIds = body['modelIds']
    if (!Array.isArray(modelIds) || !modelIds.every(id => typeof id === 'string' && id.length > 0)) {
      logAdminAudit(audit, { adminUserId, action: 'company.models.update', targetId: companyId, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'modelIds' })
    }
    const result = org.setCompanyModels(companyId, modelIds as string[])
    if (result.kind !== 'success') {
      logAdminAudit(audit, { adminUserId, action: 'company.models.update', targetId: companyId, result: 'rejected', errorCode: result.kind })
      // A supplied model ID that does not exist is a request validation failure;
      // an unknown company is a plain lookup miss.
      if (result.kind === 'model_not_found') return serializeEnterpriseError('invalid_request', { field: 'modelIds' })
      return serializeEnterpriseError(result.kind)
    }
    logAdminAudit(audit, {
      adminUserId, action: 'company.models.update', targetId: companyId,
      summary: `granted=${result.grantedModelIds.length}`, result: 'ok',
    })
    return Response.json({ companyId: result.companyId, grantedModelIds: result.grantedModelIds })
  }

  const departmentsMatch = /^\/([^/]+)\/departments$/u.exec(suffix)
  if (departmentsMatch !== null) {
    if (req.method !== 'POST') return methodNotAllowed(req, 'POST')
    let companyId: string
    try {
      companyId = decodeURIComponent(departmentsMatch[1] as string)
    } catch {
      return serializeEnterpriseError('not_found')
    }
    const body = await readJsonRequest(req, maxBytes)
    if (body === undefined) {
      logAdminAudit(audit, { adminUserId, action: 'department.create', targetId: companyId, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request')
    }
    const name = optionalTextPatch(body, 'name')
    if (name === undefined || name === INVALID_FIELD) {
      logAdminAudit(audit, { adminUserId, action: 'department.create', targetId: companyId, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'name' })
    }
    const sortOrder = optionalSortPatch(body)
    if (sortOrder === INVALID_FIELD) {
      logAdminAudit(audit, { adminUserId, action: 'department.create', targetId: companyId, result: 'rejected', errorCode: 'invalid_request' })
      return serializeEnterpriseError('invalid_request', { field: 'sortOrder' })
    }
    const result = org.createDepartment(companyId, { name, sortOrder: sortOrder ?? 0 })
    if (result.kind === 'success') {
      logAdminAudit(audit, { adminUserId, action: 'department.create', targetId: result.department.id, result: 'ok' })
      return Response.json(result.department, { status: 201 })
    }
    logAdminAudit(audit, { adminUserId, action: 'department.create', targetId: companyId, result: 'rejected', errorCode: result.kind })
    return serializeEnterpriseError(result.kind)
  }

  const companyMatch = /^\/([^/]+)$/u.exec(suffix)
  if (companyMatch === null) return serializeEnterpriseError('not_found')
  let companyId: string
  try {
    companyId = decodeURIComponent(companyMatch[1] as string)
  } catch {
    return serializeEnterpriseError('not_found')
  }

  if (req.method === 'DELETE') {
    const result = org.deleteCompany(companyId)
    if (result.kind === 'success') {
      logAdminAudit(audit, { adminUserId, action: 'company.delete', targetId: companyId, result: 'ok' })
      return new Response(null, { status: 204 })
    }
    logAdminAudit(audit, { adminUserId, action: 'company.delete', targetId: companyId, result: 'rejected', errorCode: result.kind })
    return serializeEnterpriseError(result.kind)
  }
  if (req.method !== 'PATCH') return methodNotAllowed(req, 'PATCH, DELETE')
  const body = await readJsonRequest(req, maxBytes)
  if (body === undefined) {
    logAdminAudit(audit, { adminUserId, action: 'company.edit', targetId: companyId, result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request')
  }
  const patch: { name?: string; parentId?: string | null; sortOrder?: number } = {}
  const name = optionalTextPatch(body, 'name')
  if (name === INVALID_FIELD) {
    logAdminAudit(audit, { adminUserId, action: 'company.edit', targetId: companyId, result: 'rejected', errorCode: 'invalid_request' })
    return companyBodyError('name')
  }
  if (name !== undefined) patch.name = name
  if ('parentId' in body) {
    const parentId = optionalParentPatch(body)
    if (parentId === INVALID_FIELD) {
      logAdminAudit(audit, { adminUserId, action: 'company.edit', targetId: companyId, result: 'rejected', errorCode: 'invalid_request' })
      return companyBodyError('parentId')
    }
    patch.parentId = parentId ?? null
  }
  const sortOrder = optionalSortPatch(body)
  if (sortOrder === INVALID_FIELD) {
    logAdminAudit(audit, { adminUserId, action: 'company.edit', targetId: companyId, result: 'rejected', errorCode: 'invalid_request' })
    return companyBodyError('sortOrder')
  }
  if (sortOrder !== undefined) patch.sortOrder = sortOrder

  const result = org.updateCompany(companyId, patch)
  if (result.kind === 'success') {
    logAdminAudit(audit, { adminUserId, action: 'company.edit', targetId: companyId, result: 'ok' })
    return Response.json(result.company)
  }
  logAdminAudit(audit, { adminUserId, action: 'company.edit', targetId: companyId, result: 'rejected', errorCode: result.kind })
  return serializeEnterpriseError(result.kind)
}

async function departmentsResponse(
  req: IncomingMessage,
  org: OrgAdminService,
  maxBytes: number,
  adminUserId: EnterpriseUserId,
  audit: AdminAuditRecorder | undefined,
): Promise<Response> {
  const { pathname } = new URL(req.url as string, 'http://x')
  const match = /^\/([^/]+)$/u.exec(pathname.slice(DEPARTMENTS_PATH.length))
  if (match === null) return serializeEnterpriseError('not_found')
  let departmentId: string
  try {
    departmentId = decodeURIComponent(match[1] as string)
  } catch {
    return serializeEnterpriseError('not_found')
  }

  if (req.method === 'DELETE') {
    const result = org.deleteDepartment(departmentId)
    if (result.kind === 'success') {
      logAdminAudit(audit, { adminUserId, action: 'department.delete', targetId: departmentId, result: 'ok' })
      return new Response(null, { status: 204 })
    }
    logAdminAudit(audit, { adminUserId, action: 'department.delete', targetId: departmentId, result: 'rejected', errorCode: result.kind })
    return serializeEnterpriseError(result.kind)
  }
  if (req.method !== 'PATCH') return methodNotAllowed(req, 'PATCH, DELETE')
  const body = await readJsonRequest(req, maxBytes)
  if (body === undefined) {
    logAdminAudit(audit, { adminUserId, action: 'department.edit', targetId: departmentId, result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request')
  }
  const patch: { name?: string; sortOrder?: number } = {}
  const name = optionalTextPatch(body, 'name')
  if (name === INVALID_FIELD) {
    logAdminAudit(audit, { adminUserId, action: 'department.edit', targetId: departmentId, result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request', { field: 'name' })
  }
  if (name !== undefined) patch.name = name
  const sortOrder = optionalSortPatch(body)
  if (sortOrder === INVALID_FIELD) {
    logAdminAudit(audit, { adminUserId, action: 'department.edit', targetId: departmentId, result: 'rejected', errorCode: 'invalid_request' })
    return serializeEnterpriseError('invalid_request', { field: 'sortOrder' })
  }
  if (sortOrder !== undefined) patch.sortOrder = sortOrder

  const result = org.updateDepartment(departmentId, patch)
  if (result.kind === 'success') {
    logAdminAudit(audit, { adminUserId, action: 'department.edit', targetId: departmentId, result: 'ok' })
    return Response.json(result.department)
  }
  logAdminAudit(audit, { adminUserId, action: 'department.edit', targetId: departmentId, result: 'rejected', errorCode: result.kind })
  return serializeEnterpriseError(result.kind)
}
