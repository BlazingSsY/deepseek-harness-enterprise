import { endSession, getLastActivityAt, getSession, requirePasswordChange, updateSessionTokens } from './session.ts'

export interface AccessResponse {
  userId: string
  username: string
  displayName: string
  accessToken: string
  accessExpiresAt: number
  mustChangePassword: boolean
  passwordChangeReason?: 'initial' | 'expired'
  /** Absolute 8-hour session cap in Unix ms. */
  sessionExpiresAt?: number
}

/** Body of `POST /admin/api/auth/refresh`. */
export interface AdminRefreshResponse {
  accessToken: string
  expiresIn: number
  accessExpiresAt: number
  expiresAt: number
  sessionExpiresAt: number
}

export interface RuntimeSettings {
  lockThreshold: number
  lockSeconds: number
  accessTtlSeconds: number
  refreshTtlSeconds: number
  upstreamTimeoutMs: number
  passwordMaxAgeDays: number
  providerDisplayName: string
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
  description: string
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

/** Upstream credential fields shared by `PATCH /models/:id` and `POST /models/:id/probe`. */
export interface ModelUpstreamKeyInput {
  upstreamApiKey?: string
  /** Explicitly drop the stored key; required when the base URL moves to another origin without a new key. */
  clearUpstreamApiKey?: boolean
}

/** Body of `PATCH /admin/api/models/:id`. */
export interface ModelUpdateInput extends ModelUpstreamKeyInput {
  displayName?: string
  description?: string
  upstreamBaseUrl?: string
  upstreamModel?: string
  contextLength?: number
  maxOutputTokens?: number | null
  capabilities?: Capabilities
  status?: 'online' | 'offline'
  visibility?: Visibility
  grants?: string[]
}

/** Body of `POST /admin/api/models/probe` and `POST /admin/api/models/:id/probe`. */
export interface ModelProbeInput extends ModelUpstreamKeyInput {
  upstreamBaseUrl?: string
  upstreamModel?: string
}

function urlOrigin(value: string): string | undefined {
  try {
    return new URL(value.trim()).origin
  } catch {
    return undefined
  }
}

/**
 * Whether editing a model's base URL moves its stored API key to a different origin
 * (protocol, host, or port). Same-origin path tweaks and unparsable input return `false`.
 * @param model - Stored model, or `undefined` while creating one.
 * @param nextUpstreamBaseUrl - Base URL currently typed in the form.
 */
export function isCrossOriginUpstreamChange(
  model: Pick<Model, 'upstreamBaseUrl' | 'hasUpstreamApiKey'> | undefined, nextUpstreamBaseUrl: string | undefined,
): boolean {
  if (model === undefined || !model.hasUpstreamApiKey || nextUpstreamBaseUrl === undefined) return false
  const next = urlOrigin(nextUpstreamBaseUrl)
  const original = urlOrigin(model.upstreamBaseUrl)
  return next !== undefined && original !== undefined && next !== original
}

/**
 * Credential fields to send with a save or probe.
 * @param typedKey - Raw API key input.
 * @param clear - Whether the administrator ticked “清空原密钥”.
 * @param crossOrigin - Whether the URL change crosses origins.
 */
export function upstreamKeyPayload(typedKey: string | undefined, clear: boolean, crossOrigin: boolean): ModelUpstreamKeyInput {
  if (crossOrigin && clear) return { clearUpstreamApiKey: true }
  const key = typedKey?.trim() ?? ''
  return key === '' ? {} : { upstreamApiKey: key }
}

export interface ProbeOutcome {
  ok: boolean
  statusCode: number | null
  latencyMs: number
  detail: string
  supportsImage?: boolean
  modalityLabel?: string
  model?: Model
}

/** Default model description filled in after a probe recognizes image support. */
export const AUTO_MODEL_DESCRIPTION_MULTIMODAL = '多模态模型（支持文本、图片输入）'

/** Default model description filled in after a probe recognizes text-only support. */
export const AUTO_MODEL_DESCRIPTION_TEXT = '纯文本模型（仅支持文本输入）'

/**
 * Whether a stored description is empty or one of the automatic modality defaults.
 * @param description - Current administrator description text.
 * @returns Whether a probe may replace it with the newly detected default.
 */
export function isAutoModelDescription(description: string): boolean {
  const trimmed = description.trim()
  return trimmed === '' || trimmed === AUTO_MODEL_DESCRIPTION_MULTIMODAL || trimmed === AUTO_MODEL_DESCRIPTION_TEXT
}

/**
 * Choose the default description matching a probed image capability.
 * @param supportsImage - Whether the upstream accepted image input.
 * @returns The matching automatic default description.
 */
export function defaultModelDescription(supportsImage: boolean): string {
  return supportsImage ? AUTO_MODEL_DESCRIPTION_MULTIMODAL : AUTO_MODEL_DESCRIPTION_TEXT
}

export interface ClientKey {
  id: string
  name: string
  last4: string
  status: 'active' | 'disabled'
  createdAt: number
  lastUsedAt: number | null
}

export type NotificationStatus = 'draft' | 'published' | 'unpublished'

export interface NotificationRecord {
  id: string
  title: string
  versionTag: string
  content: string
  status: NotificationStatus
  publishedAt: number | null
  createdBy: string
  createdAt: number
  updatedAt: number
}

export interface NotificationInput {
  title: string
  versionTag: string
  content: string
}

const FIELD_LABELS: Record<string, string> = {
  username: '账号名', displayName: '用户名', employeeNo: '工号', company: '公司', companyId: '公司', department: '部门',
  departmentId: '部门', departmentName: '部门', password: '初始密码', role: '角色', status: '状态', file: '导入文件',
  csv: 'CSV 内容', id: '模型 ID', upstreamBaseUrl: '上游网关地址', upstreamModel: '上游模型名', upstreamApiKey: '上游 API Key',
  description: '模型描述', contextLength: '上下文长度', maxOutputTokens: '最大输出长度', capabilities: '模型能力', visibility: '可见范围', grants: '可用单位',
  modelIds: '模型列表', name: '名称', parentId: '上级单位', sortOrder: '排序', lockThreshold: '锁定阈值', lockSeconds: '锁定时长',
  accessTtlSeconds: '访问令牌有效期', refreshTtlSeconds: '刷新令牌有效期', upstreamTimeoutMs: '上游空闲超时',
  providerDisplayName: '客户端供应商显示名称',
  mustChangePassword: '首次登录改密', title: '通知标题', versionTag: '版本标签', content: '更新说明',
  publishNow: '立即发布', range: '时间范围', startDate: '开始日期', endDate: '结束日期',
  version: '版本号', revision: '修订号', releaseNotes: '发行说明', targetKey: '目标渠道', targetKeys: '目标渠道',
  filename: '安装包文件名', sizeBytes: '文件大小', expectedSha256: '期望 SHA-256', partIndex: '分片序号', reason: '回滚原因',
  oldPassword: '当前密码', newPassword: '新密码', clearUpstreamApiKey: '清空原密钥', n: '候选回复数',
  max_tokens: '最大输出长度', max_completion_tokens: '最大输出长度',
  kind: '资源类型', titleZh: '中文标题', titleEn: '英文标题', descriptionZh: '中文描述', descriptionEn: '英文描述',
  category: '分类', labels: '标签', keywords: '关键词', tags: '标签', architectures: '适用架构',
  runtimeCondition: '运行条件', prerequisites: '前置依赖说明', recommended: '精选推荐',
  allowMissingDependencies: '允许缺失依赖',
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
  release_exists: '该版本号已存在',
  release_not_editable: '已作废的版本不可编辑或发布',
  release_has_no_artifacts: '请至少上传一个客户端安装包后再发布',
  release_currently_active: '该版本当前正处于生效状态，请先切换到其他版本后再下线或删除',
  upload_part_conflict: '分片序号或大小与当前上传进度不匹配，请重新上传',
  checksum_mismatch: '安装包完整性校验失败（SHA-256 不匹配或文件类型不符）',
  payload_too_large: '上传文件或分片超过大小限制',
  too_many_requests: '请求过于频繁，请稍后重试',
  cross_origin_api_key_required: '上游网关地址已跨源变更，请重新输入新 API Key 或勾选清空原密钥',
  missing_dependencies: '缺少必需的运行依赖包，请先上传对应依赖后再提交',
  unsafe_archive: '归档包含不安全路径、链接、重复条目或禁止的生命周期脚本',
  invalid_archive: '归档格式无效或清单校验失败',
  plugin_version_conflict: '该版本的归档已存在且校验和不一致，不允许覆盖',
}

/** Dependency requirement reported when a plugin upload lacks required npm packages. */
export interface MissingDependencyDetail {
  name: string
  range: string
}

/** Failure reported by the administration API or by the network. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly field?: string,
    readonly retryAfterSeconds?: number,
    readonly missingDependencies?: readonly MissingDependencyDetail[],
    readonly lifecycleScripts?: readonly string[],
    readonly reason?: string,
  ) {
    super(message)
  }
}

interface RawErrorPayload {
  error?: {
    code?: string
    message?: string
    field?: string
    retryAfterSeconds?: number
    missingDependencies?: { name?: string; range?: string }[]
    lifecycleScripts?: string[]
  }
}

function parseMissingDependencies(
  items: readonly { name?: string; range?: string }[] | undefined,
): MissingDependencyDetail[] | undefined {
  if (!Array.isArray(items) || items.length === 0) return undefined
  const result: MissingDependencyDetail[] = []
  for (const item of items) {
    if (typeof item.name === 'string' && item.name !== '' && typeof item.range === 'string') {
      result.push({ name: item.name, range: item.range })
    }
  }
  return result.length > 0 ? result : undefined
}

function parseLifecycleScripts(items: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(items) || items.length === 0) return undefined
  const result = items.filter((item): item is string => typeof item === 'string' && item !== '')
  return result.length > 0 ? result : undefined
}

async function toError(response: Response): Promise<ApiError> {
  const body = await response.json().catch(() => undefined) as RawErrorPayload | undefined
  const error = body?.error
  const code = error?.code ?? 'unknown'
  const missingDependencies = parseMissingDependencies(error?.missingDependencies)
  const lifecycleScripts = parseLifecycleScripts(error?.lifecycleScripts)
  const serverMessage = typeof error?.message === 'string' && error.message.trim() !== '' ? error.message.trim() : undefined
  const reason = (code === 'unsafe_archive' || code === 'invalid_archive') && serverMessage !== undefined && serverMessage !== CODE_MESSAGES[code]
    ? serverMessage
    : undefined
  let message: string
  if (code === 'invalid_request' && error?.field !== undefined) {
    message = `“${fieldLabel(error.field)}”填写有误，请检查`
  } else if (reason !== undefined && CODE_MESSAGES[code] !== undefined) {
    message = `${CODE_MESSAGES[code]}：${reason}`
  } else {
    message = CODE_MESSAGES[code] ?? serverMessage ?? `请求失败（HTTP ${String(response.status)}）`
  }
  return new ApiError(
    response.status, code, message, error?.field, error?.retryAfterSeconds,
    missingDependencies, lifecycleScripts, reason,
  )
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
  /** Raw binary chunk streamed as `application/octet-stream`; never buffered into an `ArrayBuffer`. */
  binary?: Blob
  signal?: AbortSignal
}

async function send(path: string, options: RequestOptions, token: string | undefined): Promise<Response> {
  const headers = new Headers()
  if (token !== undefined) headers.set('authorization', 'Bearer ' + token)
  let body: BodyInit | undefined
  if (options.binary !== undefined) {
    headers.set('content-type', 'application/octet-stream')
    body = options.binary
  } else if (options.xlsx !== undefined) {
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

/** Refresh only once the access token has this much time left (or less). */
export const ADMIN_REFRESH_WINDOW_MS = 5 * 60_000
/** Activity older than this counts as idle; an idle console lets its token lapse. */
export const ADMIN_IDLE_LIMIT_MS = 5 * 60_000
/** Stop refreshing once the absolute session cap is this close. */
export const ADMIN_SESSION_CAP_MARGIN_MS = 5_000
/** Longest wait for the server to revoke the token on sign-out. */
export const ADMIN_LOGOUT_TIMEOUT_MS = 3_000

let inflightAdminRefresh: Promise<boolean> | undefined

async function performAdminRefresh(token: string): Promise<boolean> {
  let response: Response
  try {
    response = await send('/auth/refresh', { method: 'POST' }, token)
  } catch {
    // A transient network failure must not disturb the form being edited; the next tick retries.
    return false
  }
  if (response.ok) {
    let body: Partial<AdminRefreshResponse> | undefined
    try {
      body = await response.json() as Partial<AdminRefreshResponse> | undefined
    } catch {
      return false
    }
    if (body === undefined || typeof body.accessToken !== 'string' || body.accessToken === ''
      || typeof body.accessExpiresAt !== 'number') return false
    const patch: Parameters<typeof updateSessionTokens>[0] = { accessToken: body.accessToken, accessExpiresAt: body.accessExpiresAt }
    if (typeof body.sessionExpiresAt === 'number') patch.sessionExpiresAt = body.sessionExpiresAt
    updateSessionTokens(patch, token)
    return getSession()?.accessToken === body.accessToken
  }
  if (response.status === 401 || response.status === 403) {
    await rejected(response, token)
    // Any other 401 code still means the token is no longer accepted.
    if (response.status === 401) endSession('登录已过期，请重新登录。', token)
  }
  return false
}

/**
 * Renew the administrator access token while the console is in use. Concurrent callers share
 * one request. Refreshes only inside the last {@link ADMIN_REFRESH_WINDOW_MS} of the token, only
 * after recent activity unless `force` is set, and never past the absolute session cap.
 * @param options - `force` skips the idle check, e.g. during a long chunked upload.
 * @returns Whether a new token was stored.
 */
export function refreshAdminSession(options: { force?: boolean } = {}): Promise<boolean> {
  if (inflightAdminRefresh !== undefined) return inflightAdminRefresh
  const session = getSession()
  if (session === undefined || session.mustChangePassword) return Promise.resolve(false)
  const now = Date.now()
  const remainingMs = session.accessExpiresAt - now
  const absRemainingMs = session.sessionExpiresAt === undefined ? Infinity : session.sessionExpiresAt - now
  if (absRemainingMs <= ADMIN_SESSION_CAP_MARGIN_MS || remainingMs <= 0) return Promise.resolve(false)
  if (remainingMs > ADMIN_REFRESH_WINDOW_MS) return Promise.resolve(false)
  if (options.force !== true && now - getLastActivityAt() > ADMIN_IDLE_LIMIT_MS) return Promise.resolve(false)
  const pending = performAdminRefresh(session.accessToken).finally(() => {
    if (inflightAdminRefresh === pending) inflightAdminRefresh = undefined
  })
  inflightAdminRefresh = pending
  return pending
}

/** Revoke the access token on the server (best effort, bounded wait), then clear the local session. */
export async function logoutAdmin(): Promise<void> {
  const token = getSession()?.accessToken
  const controller = new AbortController()
  // A manual timer instead of `AbortSignal.timeout`, which Chromium 92 lacks.
  const timer = setTimeout(() => { controller.abort() }, ADMIN_LOGOUT_TIMEOUT_MS)
  try {
    if (token !== undefined) {
      await fetch('/admin/api/auth/logout', {
        method: 'POST', headers: { authorization: 'Bearer ' + token }, signal: controller.signal,
      })
    }
  } catch {
    // Sign-out must succeed locally even when the server is unreachable or slow.
  } finally {
    clearTimeout(timer)
    endSession()
  }
}

function notificationPath(id: string, action = ''): string {
  return '/notifications/' + encodeURIComponent(id) + action
}

/** List every stored notification for the administration console. */
export function listNotifications(signal?: AbortSignal): Promise<NotificationRecord[]> {
  return api<NotificationRecord[]>('/notifications', signal === undefined ? {} : { signal })
}

/** Create a notification either as a draft or immediately published. */
export function createNotification(
  input: NotificationInput, status: 'draft' | 'published',
): Promise<NotificationRecord> {
  return api<NotificationRecord>('/notifications', { method: 'POST', body: { ...input, status } })
}

/** Update a notification's title, version tag, and content. */
export function updateNotification(id: string, input: NotificationInput): Promise<NotificationRecord> {
  return api<NotificationRecord>(notificationPath(id), { method: 'PUT', body: input })
}

/** Publish a draft or republish a retracted notification. */
export function publishNotification(id: string): Promise<NotificationRecord> {
  return api<NotificationRecord>(notificationPath(id, '/publish'), { method: 'POST' })
}

/** Retract a published notification from client delivery. */
export function unpublishNotification(id: string): Promise<NotificationRecord> {
  return api<NotificationRecord>(notificationPath(id, '/unpublish'), { method: 'POST' })
}

/** Permanently delete one notification. */
export function deleteNotification(id: string): Promise<void> {
  return api<void>(notificationPath(id), { method: 'DELETE' })
}

/** The six controlled client distribution channels, in display order. */
export const RELEASE_TARGET_KEYS = [
  'win-x64-nsis', 'win-x64-portable-zip',
  'kylin-x64-deb', 'kylin-x64-appimage',
  'kylin-arm64-deb', 'kylin-arm64-appimage',
] as const

export type ReleaseTargetKey = typeof RELEASE_TARGET_KEYS[number]

export type ReleaseStatus = 'draft' | 'published' | 'deprecated'

export interface ReleaseArtifactDto {
  id: string
  /** Same value as `id`; the server sends both. */
  artifactId: string
  releaseId: string
  targetKey: ReleaseTargetKey
  platform: 'windows' | 'linux'
  arch: 'x64' | 'arm64'
  packageType: 'nsis' | 'portable-zip' | 'deb' | 'appimage'
  filename: string
  sizeBytes: number
  sha256: string
  uploadedBy: string
  uploadedAt: number
}

export interface ReleaseDto {
  id: string
  appVersion: string
  revision: number
  displayVersion: string
  releaseNotes: string
  status: ReleaseStatus
  createdBy: string
  createdAt: number
  updatedAt: number
  publishedAt: number | null
  activeTargets: ReleaseTargetKey[]
  artifacts: ReleaseArtifactDto[]
}

export interface ReleasePointerDto {
  targetKey: ReleaseTargetKey
  releaseId: string
  artifactId: string
  displayVersion: string
  filename: string
  sha256: string
  sizeBytes: number
  isRollback: boolean
  updatedAt: number
  updatedBy: string
}

export interface ReleaseList {
  pointers: ReleasePointerDto[]
  releases: ReleaseDto[]
}

export interface ReleasePointerChange {
  release: ReleaseDto
  pointers: ReleasePointerDto[]
}

export interface ReleaseUploadSession {
  uploadId: string
  chunkBytes: number
  expiresAt: number
}

export interface ReleaseUploadPart {
  uploadId: string
  partIndex: number
  receivedBytes: number
  nextPartIndex: number
}

export interface ReleaseUploadResult {
  artifact: ReleaseArtifactDto
  release: ReleaseDto
}

function releasePath(id: string, action = ''): string {
  return '/releases/' + encodeURIComponent(id) + action
}

function uploadPath(uploadId: string, action = ''): string {
  return '/releases/uploads/' + encodeURIComponent(uploadId) + action
}

/** Load the six channel pointers and every client release with its artifacts. */
export function listReleases(signal?: AbortSignal): Promise<ReleaseList> {
  return api<ReleaseList>('/releases', signal === undefined ? {} : { signal })
}

/** Create a draft release such as `0.2.1` or `0.2.1-kylin.1`. */
export function createRelease(input: { version: string; revision?: number; releaseNotes?: string }): Promise<ReleaseDto> {
  return api<ReleaseDto>('/releases', { method: 'POST', body: input })
}

/** Replace the release notes of a draft or published release. */
export function updateRelease(releaseId: string, input: { releaseNotes: string }): Promise<ReleaseDto> {
  return api<ReleaseDto>(releasePath(releaseId), { method: 'PATCH', body: input })
}

/** Open a chunked upload session for one channel's installer. */
export function initReleaseUpload(releaseId: string, input: {
  targetKey: ReleaseTargetKey
  filename: string
  sizeBytes: number
  expectedSha256?: string
}): Promise<ReleaseUploadSession> {
  return api<ReleaseUploadSession>(releasePath(releaseId, '/uploads'), { method: 'POST', body: input })
}

/** Stream one raw chunk; the chunk is a `Blob` slice so the browser never buffers the whole installer. */
export function uploadReleasePart(
  uploadId: string, partIndex: number, chunk: Blob, signal?: AbortSignal,
): Promise<ReleaseUploadPart> {
  const options: RequestOptions = { method: 'PUT', binary: chunk }
  if (signal !== undefined) options.signal = signal
  return api<ReleaseUploadPart>(uploadPath(uploadId, '/parts/' + String(partIndex)), options)
}

/** Ask the server to verify the received bytes and store the artifact. */
export function completeReleaseUpload(uploadId: string, input: { expectedSha256?: string } = {}): Promise<ReleaseUploadResult> {
  return api<ReleaseUploadResult>(uploadPath(uploadId, '/complete'), { method: 'POST', body: input })
}

/** Discard an unfinished upload session and its temporary file. */
export function cancelReleaseUpload(uploadId: string): Promise<{ cancelled: boolean }> {
  return api<{ cancelled: boolean }>(uploadPath(uploadId), { method: 'DELETE' })
}

/** Delete one artifact that no channel currently points at. */
export function deleteReleaseArtifact(releaseId: string, artifactId: string): Promise<{ deleted: boolean; release: ReleaseDto }> {
  return api(releasePath(releaseId, '/artifacts/' + encodeURIComponent(artifactId)), { method: 'DELETE' })
}

/** Point the given channels, or every uploaded channel when omitted, at this release. */
export function publishRelease(releaseId: string, input: { targetKeys?: ReleaseTargetKey[] } = {}): Promise<ReleasePointerChange> {
  return api<ReleasePointerChange>(releasePath(releaseId, '/publish'), { method: 'POST', body: input })
}

/** Switch channels back to this historical release, marking the pointers as a rollback. */
export function rollbackRelease(
  releaseId: string, input: { targetKeys?: ReleaseTargetKey[]; reason?: string } = {},
): Promise<ReleasePointerChange> {
  return api<ReleasePointerChange>(releasePath(releaseId, '/rollback'), { method: 'POST', body: input })
}

/** Retire a release; `detachActivePointers` also clears channels still pointing at it. */
export function deprecateRelease(
  releaseId: string, input: { detachActivePointers?: boolean } = {},
): Promise<ReleasePointerChange> {
  return api<ReleasePointerChange>(releasePath(releaseId, '/deprecate'), { method: 'POST', body: input })
}

/** Permanently delete a draft or deprecated release and its stored files. */
export function deleteRelease(releaseId: string): Promise<{ deleted: boolean }> {
  return api<{ deleted: boolean }>(releasePath(releaseId), { method: 'DELETE' })
}

/** Size of each uploaded installer slice: 8 MiB. */
export const RELEASE_CHUNK_BYTES = 8 * 1024 * 1024

export interface ReleaseUploadProgress {
  receivedBytes: number
  totalBytes: number
}

/** Endpoint calls used by {@link uploadReleaseArtifact}; injectable for tests. */
export interface ReleaseUploadClient {
  init: typeof initReleaseUpload
  part: typeof uploadReleasePart
  complete: typeof completeReleaseUpload
  cancel: typeof cancelReleaseUpload
}

const DEFAULT_UPLOAD_CLIENT: ReleaseUploadClient = {
  init: initReleaseUpload, part: uploadReleasePart, complete: completeReleaseUpload, cancel: cancelReleaseUpload,
}

/** The parts of a browser `File` the chunked upload needs; a native `File` satisfies it directly. */
export interface SliceableFile {
  readonly name: string
  readonly size: number
  slice(start?: number, end?: number): Blob
}

export interface UploadReleaseArtifactOptions {
  releaseId: string
  targetKey: ReleaseTargetKey
  file: SliceableFile
  expectedSha256?: string
  signal?: AbortSignal
  onProgress?: (progress: ReleaseUploadProgress) => void
}

/** Error raised when the administrator cancels an upload in progress. */
export function uploadCancelledError(): ApiError {
  return new ApiError(0, 'upload_cancelled', '上传已取消')
}

// A function call keeps TypeScript from narrowing `aborted` across awaits, where it can change.
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/**
 * Upload an installer as sequential 8 MiB `File.slice` chunks: init, PUT every part, then complete.
 * Any failure or cancellation after init deletes the server-side session before rethrowing.
 */
export async function uploadReleaseArtifact(
  options: UploadReleaseArtifactOptions, client: ReleaseUploadClient = DEFAULT_UPLOAD_CLIENT,
): Promise<ReleaseUploadResult> {
  const { file, signal } = options
  const totalBytes = file.size
  if (totalBytes <= 0) throw new ApiError(0, 'invalid_request', '安装包文件为空，请重新选择', 'sizeBytes')
  if (isAborted(signal)) throw uploadCancelledError()
  const init: Parameters<typeof initReleaseUpload>[1] = { targetKey: options.targetKey, filename: file.name, sizeBytes: totalBytes }
  if (options.expectedSha256 !== undefined) init.expectedSha256 = options.expectedSha256
  const session = await client.init(options.releaseId, init)
  const chunkBytes = session.chunkBytes > 0 && session.chunkBytes < RELEASE_CHUNK_BYTES ? session.chunkBytes : RELEASE_CHUNK_BYTES
  try {
    options.onProgress?.({ receivedBytes: 0, totalBytes })
    let offset = 0
    let partIndex = 0
    while (offset < totalBytes) {
      if (isAborted(signal)) throw uploadCancelledError()
      const end = Math.min(offset + chunkBytes, totalBytes)
      // Keep the token alive through long uploads; each part then reads the latest token from the session.
      await refreshAdminSession({ force: true })
      if (isAborted(signal)) throw uploadCancelledError()
      const result = await client.part(session.uploadId, partIndex, file.slice(offset, end), signal)
      offset = end
      partIndex += 1
      options.onProgress?.({ receivedBytes: Math.min(Math.max(result.receivedBytes, offset), totalBytes), totalBytes })
    }
    if (isAborted(signal)) throw uploadCancelledError()
    return await client.complete(session.uploadId, options.expectedSha256 === undefined ? {} : { expectedSha256: options.expectedSha256 })
  } catch (error) {
    try {
      await client.cancel(session.uploadId)
    } catch {
      // The server also sweeps expired sessions, so a failed cleanup is not fatal.
    }
    if (isAborted(signal)) throw uploadCancelledError()
    throw error
  }
}

export type TokenUsageRange = 'today' | '7d' | '30d' | 'all' | 'custom'

/** Filters sent to the token usage report and CSV export endpoints. */
export interface TokenUsageFilter {
  range: TokenUsageRange
  startDate?: string
  endDate?: string
  modelId?: string
  companyId?: string
}

export interface TokenUsageSummary {
  totalTokens: number
  promptTokens: number
  completionTokens: number
  requestCount: number
  exactRequestCount: number
  estimatedRequestCount: number
  activeCompanyCount: number
  activeDepartmentCount: number
  activeUserCount: number
}

export interface TokenUsageDepartment {
  departmentId: string
  departmentName: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  requestCount: number
  sharePercentWithinCompany: number
  activeUserCount: number
}

export interface TokenUsageCompany {
  companyId: string
  companyName: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  requestCount: number
  sharePercent: number
  activeUserCount: number
  departments: TokenUsageDepartment[]
}

export interface TokenUsageModel {
  modelId: string
  displayName: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  requestCount: number
  exactRequestCount: number
  estimatedRequestCount: number
  sharePercent: number
}

export interface TokenUsageDailyPoint {
  dayKey: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  requestCount: number
}

export interface TokenUsageAvailableModel {
  modelId: string
  displayName: string
}

export interface TokenUsageReport {
  summary: TokenUsageSummary
  companies: TokenUsageCompany[]
  models: TokenUsageModel[]
  dailyTrend: TokenUsageDailyPoint[]
  availableModels: TokenUsageAvailableModel[]
}

function tokenUsageQuery(filter: TokenUsageFilter): string {
  const params = new URLSearchParams()
  params.set('range', filter.range)
  if (filter.startDate !== undefined && filter.startDate !== '') params.set('startDate', filter.startDate)
  if (filter.endDate !== undefined && filter.endDate !== '') params.set('endDate', filter.endDate)
  if (filter.modelId !== undefined && filter.modelId !== '') params.set('modelId', filter.modelId)
  if (filter.companyId !== undefined && filter.companyId !== '') params.set('companyId', filter.companyId)
  return '?' + params.toString()
}

/** Load the token usage dashboard report for the selected range and filters. */
export function getTokenUsage(filter: TokenUsageFilter, signal?: AbortSignal): Promise<TokenUsageReport> {
  return api<TokenUsageReport>('/token-usage' + tokenUsageQuery(filter), signal === undefined ? {} : { signal })
}

/** Download the filtered token usage report as a UTF-8 BOM CSV file. */
export function downloadTokenUsageCsv(filter: TokenUsageFilter): Promise<string> {
  return download('/token-usage/export.csv' + tokenUsageQuery(filter), 'token-usage.csv')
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

export type PluginMarketStatus = 'published' | 'unpublished'
export type PluginMarketSourceOrigin = 'seed' | 'upload'
export type PluginMarketUploadKind = 'plugin' | 'dependency' | 'skill'

/** Raw overview payload accepted from `/admin/api/plugin-market/overview` (supports canonical & alias keys). */
export interface PluginMarketOverviewRaw {
  totalPlugins?: number
  publishedPlugins?: number
  totalPluginVersions?: number
  publishedPluginVersions?: number
  totalSkills?: number
  publishedSkills?: number
  totalDependencies?: number
  totalNpmTarballs?: number
  lastUpdatedAt?: number | null
  pluginsTotal?: number
  pluginsPublished?: number
  versionsTotal?: number
  versionsPublished?: number
  skillsTotal?: number
  skillsPublished?: number
  dependenciesTotal?: number
  npmTarballsTotal?: number
  updatedAt?: number | null
}

/** Normalized overview metrics displayed in the plugin market summary strip. */
export interface PluginMarketOverviewDto {
  pluginsTotal: number
  pluginsPublished: number
  versionsTotal: number
  versionsPublished: number
  skillsTotal: number
  skillsPublished: number
  dependenciesTotal: number
  npmTarballsTotal: number
  updatedAt: number | null
}

function pickNumber(primary: number | undefined, fallback: number | undefined): number {
  if (typeof primary === 'number' && Number.isFinite(primary)) return primary
  if (typeof fallback === 'number' && Number.isFinite(fallback)) return fallback
  return 0
}

/** Normalize overview statistics from either server-canonical or alias keys. */
export function normalizePluginMarketOverview(raw: PluginMarketOverviewRaw): PluginMarketOverviewDto {
  const updatedAt = raw.lastUpdatedAt !== undefined
    ? raw.lastUpdatedAt
    : (raw.updatedAt !== undefined ? raw.updatedAt : null)
  return {
    pluginsTotal: pickNumber(raw.totalPlugins, raw.pluginsTotal),
    pluginsPublished: pickNumber(raw.publishedPlugins, raw.pluginsPublished),
    versionsTotal: pickNumber(raw.totalPluginVersions, raw.versionsTotal),
    versionsPublished: pickNumber(raw.publishedPluginVersions, raw.versionsPublished),
    skillsTotal: pickNumber(raw.totalSkills, raw.skillsTotal),
    skillsPublished: pickNumber(raw.publishedSkills, raw.skillsPublished),
    dependenciesTotal: pickNumber(raw.totalDependencies, raw.dependenciesTotal),
    npmTarballsTotal: pickNumber(raw.totalNpmTarballs, raw.npmTarballsTotal),
    updatedAt,
  }
}

export interface KernelCompatibilityInfo {
  compatible: boolean
  enginesDsh: string | null
  supportedKernels: string[]
  message: string
}

export interface AdminPluginVersionDto {
  version: string
  tarballFilename: string
  sizeBytes: number
  sha256: string
  shasum: string
  integrity: string
  enginesDsh: string | null
  enginesNode: string | null
  dependencies: Record<string, string>
  peerDependencies: Record<string, string>
  publishTimestamp: number
  status: PluginMarketStatus
  adminOverrideStatus: boolean
  hasDetail: boolean
  sourceOrigin: PluginMarketSourceOrigin
  createdAt: number
  updatedAt: number
}

export interface AdminPluginDto {
  packageName: string
  titleZh: string | null
  titleEn: string | null
  descriptionZh: string | null
  descriptionEn: string | null
  category: string
  labels: string[]
  keywords: string[]
  author: string | null
  homepage: string | null
  repositoryUrl: string | null
  icon: string | null
  status: PluginMarketStatus
  recommended: boolean
  adminOverrideStatus: boolean
  adminOverrideMeta: boolean
  adminOverrideRecommended: boolean
  sourceOrigin: PluginMarketSourceOrigin
  latestVersion: string | null
  createdAt: number
  updatedAt: number
  versions: AdminPluginVersionDto[]
}

export interface AdminSkillDto {
  skillName: string
  version: string
  titleZh: string | null
  titleEn: string | null
  descriptionZh: string | null
  descriptionEn: string | null
  category: string
  tags: string[]
  architectures: string[]
  runtimeCondition: string | null
  prerequisites: string | null
  sha256: string
  sizeBytes: number
  status: PluginMarketStatus
  recommended: boolean
  adminOverrideStatus: boolean
  adminOverrideMeta: boolean
  adminOverrideRecommended: boolean
  sourceOrigin: PluginMarketSourceOrigin
  createdAt: number
  updatedAt: number
}

export interface AdminDependencyDto {
  packageName: string
  version: string
  tarballFilename: string
  sizeBytes: number
  sha256: string
  shasum: string
  integrity: string
  publishTimestamp: number
  sourceOrigin: PluginMarketSourceOrigin
  referencedBy: string[]
}

export interface PluginMarketListFilter {
  q?: string
  category?: string
  status?: PluginMarketStatus
  recommended?: boolean
}

export interface AdminPluginUpdateInput {
  titleZh?: string | null
  titleEn?: string | null
  descriptionZh?: string | null
  descriptionEn?: string | null
  category?: string
  labels?: string[]
  keywords?: string[]
  status?: PluginMarketStatus
  recommended?: boolean
}

export interface AdminPluginVersionUpdateInput {
  status: PluginMarketStatus
}

export interface AdminSkillUpdateInput {
  titleZh?: string | null
  titleEn?: string | null
  descriptionZh?: string | null
  descriptionEn?: string | null
  category?: string
  tags?: string[]
  architectures?: string[]
  runtimeCondition?: string | null
  prerequisites?: string | null
  status?: PluginMarketStatus
  recommended?: boolean
}

export interface PluginMarketUploadInitInput {
  kind: PluginMarketUploadKind
  filename: string
  sizeBytes: number
  expectedSha256?: string
}

export interface PluginMarketUploadSession {
  uploadId: string
  chunkBytes: number
  expiresAt: number
}

export interface PluginMarketUploadChunkResult {
  uploadId: string
  partIndex: number
  receivedBytes: number
  nextPartIndex: number
}

export interface UploadPreviewDefaults {
  titleZh: string | null
  titleEn: string | null
  descriptionZh: string | null
  descriptionEn: string | null
  category: string
  labels: string[]
  tags: string[]
  architectures: string[]
  runtimeCondition: string | null
  prerequisites: string | null
}

export interface UploadPreviewDto {
  mode: 'preview'
  uploadId: string
  kind: PluginMarketUploadKind
  name: string
  version: string
  sha256: string
  shasum: string
  integrity: string
  sizeBytes: number
  defaults: UploadPreviewDefaults
  missingDependencies: MissingDependencyDetail[]
  compatibility: KernelCompatibilityInfo
  readonly isUpdate?: boolean
  readonly existingRecommended?: boolean
}

export interface UploadCommitInput {
  titleZh?: string
  titleEn?: string
  descriptionZh?: string
  descriptionEn?: string
  category?: string
  labels?: string[]
  tags?: string[]
  architectures?: string[]
  runtimeCondition?: string
  prerequisites?: string
  recommended?: boolean
  publishNow?: boolean
  allowMissingDependencies?: boolean
}

export interface UploadCommitDto {
  mode: 'commit'
  uploadId: string
  kind: PluginMarketUploadKind
  name: string
  version: string
  sha256: string
  sizeBytes: number
  status: PluginMarketStatus
  compatibility: KernelCompatibilityInfo
  missingDependencies: MissingDependencyDetail[]
}

/** Size of each uploaded plugin/skill/dependency slice: 8 MiB. */
export const PLUGIN_MARKET_CHUNK_BYTES = 8 * 1024 * 1024

export interface PluginMarketUploadProgress {
  receivedBytes: number
  totalBytes: number
}

/** Endpoint calls used by {@link uploadPluginMarketArchive}; injectable for tests. */
export interface PluginMarketUploadClient {
  init: typeof initPluginMarketUpload
  chunk: typeof uploadPluginMarketChunk
  complete: typeof completePluginMarketUpload
  cancel: typeof cancelPluginMarketUpload
}

function pluginMarketQuery(filter: PluginMarketListFilter | undefined): string {
  if (filter === undefined) return ''
  const params = new URLSearchParams()
  if (filter.q !== undefined && filter.q.trim() !== '') params.set('q', filter.q.trim())
  if (filter.category !== undefined && filter.category.trim() !== '') params.set('category', filter.category.trim())
  if (filter.status !== undefined) params.set('status', filter.status)
  if (filter.recommended !== undefined) params.set('recommended', filter.recommended ? 'true' : 'false')
  const query = params.toString()
  return query === '' ? '' : '?' + query
}

function pluginMarketUploadPath(uploadId: string, action = ''): string {
  return '/plugin-market/uploads/' + encodeURIComponent(uploadId) + action
}

/** Load summary counters for the enterprise plugin market warehouse. */
export async function getPluginMarketOverview(signal?: AbortSignal): Promise<PluginMarketOverviewDto> {
  const raw = await api<PluginMarketOverviewRaw>('/plugin-market/overview', signal === undefined ? {} : { signal })
  return normalizePluginMarketOverview(raw)
}

/** List Harness plugins and their versions with optional filters. */
export async function listAdminPlugins(
  filter?: PluginMarketListFilter, signal?: AbortSignal,
): Promise<AdminPluginDto[]> {
  const result = await api<{ items: AdminPluginDto[] }>(
    '/plugin-market/plugins' + pluginMarketQuery(filter), signal === undefined ? {} : { signal },
  )
  return result.items
}

/** Update metadata, publication status, or recommendation flag of one plugin package. */
export function updateAdminPlugin(packageName: string, input: AdminPluginUpdateInput): Promise<AdminPluginDto> {
  return api<AdminPluginDto>('/plugin-market/plugins/' + encodeURIComponent(packageName), { method: 'PATCH', body: input })
}

/** Toggle publication status of one specific plugin version. */
export function updateAdminPluginVersion(
  packageName: string, version: string, input: AdminPluginVersionUpdateInput,
): Promise<AdminPluginVersionDto> {
  return api<AdminPluginVersionDto>(
    '/plugin-market/plugins/' + encodeURIComponent(packageName) + '/versions/' + encodeURIComponent(version),
    { method: 'PATCH', body: input },
  )
}

/** List standalone skills with optional filters. */
export async function listAdminSkills(
  filter?: PluginMarketListFilter, signal?: AbortSignal,
): Promise<AdminSkillDto[]> {
  const result = await api<{ items: AdminSkillDto[] }>(
    '/plugin-market/skills' + pluginMarketQuery(filter), signal === undefined ? {} : { signal },
  )
  return result.items
}

/** Update metadata, publication status, or recommendation flag of one standalone skill. */
export function updateAdminSkill(skillName: string, input: AdminSkillUpdateInput): Promise<AdminSkillDto> {
  return api<AdminSkillDto>('/plugin-market/skills/' + encodeURIComponent(skillName), { method: 'PATCH', body: input })
}

/** List npm runtime dependency tarballs and their reverse plugin references. */
export async function listAdminDependencies(query?: string, signal?: AbortSignal): Promise<AdminDependencyDto[]> {
  const q = query?.trim() ?? ''
  const suffix = q === '' ? '' : '?q=' + encodeURIComponent(q)
  const result = await api<{ items: AdminDependencyDto[] }>(
    '/plugin-market/dependencies' + suffix, signal === undefined ? {} : { signal },
  )
  return result.items
}

/** Open a chunked upload session for one plugin, dependency, or skill archive. */
export function initPluginMarketUpload(input: PluginMarketUploadInitInput): Promise<PluginMarketUploadSession> {
  return api<PluginMarketUploadSession>('/plugin-market/uploads/init', { method: 'POST', body: input })
}

/** Stream one raw binary slice to `/plugin-market/uploads/:uploadId/chunks/:index`. */
export function uploadPluginMarketChunk(
  uploadId: string, index: number, chunk: Blob, signal?: AbortSignal,
): Promise<PluginMarketUploadChunkResult> {
  const options: RequestOptions = { method: 'PUT', binary: chunk }
  if (signal !== undefined) options.signal = signal
  return api<PluginMarketUploadChunkResult>(pluginMarketUploadPath(uploadId, '/chunks/' + String(index)), options)
}

/** Complete an uploaded archive in preview mode to inspect metadata, compatibility, and dependencies. */
export function completePluginMarketUpload(
  uploadId: string, input: { mode: 'preview'; expectedSha256?: string } = { mode: 'preview' },
): Promise<UploadPreviewDto> {
  return api<UploadPreviewDto>(pluginMarketUploadPath(uploadId, '/complete'), { method: 'POST', body: input })
}

/** Commit an inspected upload session with administrator-confirmed metadata fields. */
export function commitPluginMarketUpload(
  uploadId: string, input: UploadCommitInput = {},
): Promise<UploadCommitDto> {
  return api<UploadCommitDto>(pluginMarketUploadPath(uploadId, '/commit'), { method: 'POST', body: input })
}

/** Cancel an unfinished upload session and remove its temporary file on the server. */
export function cancelPluginMarketUpload(uploadId: string): Promise<{ cancelled: boolean }> {
  return api<{ cancelled: boolean }>(pluginMarketUploadPath(uploadId), { method: 'DELETE' })
}

const DEFAULT_PLUGIN_MARKET_UPLOAD_CLIENT: PluginMarketUploadClient = {
  init: initPluginMarketUpload,
  chunk: uploadPluginMarketChunk,
  complete: completePluginMarketUpload,
  cancel: cancelPluginMarketUpload,
}

export interface UploadPluginMarketArchiveOptions {
  kind: PluginMarketUploadKind
  file: SliceableFile
  expectedSha256?: string
  signal?: AbortSignal
  onProgress?: (progress: PluginMarketUploadProgress) => void
}

/**
 * Stream a plugin, dependency, or skill archive in sequential <= 8 MiB `File.slice` chunks:
 * init -> PUT every chunk (refreshing admin session before each chunk) -> complete(mode: 'preview').
 * Any failure or cancellation after init automatically invokes DELETE to clean up server temp files.
 */
export async function uploadPluginMarketArchive(
  options: UploadPluginMarketArchiveOptions,
  client: PluginMarketUploadClient = DEFAULT_PLUGIN_MARKET_UPLOAD_CLIENT,
): Promise<UploadPreviewDto> {
  const { file, signal } = options
  const totalBytes = file.size
  if (totalBytes <= 0) throw new ApiError(0, 'invalid_request', '上传文件为空，请重新选择', 'sizeBytes')
  if (isAborted(signal)) throw uploadCancelledError()
  const initInput: PluginMarketUploadInitInput = {
    kind: options.kind,
    filename: file.name,
    sizeBytes: totalBytes,
  }
  if (options.expectedSha256 !== undefined) initInput.expectedSha256 = options.expectedSha256
  const session = await client.init(initInput)
  const chunkBytes = session.chunkBytes > 0 && session.chunkBytes < PLUGIN_MARKET_CHUNK_BYTES
    ? session.chunkBytes
    : PLUGIN_MARKET_CHUNK_BYTES
  try {
    options.onProgress?.({ receivedBytes: 0, totalBytes })
    let offset = 0
    let chunkIndex = 0
    while (offset < totalBytes) {
      if (isAborted(signal)) throw uploadCancelledError()
      const end = Math.min(offset + chunkBytes, totalBytes)
      // Force token keepalive before every chunk so large uploads (e.g. 154 MiB+) never expire mid-flight.
      await refreshAdminSession({ force: true })
      if (isAborted(signal)) throw uploadCancelledError()
      const result = await client.chunk(session.uploadId, chunkIndex, file.slice(offset, end), signal)
      offset = end
      chunkIndex += 1
      options.onProgress?.({ receivedBytes: Math.min(Math.max(result.receivedBytes, offset), totalBytes), totalBytes })
    }
    if (isAborted(signal)) throw uploadCancelledError()
    const completeBody: { mode: 'preview'; expectedSha256?: string } = { mode: 'preview' }
    if (options.expectedSha256 !== undefined) completeBody.expectedSha256 = options.expectedSha256
    return await client.complete(session.uploadId, completeBody)
  } catch (error) {
    try {
      await client.cancel(session.uploadId)
    } catch {
      // Server also sweeps expired temporary uploads, so cleanup errors must not hide the original failure.
    }
    if (isAborted(signal)) throw uploadCancelledError()
    throw error
  }
}
