import { endSession, getSession, requirePasswordChange } from './session.ts'

export interface AccessResponse {
  userId: string
  username: string
  displayName: string
  accessToken: string
  accessExpiresAt: number
  mustChangePassword: boolean
}

export interface RuntimeSettings {
  lockThreshold: number
  lockSeconds: number
  accessTtlSeconds: number
  refreshTtlSeconds: number
  upstreamTimeoutMs: number
}

export interface AuditLog {
  id: number
  timestamp: number
  adminUserId: string
  adminUsername: string
  action: string
  targetId: string | null
  summary: string | null
  result: 'ok' | 'rejected'
  errorCode: string | null
}

export interface Overview {
  counts: {
    models: Record<'total' | 'online' | 'offline', number>
    users: Record<'total' | 'active' | 'locked' | 'mustChangePassword', number>
    clientKeys: { active: number; latestUsedAt: number | null }
    refreshTokens: { active: number }
  }
  queue: {
    lockedAccounts: { userId: string; username: string; displayName: string; lockedUntil: number }[]
    offlineModels: { id: string; displayName: string | null; updatedAt: number }[]
    noOnlineModels: boolean
    activeAdminCount: number
    staleClientKeys: { id: string; name: string; lastUsedAt: number | null; createdAt: number }[]
  }
  runtime: { serviceVersion: string; schemaVersion: number; healthy: boolean; settings: RuntimeSettings }
  recentAuditLogs: AuditLog[]
}

export type Role = 'admin' | 'user'

/** Five-field user profile: account name, user name, employee number, company, and department. */
export interface User {
  id: string
  username: string
  displayName: string
  employeeNo: string
  companyId: string
  company: string
  departmentId: string
  department: string
  role: Role
  status: 'active' | 'disabled'
  mustChangePassword: boolean
  failedAttempts: number
  lockedUntil: number | null
  createdAt: number
  updatedAt: number
}

export interface OrgDepartment {
  id: string
  companyId: string
  name: string
  sortOrder: number
  userCount: number
}

/** One organization unit; hierarchy is expressed only through `parentId`, never through a level label. */
export interface OrgCompany {
  id: string
  name: string
  parentId: string | null
  sortOrder: number
  userCount: number
  departments: OrgDepartment[]
  grantedModelIds: string[]
  createdAt: number
  updatedAt: number
}

export interface ImportRowError {
  line: number
  username: string
  employeeNo: string
  code: string
  field?: string
}

export interface ImportResult {
  created: number
  failed: number
  errors: ImportRowError[]
}

export interface ImportPreviewRow {
  line: number
  username: string
  displayName: string
  employeeNo: string
  company: string
  department: string
  status: 'ok' | 'error'
  willCreateDepartment?: boolean
  code?: string
  field?: string
  message?: string
}

export interface ImportPreview {
  total: number
  validCount: number
  errorCount: number
  rows: ImportPreviewRow[]
}

export interface Capabilities {
  tools: boolean
  image: boolean
  reasoning: boolean
}

/** Model availability is granted to whole companies only; there is no department or per-user scope. */
export type Visibility = 'all' | 'companies'

export interface Model {
  id: string
  displayName: string | null
  upstreamBaseUrl: string
  upstreamModel: string
  contextLength: number
  maxOutputTokens: number | null
  capabilities: Capabilities
  status: 'online' | 'offline'
  visibility: Visibility
  grants: string[]
  grantedCompanies: { id: string; name: string }[]
  hasUpstreamApiKey: boolean
  upstreamKeyLast4: string | null
  updatedAt: number
}

export interface ProbeOutcome {
  ok: boolean
  statusCode: number | null
  latencyMs: number
  detail: string
}

export interface ClientKey {
  id: string
  name: string
  last4: string
  status: 'active' | 'disabled'
  createdAt: number
  lastUsedAt: number | null
}

const FIELD_LABELS: Record<string, string> = {
  username: '账号名', displayName: '用户名', employeeNo: '工号', company: '公司', companyId: '公司', department: '部门',
  departmentId: '部门', departmentName: '部门', password: '初始密码', role: '角色', status: '状态', file: '导入文件',
  csv: 'CSV 内容', id: '模型 ID', upstreamBaseUrl: '上游网关地址', upstreamModel: '上游模型名', upstreamApiKey: '上游 API Key',
  contextLength: '上下文长度', maxOutputTokens: '最大输出长度', capabilities: '模型能力', visibility: '可见范围', grants: '可用单位',
  modelIds: '模型列表', name: '名称', parentId: '上级单位', sortOrder: '排序', lockThreshold: '锁定阈值', lockSeconds: '锁定时长',
  accessTtlSeconds: '访问令牌有效期', refreshTtlSeconds: '刷新令牌有效期', upstreamTimeoutMs: '上游空闲超时',
  mustChangePassword: '首次登录改密',
}

export function fieldLabel(field: string): string {
  return FIELD_LABELS[field] ?? field
}

/** Chinese reasons for import row diagnostics, keyed by the server's row error code. */
export const IMPORT_ROW_MESSAGES: Record<string, string> = {
  invalid_request: '字段为空或格式无效',
  username_taken: '账号名已存在',
  employee_no_taken: '工号已存在',
  duplicate_username_in_file: '账号名在文件内重复',
  duplicate_employee_no_in_file: '工号在文件内重复',
  company_not_found: '所属单位不存在',
}

const CODE_MESSAGES: Record<string, string> = {
  invalid_credentials: '账号名或密码错误',
  account_disabled: '账号已停用，请联系其他管理员',
  admin_required: '该账号没有管理员权限',
  username_taken: '该账号名已存在',
  employee_no_taken: '该工号已存在',
  company_exists: '单位名称已存在，请使用其他名称',
  company_cycle: '不能将单位移动到自身或其下属单位之下',
  company_in_use: '该单位仍有下属单位或关联用户，请先迁移或清理后再删除',
  company_not_found: '所属单位不存在',
  department_exists: '该单位下已存在同名部门',
  department_in_use: '该部门仍关联用户，请先迁移用户后再删除',
  model_not_found: '所选模型不存在或已被删除',
  model_exists: '该模型 ID 已存在',
  last_admin: '系统至少需要保留一名启用状态的管理员',
  last_client_key: '这是最后一把有效密钥，请先签发新密钥再停用',
  conflict: '数据已被其他操作更新，请刷新后重试',
  not_found: '记录不存在或已被删除',
  service_unavailable: '服务暂时不可用，请稍后重试',
  upstream_error: '上游网关验证未通过，未做任何修改',
}

/** Failure reported by the administration API or by the network. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly field?: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message)
  }
}

async function toError(response: Response): Promise<ApiError> {
  const body = await response.json().catch(() => undefined) as
    { error?: { code?: string; message?: string; field?: string; retryAfterSeconds?: number } } | undefined
  const error = body?.error
  const code = error?.code ?? 'unknown'
  const message = code === 'invalid_request' && error?.field !== undefined
    ? `“${fieldLabel(error.field)}”填写有误，请检查`
    : CODE_MESSAGES[code] ?? error?.message ?? `请求失败（HTTP ${String(response.status)}）`
  return new ApiError(response.status, code, message, error?.field, error?.retryAfterSeconds)
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '操作未完成，请重试'
}

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  body?: unknown
  csv?: string
  /** Raw spreadsheet bytes sent as an `.xlsx` upload. */
  xlsx?: ArrayBuffer
  signal?: AbortSignal
}

async function send(path: string, options: RequestOptions, token: string | undefined): Promise<Response> {
  const headers = new Headers()
  if (token !== undefined) headers.set('authorization', 'Bearer ' + token)
  let body: BodyInit | undefined
  if (options.xlsx !== undefined) {
    headers.set('content-type', XLSX_MIME)
    body = options.xlsx
  } else if (options.csv !== undefined) {
    headers.set('content-type', 'text/csv; charset=utf-8')
    body = options.csv
  } else if (options.body !== undefined) {
    headers.set('content-type', 'application/json; charset=utf-8')
    body = JSON.stringify(options.body)
  }
  try {
    const init: RequestInit = { method: options.method ?? 'GET', headers }
    if (body !== undefined) init.body = body
    if (options.signal !== undefined) init.signal = options.signal
    return await fetch('/admin/api' + path, init)
  } catch (error) {
    if (options.signal?.aborted === true) throw error
    throw new ApiError(0, 'network', '无法连接服务器，请检查网络')
  }
}

async function rejected(response: Response, token: string | undefined): Promise<ApiError> {
  const error = await toError(response)
  if (token !== undefined) {
    if (error.code === 'unauthorized' || error.code === 'token_expired') endSession('登录已过期，请重新登录。', token)
    else if (error.code === 'admin_required' || error.code === 'account_disabled') endSession(error.message + '。', token)
    else if (error.code === 'password_change_required') requirePasswordChange(token)
  }
  return error
}

/** Call a protected administration endpoint, ending the session when the server rejects it. */
export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const token = getSession()?.accessToken
  const response = await send(path, options, token)
  if (response.ok) return (response.status === 204 ? undefined : await response.json()) as T
  throw await rejected(response, token)
}

function attachmentName(disposition: string | null, fallback: string): string {
  const encoded = /filename\*=UTF-8''([^;]+)/iu.exec(disposition ?? '')?.[1]
  if (encoded === undefined) return fallback
  try {
    return decodeURIComponent(encoded)
  } catch {
    return fallback
  }
}

/**
 * Download a protected file, such as an `.xlsx` template or roster, with the session token.
 * @returns The saved file name.
 */
export async function download(path: string, fallbackName: string): Promise<string> {
  const token = getSession()?.accessToken
  const response = await send(path, {}, token)
  if (!response.ok) throw await rejected(response, token)
  const name = attachmentName(response.headers.get('content-disposition'), fallbackName)
  const url = URL.createObjectURL(await response.blob())
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => { URL.revokeObjectURL(url) }, 1000)
  return name
}

export async function login(username: string, password: string): Promise<AccessResponse> {
  const response = await send('/login', { method: 'POST', body: { username, password } }, undefined)
  if (!response.ok) throw await toError(response)
  return await response.json() as AccessResponse
}

export function changePassword(oldPassword: string, newPassword: string): Promise<AccessResponse> {
  return api('/change-password', { method: 'POST', body: { oldPassword, newPassword } })
}

/** Whether the server answers its health probe. */
export async function checkHealth(signal: AbortSignal): Promise<boolean> {
  try {
    return (await fetch('/healthz', { signal, cache: 'no-store' })).ok
  } catch {
    return false
  }
}
