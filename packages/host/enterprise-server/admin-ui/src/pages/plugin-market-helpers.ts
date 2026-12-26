import {
  ApiError,
  type AdminDependencyDto,
  type AdminPluginDto,
  type AdminPluginUpdateInput,
  type AdminSkillDto,
  type AdminSkillUpdateInput,
  type MissingDependencyDetail,
  type PluginMarketSourceOrigin,
  type PluginMarketStatus,
  type PluginMarketUploadKind,
  type UploadCommitInput,
  type UploadPreviewDto,
} from '../api.ts'

export type PluginMarketTab = 'plugins' | 'skills' | 'dependencies'
export type MarketStatusFilter = 'all' | PluginMarketStatus
export type MarketRecommendedFilter = 'all' | 'recommended'

export interface MarketCategoryOption {
  value: string
  label: string
}

/** Canonical enterprise plugin and skill categories matching the server defaults. */
export const PLUGIN_MARKET_CATEGORIES: readonly MarketCategoryOption[] = [
  { value: 'tools', label: '工具与能力' },
  { value: 'workflow', label: '工作流与自动化' },
  { value: 'development', label: '开发与运行时' },
  { value: 'documents', label: '文档与渲染' },
  { value: 'office', label: '文档与表格' },
  { value: 'spreadsheets', label: 'Excel 与表格' },
  { value: 'databases', label: '数据库' },
  { value: 'data', label: '数据整理' },
  { value: 'knowledge', label: '知识库与笔记' },
  { value: 'files', label: '文件与工作区' },
  { value: 'images', label: '图片处理' },
  { value: 'sessions', label: '会话与消息' },
  { value: 'memory', label: '记忆' },
  { value: 'skills', label: '技能包' },
  { value: 'security', label: '安全与权限' },
  { value: 'collaboration', label: '协作辅助' },
  { value: 'ui', label: 'UI 增强' },
  { value: 'market', label: '插件与技能管理' },
  { value: 'theme', label: '主题与外观' },
  { value: 'fun', label: '娱乐' },
]

const CATEGORY_MAP = new Map<string, string>(PLUGIN_MARKET_CATEGORIES.map(item => [item.value, item.label]))

export const SKILL_ARCHITECTURES: readonly { value: string; label: string }[] = [
  { value: 'amd64', label: 'x86_64 (amd64)' },
  { value: 'arm64', label: 'ARM64 (arm64)' },
]

/** Parse `?tab=plugins|skills|dependencies` from a location query string. */
export function parsePluginMarketTab(search: string): PluginMarketTab {
  const tab = new URLSearchParams(search).get('tab')
  if (tab === 'skills' || tab === 'dependencies') return tab
  return 'plugins'
}

/** Return the Chinese display label for a category key, falling back to the raw key. */
export function categoryLabel(category: string): string {
  const trimmed = category.trim()
  if (trimmed === '') return '未分类'
  return CATEGORY_MAP.get(trimmed) ?? trimmed
}

/** Merge canonical categories with any extra custom categories returned by the server. */
export function buildCategoryOptions(extraCategories: readonly string[] = []): MarketCategoryOption[] {
  const result: MarketCategoryOption[] = [...PLUGIN_MARKET_CATEGORIES]
  const seen = new Set<string>(result.map(item => item.value))
  for (const raw of extraCategories) {
    const value = raw.trim()
    if (value === '' || seen.has(value)) continue
    seen.add(value)
    result.push({ value, label: categoryLabel(value) })
  }
  return result
}

/** Human-readable label for whether an item came from the air-gapped seed or an admin upload. */
export function sourceOriginLabel(origin: PluginMarketSourceOrigin): string {
  return origin === 'seed' ? '初始种子' : '后台上传'
}

/** Format byte sizes in KB / MB / GB for archive display and upload progress. */
export function formatMarketBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${String(bytes)} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(1)} ${units[unit] ?? 'GB'}`
}

/** Truncate a SHA-256 / SHA-1 digest for table cells. */
export function shortHash(hash: string, prefix = 12): string {
  return hash.length > prefix ? hash.slice(0, prefix) + '…' : hash
}

/** Compute an integer 0..100 upload percentage. */
export function marketUploadPercent(receivedBytes: number, totalBytes: number): number {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return 0
  if (!Number.isFinite(receivedBytes) || receivedBytes <= 0) return 0
  return Math.min(100, Math.floor((receivedBytes / totalBytes) * 100))
}

/** Normalize an optional pasted SHA-256 digest: `undefined` when blank, `null` when invalid. */
export function normalizeOptionalSha256(input: string | undefined): string | undefined | null {
  const value = (input ?? '').trim().toLowerCase()
  if (value === '') return undefined
  return /^[0-9a-f]{64}$/u.test(value) ? value : null
}

/** Validate archive filename extensions before opening an upload session. */
export function pluginMarketFilenameError(kind: PluginMarketUploadKind, filename: string): string | undefined {
  const name = filename.trim()
  if (name === '') return '请选择要上传的归档文件'
  const lower = name.toLowerCase()
  if (kind === 'skill') {
    const valid = lower.endsWith('.tar.gz') || lower.endsWith('.tgz')
    if (!valid) return `独立 Skill 仅支持 .tar.gz 或 .tgz 归档，当前文件为“${name}”`
    if (lower === '.tar.gz' || lower === '.tgz') return '归档文件名不能只有扩展名'
    return undefined
  }
  const valid = lower.endsWith('.tgz') || lower.endsWith('.tar.gz')
  if (!valid) {
    const label = kind === 'plugin' ? 'Harness 插件' : 'npm 运行依赖'
    return `${label}仅支持 .tgz 或 .tar.gz 包文件，当前文件为“${name}”`
  }
  if (lower === '.tgz' || lower === '.tar.gz') return '包文件名不能只有扩展名'
  return undefined
}

/** Split comma/newline/whitespace-delimited text or an array into unique trimmed tokens. */
export function parseTagList(input: string | readonly string[] | undefined): string[] {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\n,，;；]+/u)
      : []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of rawList) {
    const trimmed = String(item).trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

export interface LocalMarketFilter {
  q?: string
  category?: string
  status?: MarketStatusFilter
  recommended?: MarketRecommendedFilter
}

/** Client-side filter for Harness plugins (mirrors server filter semantics). */
export function filterAdminPlugins(items: readonly AdminPluginDto[], filter: LocalMarketFilter): AdminPluginDto[] {
  const query = (filter.q ?? '').trim().toLowerCase()
  const category = (filter.category ?? '').trim()
  const status = filter.status ?? 'all'
  const recommended = filter.recommended ?? 'all'
  return items.filter((item) => {
    if (status !== 'all' && item.status !== status) return false
    if (recommended === 'recommended' && !item.recommended) return false
    if (category !== '' && item.category !== category) return false
    if (query === '') return true
    const haystack = [
      item.packageName,
      item.titleZh ?? '',
      item.titleEn ?? '',
      item.descriptionZh ?? '',
      item.descriptionEn ?? '',
      item.category,
      categoryLabel(item.category),
      ...item.labels,
      ...item.keywords,
    ].join('\n').toLowerCase()
    return haystack.includes(query)
  })
}

/** Client-side filter for standalone skills (mirrors server filter semantics). */
export function filterAdminSkills(items: readonly AdminSkillDto[], filter: LocalMarketFilter): AdminSkillDto[] {
  const query = (filter.q ?? '').trim().toLowerCase()
  const category = (filter.category ?? '').trim()
  const status = filter.status ?? 'all'
  const recommended = filter.recommended ?? 'all'
  return items.filter((item) => {
    if (status !== 'all' && item.status !== status) return false
    if (recommended === 'recommended' && !item.recommended) return false
    if (category !== '' && item.category !== category) return false
    if (query === '') return true
    const haystack = [
      item.skillName,
      item.version,
      item.titleZh ?? '',
      item.titleEn ?? '',
      item.descriptionZh ?? '',
      item.descriptionEn ?? '',
      item.category,
      categoryLabel(item.category),
      ...item.tags,
      ...item.architectures,
    ].join('\n').toLowerCase()
    return haystack.includes(query)
  })
}

/** Client-side filter for npm runtime dependencies. */
export function filterAdminDependencies(items: readonly AdminDependencyDto[], query: string): AdminDependencyDto[] {
  const q = query.trim().toLowerCase()
  if (q === '') return [...items]
  return items.filter((item) => {
    const haystack = [
      item.packageName,
      item.version,
      item.tarballFilename,
      item.shasum,
      item.sha256,
      ...item.referencedBy,
    ].join('\n').toLowerCase()
    return haystack.includes(q)
  })
}

/** Form values for the zero-JSON metadata confirmation step after preview. */
export interface UploadCommitFormValues {
  titleZh: string
  titleEn: string
  descriptionZh: string
  descriptionEn: string
  category: string
  labels: string[]
  tags: string[]
  architectures: string[]
  runtimeCondition: string
  prerequisites: string
  recommended: boolean
  publishNow: boolean
}

/** Build initial form values from a server `UploadPreviewDto`. */
export function buildUploadCommitFormDefaults(preview: UploadPreviewDto): UploadCommitFormValues {
  const defaults = preview.defaults
  const architectures = defaults.architectures.filter(arch => arch === 'amd64' || arch === 'arm64')
  const isUpdate = preview.isUpdate === true
  return {
    titleZh: defaults.titleZh ?? preview.name,
    titleEn: defaults.titleEn ?? preview.name,
    descriptionZh: defaults.descriptionZh ?? '',
    descriptionEn: defaults.descriptionEn ?? '',
    category: defaults.category.trim() !== '' ? defaults.category.trim() : (preview.kind === 'skill' ? 'skills' : 'tools'),
    labels: [...defaults.labels],
    tags: [...defaults.tags],
    architectures: architectures.length > 0 ? architectures : ['amd64'],
    runtimeCondition: defaults.runtimeCondition ?? '',
    prerequisites: defaults.prerequisites ?? '',
    recommended: isUpdate && preview.existingRecommended === true,
    publishNow: true,
  }
}

/** Assemble a clean `POST /uploads/:uploadId/commit` payload from form values. */
export function buildUploadCommitPayload(kind: PluginMarketUploadKind, values: UploadCommitFormValues): UploadCommitInput {
  if (kind === 'dependency') {
    return { publishNow: true }
  }
  const payload: UploadCommitInput = {
    publishNow: values.publishNow,
    recommended: values.recommended,
  }
  const titleZh = values.titleZh.trim()
  const titleEn = values.titleEn.trim()
  const descriptionZh = values.descriptionZh.trim()
  const descriptionEn = values.descriptionEn.trim()
  const category = values.category.trim()
  if (titleZh !== '') payload.titleZh = titleZh
  if (titleEn !== '') payload.titleEn = titleEn
  if (descriptionZh !== '') payload.descriptionZh = descriptionZh
  if (descriptionEn !== '') payload.descriptionEn = descriptionEn
  if (category !== '') payload.category = category

  if (kind === 'plugin') {
    const labels = parseTagList(values.labels)
    if (labels.length > 0) payload.labels = labels
  } else {
    const tags = parseTagList(values.tags)
    if (tags.length > 0) payload.tags = tags
    const validArchs = parseTagList(values.architectures).filter(arch => arch === 'amd64' || arch === 'arm64')
    if (validArchs.length > 0) payload.architectures = validArchs
    const runtimeCondition = values.runtimeCondition.trim()
    const prerequisites = values.prerequisites.trim()
    if (runtimeCondition !== '') payload.runtimeCondition = runtimeCondition
    if (prerequisites !== '') payload.prerequisites = prerequisites
  }
  return payload
}

export interface PluginEditFormValues {
  titleZh: string
  titleEn: string
  descriptionZh: string
  descriptionEn: string
  category: string
  labels: string[]
  keywords: string[]
}

/** Assemble a `PATCH /plugin-market/plugins/:name` metadata payload. */
export function buildPluginEditPayload(values: PluginEditFormValues): AdminPluginUpdateInput {
  const trimOrNull = (raw: string): string | null => {
    const trimmed = raw.trim()
    return trimmed === '' ? null : trimmed
  }
  return {
    titleZh: trimOrNull(values.titleZh),
    titleEn: trimOrNull(values.titleEn),
    descriptionZh: trimOrNull(values.descriptionZh),
    descriptionEn: trimOrNull(values.descriptionEn),
    category: values.category.trim() !== '' ? values.category.trim() : 'tools',
    labels: parseTagList(values.labels),
    keywords: parseTagList(values.keywords),
  }
}

export interface SkillEditFormValues {
  titleZh: string
  titleEn: string
  descriptionZh: string
  descriptionEn: string
  category: string
  tags: string[]
  architectures: string[]
  runtimeCondition: string
  prerequisites: string
}

/** Assemble a `PATCH /plugin-market/skills/:name` metadata payload. */
export function buildSkillEditPayload(values: SkillEditFormValues): AdminSkillUpdateInput {
  const trimOrNull = (raw: string): string | null => {
    const trimmed = raw.trim()
    return trimmed === '' ? null : trimmed
  }
  const archs = parseTagList(values.architectures).filter(arch => arch === 'amd64' || arch === 'arm64')
  return {
    titleZh: trimOrNull(values.titleZh),
    titleEn: trimOrNull(values.titleEn),
    descriptionZh: trimOrNull(values.descriptionZh),
    descriptionEn: trimOrNull(values.descriptionEn),
    category: values.category.trim() !== '' ? values.category.trim() : 'skills',
    tags: parseTagList(values.tags),
    architectures: archs.length > 0 ? archs : ['amd64'],
    runtimeCondition: trimOrNull(values.runtimeCondition),
    prerequisites: trimOrNull(values.prerequisites),
  }
}

/** Format a missing dependency descriptor as `name@range`. */
export function formatMissingDependency(dep: MissingDependencyDetail): string {
  return dep.range.trim() === '' ? dep.name : `${dep.name}@${dep.range}`
}

/** Extract structured missing dependencies from an `ApiError`, if present. */
export function extractMissingDependencies(error: unknown): readonly MissingDependencyDetail[] {
  if (error instanceof ApiError && error.missingDependencies !== undefined) {
    return error.missingDependencies
  }
  return []
}

/** Extract blocked lifecycle script names from an `ApiError`, if present. */
export function extractLifecycleScripts(error: unknown): readonly string[] {
  if (error instanceof ApiError && error.lifecycleScripts !== undefined) {
    return error.lifecycleScripts
  }
  return []
}
