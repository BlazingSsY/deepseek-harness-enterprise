const ACTION_LABELS: Record<string, string> = {
  'admin.login': '管理员登录',
  'admin.change_password': '管理员修改密码',
  'user.create': '新建用户',
  'user.edit': '编辑用户',
  'user.status': '启用 / 停用用户',
  'user.unlock': '解除登录锁定',
  'user.reset_password': '重置用户密码',
  'user.import': '批量导入用户',
  'user.import.preview': '预检导入文件',
  'company.create': '新建单位',
  'company.edit': '编辑单位',
  'company.delete': '删除单位',
  'company.models.update': '调整单位可用模型',
  'department.create': '新建部门',
  'department.edit': '编辑部门',
  'department.delete': '删除部门',
  'model.create': '新建模型',
  'model.edit': '编辑模型',
  'model.delete': '删除模型',
  'model.probe': '测试上游连通性',
  'model.rotate_key': '更换上游 Key',
  'client_key.create': '签发客户端密钥',
  'client_key.disable': '停用客户端密钥',
  'settings.update': '修改运行参数',
  'sessions.prune': '清理会话令牌',
  'notification.create': '新建通知',
  'notification.edit': '编辑通知',
  'notification.publish': '发布推送通知',
  'notification.unpublish': '下线通知',
  'notification.delete': '删除通知',
  'release.create': '新建客户端版本',
  'release.update': '编辑版本说明',
  'release.upload_init': '开始上传安装包',
  'release.upload_complete': '完成上传安装包',
  'release.upload_cancel': '取消上传安装包',
  'release.artifact_delete': '删除安装包',
  'release.publish': '发布客户端版本',
  'release.rollback': '回滚客户端版本',
  'release.deprecate': '下线作废客户端版本',
  'release.delete': '删除客户端版本',
  'plugin_market.plugin_update': '更新插件信息或状态',
  'plugin_market.version_update': '调整插件版本上下架',
  'plugin_market.skill_update': '更新独立 Skill 信息或状态',
  'plugin_market.upload_init': '开始上传市场资源包',
  'plugin_market.upload_complete': '校验市场资源包',
  'plugin_market.upload_commit': '确认入库市场资源包',
  'plugin_market.upload_cancel': '取消上传市场资源包',
}

const CATEGORIES: [string, string][] = [
  ['admin', '管理员认证'], ['user', '用户'], ['company', '组织单位'], ['department', '部门'], ['model', '模型与上游 Key'],
  ['client_key', '客户端密钥'], ['settings', '运行参数'], ['sessions', '会话维护'], ['notification', '通知推送'],
  ['release', '客户端版本'], ['plugin_market', '插件市场'],
]

/** Grouped select options for every recorded action. */
export const ACTION_OPTIONS = CATEGORIES.map(([prefix, label]) => ({
  label,
  options: Object.entries(ACTION_LABELS)
    .filter(([action]) => action.startsWith(prefix + '.'))
    .map(([value, text]) => ({ value, label: text })),
}))

export function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action
}

const SUMMARY_LABELS: Record<string, string> = {
  created: '成功', failed: '失败', pruned: '清理', active: '剩余有效', updated: '已更新', granted: '可用模型',
  total: '共', errors: '异常', description: '模型描述', modality: '识别模态', providerDisplayName: '供应商显示名称',
  version: '版本', targetKey: '渠道', targetKeys: '渠道', filename: '文件', sizeBytes: '字节数', reason: '原因',
  detachActivePointers: '强制解除生效',
}

/** Translate the server's `key=value` summaries. */
export function summaryText(summary: string | null): string {
  if (summary === null || summary === '') return '—'
  return summary.split(', ').map((part) => {
    if (part === 'ok=true') return '连通正常'
    if (part === 'ok=false') return '连通失败'
    if (part === 'supportsImage=true') return '支持图片输入'
    if (part === 'supportsImage=false') return '仅支持文本'
    const [key = '', value] = part.split('=', 2)
    const label = SUMMARY_LABELS[key]
    return label === undefined || value === undefined ? part : `${label} ${value}`
  }).join('，')
}

const TARGET_LABELS: Record<string, string> = { adhoc: '临时地址', gateway: '整组网关', security: '全局参数' }

export function targetText(target: string | null): string {
  if (target === null) return '—'
  return TARGET_LABELS[target] ?? target
}

const ERROR_LABELS: Record<string, string> = {
  invalid_request: '参数无效', invalid_credentials: '密码错误', account_locked: '账号锁定', account_disabled: '账号停用',
  admin_required: '非管理员', username_taken: '账号名重复', employee_no_taken: '工号重复', model_exists: '模型重复',
  last_admin: '末位管理员保护', last_client_key: '末位密钥保护', not_found: '记录不存在', upstream_error: '上游异常',
  probe_failed: '上游测试未通过', conflict: '数据冲突', service_unavailable: '服务不可用', password_unchanged: '新旧密码相同',
  unauthorized: '令牌无效', token_expired: '令牌过期', invalid: '参数无效', company_exists: '单位重名',
  company_cycle: '上级单位成环', company_in_use: '单位仍被引用', company_not_found: '单位不存在',
  invalid_department: '部门不属于该单位', department_exists: '部门重名', department_in_use: '部门仍被引用',
  model_not_found: '模型不存在',
  release_exists: '版本号重复', release_not_editable: '版本已作废', release_has_no_artifacts: '版本无安装包',
  release_currently_active: '版本正在生效', upload_part_conflict: '分片序号冲突', checksum_mismatch: '校验和不匹配',
  payload_too_large: '文件超出大小限制',
  missing_dependencies: '缺少必需依赖', unsafe_archive: '归档安全检查未通过',
  invalid_archive: '归档格式无效', plugin_version_conflict: '插件版本冲突',
}

export function errorLabel(code: string | null): string {
  return code === null ? '' : ERROR_LABELS[code] ?? code
}
