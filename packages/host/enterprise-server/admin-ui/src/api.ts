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

export interface User {
  id: string
  username: string
  displayName: string
  company: string
  department: string
  role: Role
  status: 'active' | 'disabled'
  mustChangePassword: boolean
  failedAttempts: number
  lockedUntil: number | null
  createdAt: number
  updatedAt: number
}

export interface ImportResult {
  created: number
  failed: number
  errors: { line: number; username: string; code: string; field?: string }[]
}

export interface Capabilities {
  tools: boolean
  image: boolean
  reasoning: boolean
}

export type Visibility = 'all' | 'departments' | 'users'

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
  username: '工号', displayName: '名称', company: '公司', department: '部门', password: '密码', role: '角色', status: '状态',
  csv: 'CSV 内容', id: '模型 ID', upstreamBaseUrl: '上游网关地址', upstreamModel: '上游模型名', upstreamApiKey: '上游 API Key',
  contextLength: '上下文长度', maxOutputTokens: '最大输出长度', capabilities: '模型能力', visibility: '可见范围', grants: '授权对象',
  modelIds: '模型列表', name: '名称', lockThreshold: '锁定阈值', lockSeconds: '锁定时长', accessTtlSeconds: '访问令牌有效期',
  refreshTtlSeconds: '刷新令牌有效期', upstreamTimeoutMs: '上游空闲超时', mustChangePassword: '首次登录改密',
}

export function fieldLabel(field: string): string {
  return FIELD_LABELS[field] ?? field
}

const CODE_MESSAGES: Record<string, string> = {
  invalid_credentials: '用户名或密码错误',
  account_disabled: '账号已停用，请联系其他管理员',
  admin_required: '该账号没有管理员权限',
  username_taken: '该工号已存在',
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

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  body?: unknown
  csv?: string
  signal?: AbortSignal
}

async function send(path: string, options: RequestOptions, token: string | undefined): Promise<Response> {
  const headers = new Headers()
  if (token !== undefined) headers.set('authorization', 'Bearer ' + token)
  let body: string | undefined
  if (options.csv !== undefined) {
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

/** Call a protected administration endpoint, ending the session when the server rejects it. */
export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const token = getSession()?.accessToken
  const response = await send(path, options, token)
  if (response.ok) return (response.status === 204 ? undefined : await response.json()) as T
  const error = await toError(response)
  if (token !== undefined) {
    if (error.code === 'unauthorized' || error.code === 'token_expired') endSession('登录已过期，请重新登录。', token)
    else if (error.code === 'admin_required' || error.code === 'account_disabled') endSession(error.message + '。', token)
    else if (error.code === 'password_change_required') requirePasswordChange(token)
  }
  throw error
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
