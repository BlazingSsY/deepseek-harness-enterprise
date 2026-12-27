/** Canonical enterprise HTTP error codes, status codes, and public messages. */

const ERRORS = {
  invalid_credentials: { status: 401, message: '账号名或密码错误' },
  account_locked: { status: 423, message: '账号已锁定' },
  account_disabled: { status: 403, message: '账号已停用' },
  unauthorized: { status: 401, message: '缺少有效的访问令牌' },
  token_expired: { status: 401, message: '访问令牌已过期' },
  refresh_token_invalid: { status: 401, message: '刷新令牌无效' },
  password_change_required: { status: 403, message: '请先修改密码' },
  password_unchanged: { status: 400, message: '新密码不能与旧密码相同' },
  client_key_invalid: { status: 401, message: '客户端配置无效，请联系管理员' },
  model_exists: { status: 409, message: '模型 ID 已存在' },
  model_not_allowed: { status: 403, message: '无法使用此模型' },
  company_exists: { status: 409, message: '单位名称已存在' },
  company_required: { status: 400, message: '请选择单位' },
  company_mismatch: { status: 403, message: '所选单位与账号所属单位不匹配' },
  company_cycle: { status: 409, message: '不能将该单位移动到自身或其下属单位之下' },
  company_in_use: { status: 409, message: '该单位仍关联下属单位或用户，无法删除' },
  department_exists: { status: 409, message: '该单位下已存在同名部门' },
  department_in_use: { status: 409, message: '该部门仍关联用户，无法删除' },
  employee_no_taken: { status: 409, message: '工号已存在' },
  upstream_error: { status: 502, message: '上游模型服务异常' },
  invalid_request: { status: 400, message: '请求参数无效' },
  method_not_allowed: { status: 405, message: '不支持此请求方法' },
  service_unavailable: { status: 503, message: '服务暂时不可用' },
  admin_required: { status: 403, message: '需要管理员权限' },
  not_found: { status: 404, message: '未找到请求的资源' },
  last_admin: { status: 409, message: '至少保留一个活跃管理员' },
  username_taken: { status: 409, message: '账号名已存在' },
  last_client_key: { status: 409, message: '请先新增一把客户端密钥，再停用最后一把有效密钥' },
  conflict: { status: 409, message: '数据已变更，请重新读取后重试' },
  release_exists: { status: 409, message: '该版本号已存在' },
  release_not_editable: { status: 409, message: '已作废的版本不可编辑或发布' },
  release_has_no_artifacts: { status: 409, message: '请至少上传一个客户端安装包后再发布' },
  release_currently_active: { status: 409, message: '该版本当前正处于生效状态，请先切换到其他版本后再下线或删除' },
  upload_part_conflict: { status: 409, message: '分片序号或大小与当前上传进度不匹配' },
  checksum_mismatch: { status: 400, message: '安装包完整性校验失败（SHA-256 不匹配）' },
  payload_too_large: { status: 413, message: '上传文件或分片超过大小限制' },
  too_many_requests: { status: 429, message: '请求过于频繁，请稍后重试' },
  cross_origin_api_key_required: { status: 400, message: '上游网关地址已跨源变更，请重新输入新 API Key 或勾选清空原密钥' },
  missing_dependencies: { status: 422, message: '缺少必需的依赖包，请先上传对应依赖后再提交' },
  unsafe_archive: { status: 400, message: '归档包含不安全路径、链接、重复条目或禁止的生命周期脚本' },
  invalid_archive: { status: 400, message: '归档格式无效或清单校验失败' },
  plugin_version_conflict: { status: 409, message: '该版本的归档已存在且校验和不一致，不允许覆盖' },
  internal_error: { status: 500, message: '服务内部错误，请稍后重试' },
} as const

/** Dependency requirement reported when a plugin upload lacks required npm packages. */
export interface MissingDependencyDetail {
  /** Missing npm package name. */
  readonly name: string
  /** Required SemVer range declared by the plugin. */
  readonly range: string
}

/** Stable error code carried on the enterprise HTTP wire. */
export type EnterpriseErrorCode = keyof typeof ERRORS

/** Optional context from the handler that selected the error code. */
export interface EnterpriseErrorDetails {
  /** Server-defined request field name for invalid_request. */
  readonly field?: string
  /** Whole seconds of lock or rate-limit time remaining for account_locked and too_many_requests. */
  readonly retryAfterSeconds?: number
  /** Missing external dependencies reported for `missing_dependencies`. */
  readonly missingDependencies?: readonly MissingDependencyDetail[]
  /** Blocked lifecycle script names reported for `unsafe_archive`. */
  readonly lifecycleScripts?: readonly string[]
  /** Safe human-readable reason appended for archive validation errors. */
  readonly reason?: string
  /** Internal cause retained by the caller and excluded from the response. */
  readonly cause?: unknown
}

/** JSON envelope shared by the enterprise HTTP endpoints. */
export interface EnterpriseErrorBody {
  error: {
    code: EnterpriseErrorCode
    message: string
    field?: string
    retryAfterSeconds?: number
    missingDependencies?: MissingDependencyDetail[]
    lifecycleScripts?: string[]
  }
}

/**
 * Return the status and JSON envelope for a public enterprise error.
 * @param code - The canonical public error code.
 * @param details - Optional field or lock metadata. Omitted metadata produces only the code and message.
 * @returns The response with the registered status and safe JSON body.
 */
export function serializeEnterpriseError(code: EnterpriseErrorCode, details: EnterpriseErrorDetails = {}): Response {
  const { status, message } = ERRORS[code]
  const finalMessage = (code === 'unsafe_archive' || code === 'invalid_archive') && details.reason !== undefined && details.reason !== ''
    ? details.reason
    : message
  const body: EnterpriseErrorBody = { error: { code, message: finalMessage } }
  if (code === 'invalid_request' && details.field !== undefined) {
    body.error.field = details.field
  }
  if (code === 'missing_dependencies' && details.missingDependencies !== undefined && details.missingDependencies.length > 0) {
    body.error.missingDependencies = details.missingDependencies.map(dep => ({ name: dep.name, range: dep.range }))
  }
  if (code === 'unsafe_archive' && details.lifecycleScripts !== undefined && details.lifecycleScripts.length > 0) {
    body.error.lifecycleScripts = [...details.lifecycleScripts]
  }
  const retryAfterSeconds = details.retryAfterSeconds
  if ((code === 'account_locked' || code === 'too_many_requests') && retryAfterSeconds !== undefined
      && Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds >= 0) {
    body.error.retryAfterSeconds = retryAfterSeconds
  }
  const response = Response.json(body, { status })
  if (code === 'too_many_requests' && body.error.retryAfterSeconds !== undefined) {
    response.headers.set('retry-after', String(body.error.retryAfterSeconds))
  }
  return response
}
