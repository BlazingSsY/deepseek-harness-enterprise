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
} as const

/** Stable error code carried on the enterprise HTTP wire. */
export type EnterpriseErrorCode = keyof typeof ERRORS

/** Optional context from the handler that selected the error code. */
export interface EnterpriseErrorDetails {
  /** Server-defined request field name for invalid_request. */
  readonly field?: string
  /** Whole seconds of lock time remaining for account_locked. */
  readonly retryAfterSeconds?: number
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
  const body: EnterpriseErrorBody = { error: { code, message } }
  if (code === 'invalid_request' && details.field !== undefined) {
    body.error.field = details.field
  }
  const retryAfterSeconds = details.retryAfterSeconds
  if (code === 'account_locked' && retryAfterSeconds !== undefined
      && Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds >= 0) {
    body.error.retryAfterSeconds = retryAfterSeconds
  }
  return Response.json(body, { status })
}
