/** Core service for the enterprise plugin market, built-in read-only npm registry, standalone skills, and chunked uploads. */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import {
  copyFile, lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile,
} from 'node:fs/promises'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { PassThrough } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { IncomingMessage } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import {
  MAX_INLINE_ICON_BYTES,
  isMarketPrerelease,
  parseMarketIndex,
  satisfiesMarketVersion,
  type MarketIndex,
} from '@deepseek-ai/dsh-plugin-market-index'
import semver from 'semver'
import {
  compareWarehouseVersions,
  deletePluginUpload,
  findNpmTarball,
  findNpmTarballByFilename,
  findPluginPackage,
  findPluginSkill,
  findPluginSkillBySha256,
  findPluginUpload,
  findPluginVersion,
  insertNpmTarball,
  insertPluginPackage,
  insertPluginSkill,
  insertPluginUpload,
  insertPluginVersion,
  listExpiredPluginUploads,
  listNpmTarballs,
  listNpmTarballsByPackage,
  listPluginPackagesWithVersions,
  listPluginSkills,
  listPluginVersions,
  readPluginMarketOverview,
  runPluginMarketTransaction,
  updateNpmTarballRole,
  updatePluginPackage,
  updatePluginSkill,
  updatePluginSkillArchive,
  updatePluginUploadProgress,
  updatePluginVersionDetail,
  updatePluginVersionStatus,
  type PluginMarketListFilter,
  type PluginMarketNpmTarballRow,
  type PluginMarketOverviewCounts,
  type PluginMarketPackageRow,
  type PluginMarketPackageWithVersions,
  type PluginMarketSkillRow,
  type PluginMarketStatus,
  type PluginMarketUploadKind,
  type PluginMarketUploadRow,
  type PluginMarketVersionRow,
} from '../db/plugin-market-repository.ts'
import type { EnterpriseErrorCode, MissingDependencyDetail } from '../http/errors.ts'
import {
  ArchiveInspectionError,
  PLUGIN_MAX_COMPRESSED_BYTES,
  imageMimeForPath,
  inspectNpmTarballFile,
  inspectSkillArchiveFile,
  isValidNpmPackageName,
  isValidSkillSlug,
  normalizeSafeRelativePath,
  sanitizeExternalMarkdownImages,
  streamTarEntries,
  type ExtractedPackageDetail,
  type NpmTarballInspection,
  type SkillArchiveInspection,
  type TarStreamControls,
} from './plugin-archive-inspector.ts'

/** Default maximum accepted plugin/dependency/skill upload size in bytes (512 MiB). */
export const PLUGIN_MARKET_MAX_PACKAGE_BYTES = PLUGIN_MAX_COMPRESSED_BYTES

/** Default maximum accepted single chunk size in bytes (16 MiB). */
export const PLUGIN_MARKET_MAX_CHUNK_BYTES = 16 * 1024 * 1024

/** Recommended chunk size advertised to the administrator UI (8 MiB). */
export const PLUGIN_MARKET_PREFERRED_CHUNK_BYTES = 8 * 1024 * 1024

/** Default upload session lifetime in milliseconds (1 hour). */
export const PLUGIN_MARKET_UPLOAD_TTL_MS = 3_600_000

/** Default filesystem directory checked for idempotent air-gapped seed data. */
export const DEFAULT_PLUGIN_SEED_DIR = '/var/lib/dsh-enterprise/plugin-seed'

/** Default DSH kernel versions used for advisory `engines.dsh` compatibility checks. */
export const DEFAULT_SUPPORTED_KERNELS: readonly string[] = ['0.2.1', '0.3.0-rc.5']

const MAX_CONCURRENT_PART_WRITES = 4
const MAX_CONCURRENT_EXTRACT_WRITES = 8
const MAX_DETAIL_JSON_BYTES = 6 * 1024 * 1024
const PART_INDEX_PATTERN = /^(0|[1-9]\d*)$/u
const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/u
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/u
const DATA_ICON_PATTERN = /^data:(?:image\/svg\+xml|image\/png|image\/jpeg|image\/webp);base64,([A-Za-z0-9+/]+={0,2})$/u
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const HOST_BUILTIN_EXEMPTIONS = new Set(['@deepseek-ai/schemastery', '@deepseek-ai/cosmokit'])
const UNSUPPORTED_OFFLINE_DEP_PROTOCOL_PATTERN =
  /^(?:git\+https?:|git\+ssh:|git:|ssh:|https?:|file:|link:|github:|gitlab:|bitbucket:|npm:|patch:)/iu
const MAX_SEED_MANIFEST_BYTES = 16 * 1024 * 1024

interface SeedManifestEntry {
  readonly path: string
  readonly sha256: string
  readonly sizeBytes: number
}

interface PersistedDetailFilesResult {
  readonly detailRel: string
  readonly baseAbs: string
  readonly createdDir: boolean
  readonly createdFiles: readonly string[]
}

function isSafeSeedRelativePath(rawPath: string): boolean {
  if (rawPath === '' || rawPath.includes('\0') || rawPath.includes('\\')) return false
  if (rawPath.startsWith('/') || /^[A-Za-z]:/u.test(rawPath)) return false
  return rawPath.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

const DEFAULT_CATEGORIES: Readonly<Record<string, { readonly zh: string; readonly en: string }>> = {
  security: { zh: '安全与权限', en: 'Security & Permissions' },
  tools: { zh: '工具与能力', en: 'Tools & Capabilities' },
  workflow: { zh: '工作流与自动化', en: 'Workflow & Automation' },
  sessions: { zh: '会话与消息', en: 'Sessions & Messages' },
  memory: { zh: '记忆', en: 'Memory' },
  skills: { zh: '技能包', en: 'Skills' },
  development: { zh: '开发与运行时', en: 'Development & Runtime' },
  documents: { zh: '文档与渲染', en: 'Documents & Rendering' },
  ui: { zh: 'UI 增强', en: 'UI Enhancements' },
  market: { zh: '插件与技能管理', en: 'Plugin & Skill Management' },
  theme: { zh: '主题与外观', en: 'Themes & Appearance' },
  fun: { zh: '娱乐', en: 'Entertainment' },
  spreadsheets: { zh: 'Excel 与表格', en: 'Spreadsheets' },
  databases: { zh: '数据库', en: 'Databases' },
  knowledge: { zh: '知识库与笔记', en: 'Knowledge & Notes' },
  images: { zh: '图片处理', en: 'Image Processing' },
  files: { zh: '文件与工作区', en: 'Files & Workspace' },
  collaboration: { zh: '协作辅助', en: 'Collaboration' },
  data: { zh: '数据整理', en: 'Data Processing' },
  office: { zh: '文档与表格', en: 'Office & Documents' },
}

const DEFAULT_LABELS: Readonly<Record<string, { readonly zh: string; readonly en: string }>> = {
  'local-use': { zh: '本地用途筛选', en: 'Local use screened' },
  recommended: { zh: '推荐', en: 'Recommended' },
  'admin-uploaded': { zh: '管理员发布', en: 'Administrator published' },
}

/** Optional logger slice accepted by {@link PluginMarketService}. */
export interface PluginMarketLogger {
  info?(message: string, details?: object): void
  warn?(message: string, details?: unknown): void
}

/** Runtime storage root and policy configuration for {@link PluginMarketService}. */
export interface PluginMarketServiceConfig {
  /** Writable root directory holding `npm/`, `skills/`, `details/`, and `.tmp/`. */
  readonly dir: string
  /** Optional directory containing air-gapped seed data. */
  readonly seedDir?: string
  /** Optional fallback public origin used when request headers do not supply one. */
  readonly publicOrigin?: string
  /** Supported DSH kernel versions used for advisory compatibility hints. */
  readonly supportedKernels?: readonly string[]
  /** Maximum compressed package size in bytes. Default: 512 MiB. */
  readonly maxPackageBytes?: number
  /** Maximum single upload chunk size in bytes. Default: 16 MiB. */
  readonly maxChunkBytes?: number
  /** Upload session TTL in milliseconds. Default: 1 hour. */
  readonly uploadTtlMs?: number
}

/** Failure result returned by plugin market service methods. */
export interface PluginMarketFailure {
  readonly ok: false
  readonly error: EnterpriseErrorCode
  readonly field?: string
  readonly reason?: string
  readonly missingDependencies?: readonly MissingDependencyDetail[]
  readonly lifecycleScripts?: readonly string[]
}

/** Discriminated result wrapper returned by plugin market service methods. */
export type PluginMarketResult<T> = { readonly ok: true; readonly value: T } | PluginMarketFailure

/** Resolved regular file metadata for streaming tarball or asset downloads. */
export interface ResolvedMarketFile {
  readonly path: string
  readonly filename: string
  readonly size: number
  readonly mtimeMs: number
  readonly sha256?: string
  readonly contentType: string
}

/** Serialized JSON payload paired with its strong SHA-256 ETag. */
export interface CachedJsonPayload {
  readonly body: Buffer
  readonly etag: string
}

/** Persisted `detail.json` document describing README/locale text and safe asset paths. */
export interface PackageDetailDocument {
  readonly packageName: string
  readonly version: string
  readonly defaultReadme: string | null
  readonly files: Readonly<Record<string, string>>
  readonly assets: readonly string[]
}

/** Advisory kernel compatibility assessment against supported enterprise kernels. */
export interface KernelCompatibilityInfo {
  readonly compatible: boolean
  readonly enginesDsh: string | null
  readonly supportedKernels: readonly string[]
  readonly message: string
}

/** Seed synchronization summary produced at server startup. */
export interface SeedSyncSummary {
  readonly skipped: boolean
  readonly reason?: string
  readonly pluginsImported: number
  readonly dependenciesImported: number
  readonly skillsImported: number
  readonly existingSkipped: number
  readonly failed: number
}

/** Admin view DTO for one plugin version. */
export interface AdminPluginVersionDto {
  readonly version: string
  readonly tarballFilename: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly shasum: string
  readonly integrity: string
  readonly enginesDsh: string | null
  readonly enginesNode: string | null
  readonly dependencies: Readonly<Record<string, string>>
  readonly peerDependencies: Readonly<Record<string, string>>
  readonly publishTimestamp: number
  readonly status: PluginMarketStatus
  readonly adminOverrideStatus: boolean
  readonly hasDetail: boolean
  readonly sourceOrigin: 'seed' | 'upload'
  readonly createdAt: number
  readonly updatedAt: number
}

/** Admin view DTO for one plugin package with its versions. */
export interface AdminPluginDto {
  readonly packageName: string
  readonly titleZh: string | null
  readonly titleEn: string | null
  readonly descriptionZh: string | null
  readonly descriptionEn: string | null
  readonly category: string
  readonly labels: readonly string[]
  readonly keywords: readonly string[]
  readonly author: string | null
  readonly homepage: string | null
  readonly repositoryUrl: string | null
  readonly icon: string | null
  readonly status: PluginMarketStatus
  readonly recommended: boolean
  readonly adminOverrideStatus: boolean
  readonly adminOverrideMeta: boolean
  readonly adminOverrideRecommended: boolean
  readonly sourceOrigin: 'seed' | 'upload'
  readonly latestVersion: string | null
  readonly createdAt: number
  readonly updatedAt: number
  readonly versions: readonly AdminPluginVersionDto[]
}

/** Admin view DTO for one standalone skill. */
export interface AdminSkillDto {
  readonly skillName: string
  readonly version: string
  readonly titleZh: string | null
  readonly titleEn: string | null
  readonly descriptionZh: string | null
  readonly descriptionEn: string | null
  readonly category: string
  readonly tags: readonly string[]
  readonly architectures: readonly string[]
  readonly runtimeCondition: string | null
  readonly prerequisites: string | null
  readonly sha256: string
  readonly sizeBytes: number
  readonly status: PluginMarketStatus
  readonly recommended: boolean
  readonly adminOverrideStatus: boolean
  readonly adminOverrideMeta: boolean
  readonly adminOverrideRecommended: boolean
  readonly sourceOrigin: 'seed' | 'upload'
  readonly createdAt: number
  readonly updatedAt: number
}

/** Admin view DTO for one npm dependency tarball and its reverse plugin references. */
export interface AdminDependencyDto {
  readonly packageName: string
  readonly version: string
  readonly tarballFilename: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly shasum: string
  readonly integrity: string
  readonly publishTimestamp: number
  readonly sourceOrigin: 'seed' | 'upload'
  readonly referencedBy: readonly string[]
}

/** Structured preview returned by `completeUpload` in preview mode so the UI can prefill metadata forms. */
export interface UploadPreviewDto {
  readonly mode: 'preview'
  readonly uploadId: string
  readonly kind: PluginMarketUploadKind
  readonly name: string
  readonly version: string
  readonly sha256: string
  readonly shasum: string
  readonly integrity: string
  readonly sizeBytes: number
  readonly defaults: {
    readonly titleZh: string | null
    readonly titleEn: string | null
    readonly descriptionZh: string | null
    readonly descriptionEn: string | null
    readonly category: string
    readonly labels: readonly string[]
    readonly tags: readonly string[]
    readonly architectures: readonly string[]
    readonly runtimeCondition: string | null
    readonly prerequisites: string | null
  }
  readonly missingDependencies: readonly MissingDependencyDetail[]
  readonly compatibility: KernelCompatibilityInfo
  readonly isUpdate: boolean
  readonly existingRecommended: boolean
}

/** Result returned after committing a plugin, dependency, or skill upload. */
export interface UploadCommitDto {
  readonly mode: 'commit'
  readonly uploadId: string
  readonly kind: PluginMarketUploadKind
  readonly name: string
  readonly version: string
  readonly sha256: string
  readonly sizeBytes: number
  readonly status: PluginMarketStatus
  readonly compatibility: KernelCompatibilityInfo
  readonly missingDependencies: readonly MissingDependencyDetail[]
}

/** Public standalone skill entry served at `/plugin-market/skills.json`. */
export interface PublicSkillManifestItem {
  readonly name: string
  readonly version: string
  readonly title: string
  readonly description: string
  readonly category: string
  readonly tags: readonly string[]
  readonly architectures: readonly string[]
  readonly runtimeCondition: string
  readonly prerequisites: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly downloadUrl: string
  readonly recommended: boolean
  readonly installGuide: string
}

interface SeedPluginTemplate {
  readonly titleZh: string | null
  readonly titleEn: string | null
  readonly descriptionZh: string | null
  readonly descriptionEn: string | null
  readonly category: string
  readonly labels: readonly string[]
  readonly keywords: readonly string[]
  readonly author: string | null
  readonly homepage: string | null
  readonly repositoryUrl: string | null
  readonly icon: string | null
  readonly recommended: boolean
  readonly versionTimestamps: ReadonlyMap<string, number>
}

interface SeedSkillEntry {
  readonly skillName: string
  readonly version: string
  readonly titleZh: string | null
  readonly titleEn: string | null
  readonly descriptionZh: string | null
  readonly descriptionEn: string | null
  readonly category: string
  readonly tags: readonly string[]
  readonly architectures: readonly string[]
  readonly runtimeCondition: string | null
  readonly prerequisites: string | null
  readonly sha256: string
  readonly sizeBytes: number
  readonly recommended: boolean
}

function ok<T>(value: T): PluginMarketResult<T> {
  return { ok: true, value }
}

function fail<T>(
  error: EnterpriseErrorCode,
  extra: Omit<PluginMarketFailure, 'ok' | 'error'> = {},
): PluginMarketResult<T> {
  return { ok: false, error, ...extra }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
  } catch {
    return []
  }
}

function parseJsonStringMap(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainRecord(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

function normalizePublishTimestampMs(raw: number | undefined, fallbackMs: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return fallbackMs
  // Values below 1e11 are Unix seconds; convert to Unix milliseconds for storage.
  return raw < 1e11 ? Math.floor(raw * 1000) : Math.floor(raw)
}

function encodeNpmPackageUrlSegment(packageName: string): string {
  if (packageName.startsWith('@')) {
    const slash = packageName.indexOf('/')
    if (slash > 0) {
      return '@' + encodeURIComponent(packageName.slice(1, slash)) + '%2F' + encodeURIComponent(packageName.slice(slash + 1))
    }
  }
  return encodeURIComponent(packageName)
}

function encodeFsKey(packageName: string): string {
  return encodeURIComponent(packageName)
}

function sanitizeTarballFilename(raw: string): string | undefined {
  const segments = raw.split(/[\\/]/u)
  const name = segments[segments.length - 1] ?? ''
  if (name === '' || name === '.' || name.includes('..') || CONTROL_CHAR_PATTERN.test(name)) return undefined
  return name
}

function defaultTarballFilename(packageName: string, version: string): string {
  const shortName = packageName.startsWith('@') ? (packageName.split('/')[1] ?? packageName) : packageName
  return shortName + '-' + version + '.tgz'
}

function isContainedPath(rootDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(rootDir), resolve(candidatePath))
  return rel !== '' && !rel.startsWith('..' + sep) && rel !== '..' && !rel.includes('\0')
}

function isHostBuiltinDependency(name: string): boolean {
  if (name === '@deepseek-ai/cordis') return true
  if (HOST_BUILTIN_EXEMPTIONS.has(name)) return false
  return name.startsWith('@deepseek-ai/dsh-')
}

function defineOwnRecordEntry<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true })
}

function isIncomingHttpMessage(source: AsyncIterable<Buffer>): source is IncomingMessage {
  return typeof source === 'object' && 'complete' in source && 'resume' in source && 'iterator' in source
    && typeof source.resume === 'function' && typeof source.iterator === 'function'
}

function destroyReadableIfSupported(source: AsyncIterable<Buffer>): void {
  if (typeof source === 'object' && 'destroy' in source) {
    const candidate = source.destroy
    if (typeof candidate === 'function') {
      candidate.call(source)
    }
  }
}

function extractLocalized(raw: unknown): { readonly zh: string | null; readonly en: string | null } {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed === '' ? { zh: null, en: null } : { zh: trimmed, en: trimmed }
  }
  if (!isPlainRecord(raw)) return { zh: null, en: null }
  const zh = typeof raw['zh'] === 'string' && raw['zh'].trim() !== ''
    ? raw['zh'].trim()
    : (typeof raw['zh-cn'] === 'string' && raw['zh-cn'].trim() !== '' ? raw['zh-cn'].trim() : null)
  const en = typeof raw['en'] === 'string' && raw['en'].trim() !== '' ? raw['en'].trim() : null
  return { zh, en }
}

function extractRepositoryUrl(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  if (isPlainRecord(raw) && typeof raw['url'] === 'string' && raw['url'].trim() !== '') {
    return raw['url'].trim()
  }
  return null
}

function extractAuthor(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  if (isPlainRecord(raw) && typeof raw['name'] === 'string' && raw['name'].trim() !== '') {
    return raw['name'].trim()
  }
  return null
}

function extractDshPluginDefaults(manifest: Record<string, unknown>): {
  readonly titleZh: string | null
  readonly titleEn: string | null
  readonly descriptionZh: string | null
  readonly descriptionEn: string | null
  readonly category: string
  readonly keywords: readonly string[]
} {
  const dsh = isPlainRecord(manifest['dsh']) ? manifest['dsh'] : undefined
  const plugin = dsh !== undefined && isPlainRecord(dsh['plugin']) ? dsh['plugin'] : undefined
  const title = extractLocalized(plugin?.['title'] ?? manifest['displayName'])
  const description = extractLocalized(plugin?.['description'] ?? manifest['description'])
  const rawCategory = plugin?.['category']
  const category = typeof rawCategory === 'string' && rawCategory.trim() !== '' ? rawCategory.trim() : 'tools'
  const rawKeywords = manifest['keywords']
  const keywords = Array.isArray(rawKeywords)
    ? rawKeywords.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
    : []
  return {
    titleZh: title.zh,
    titleEn: title.en,
    descriptionZh: description.zh,
    descriptionEn: description.en,
    category,
    keywords,
  }
}

function parseStatusValue(raw: unknown): PluginMarketStatus | undefined {
  return raw === 'published' || raw === 'unpublished' ? raw : undefined
}

function parseStringArrayInput(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const values: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') return undefined
    const trimmed = item.trim()
    if (trimmed !== '') values.push(trimmed)
  }
  return [...new Set(values)]
}

function parseConfiguredPublicOrigin(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') {
    throw new Error('Invalid plugin market publicOrigin: must be an explicit http:// or https:// origin')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Invalid plugin market publicOrigin: must be an explicit http:// or https:// origin')
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username !== '' || parsed.password !== '') {
    throw new Error('Invalid plugin market publicOrigin: must use http:// or https:// without credentials')
  }
  return parsed.origin
}

function normalizeOrigin(raw: string): string {
  return parseConfiguredPublicOrigin(raw)
}

function pickDefaultStableVersion<T extends { readonly version: string }>(rows: readonly T[]): T | undefined {
  return rows.find(row => !isMarketPrerelease(row.version)) ?? rows[0]
}

function versionDto(row: PluginMarketVersionRow): AdminPluginVersionDto {
  return {
    version: row.version,
    tarballFilename: row.tarballFilename,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    shasum: row.shasum,
    integrity: row.integrity,
    enginesDsh: row.enginesDsh,
    enginesNode: row.enginesNode,
    dependencies: parseJsonStringMap(row.dependenciesJson),
    peerDependencies: parseJsonStringMap(row.peerDependenciesJson),
    publishTimestamp: row.publishTimestamp,
    status: row.status,
    adminOverrideStatus: row.adminOverrideStatus === 1,
    hasDetail: row.hasDetail === 1,
    sourceOrigin: row.sourceOrigin,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function pluginDto(entry: PluginMarketPackageWithVersions): AdminPluginDto {
  const { pkg, versions } = entry
  return {
    packageName: pkg.packageName,
    titleZh: pkg.titleZh,
    titleEn: pkg.titleEn,
    descriptionZh: pkg.descriptionZh,
    descriptionEn: pkg.descriptionEn,
    category: pkg.category,
    labels: parseJsonStringArray(pkg.labelsJson),
    keywords: parseJsonStringArray(pkg.keywordsJson),
    author: pkg.author,
    homepage: pkg.homepage,
    repositoryUrl: pkg.repositoryUrl,
    icon: pkg.icon,
    status: pkg.status,
    recommended: pkg.recommended === 1,
    adminOverrideStatus: pkg.adminOverrideStatus === 1,
    adminOverrideMeta: pkg.adminOverrideMeta === 1,
    adminOverrideRecommended: pkg.adminOverrideRecommended === 1,
    sourceOrigin: pkg.sourceOrigin,
    latestVersion: pickDefaultStableVersion(versions)?.version ?? null,
    createdAt: pkg.createdAt,
    updatedAt: pkg.updatedAt,
    versions: versions.map(versionDto),
  }
}

function skillDto(row: PluginMarketSkillRow): AdminSkillDto {
  return {
    skillName: row.skillName,
    version: row.version,
    titleZh: row.titleZh,
    titleEn: row.titleEn,
    descriptionZh: row.descriptionZh,
    descriptionEn: row.descriptionEn,
    category: row.category,
    tags: parseJsonStringArray(row.tagsJson),
    architectures: parseJsonStringArray(row.architecturesJson),
    runtimeCondition: row.runtimeCondition,
    prerequisites: row.prerequisites,
    sha256: row.tarballSha256,
    sizeBytes: row.sizeBytes,
    status: row.status,
    recommended: row.recommended === 1,
    adminOverrideStatus: row.adminOverrideStatus === 1,
    adminOverrideMeta: row.adminOverrideMeta === 1,
    adminOverrideRecommended: row.adminOverrideRecommended === 1,
    sourceOrigin: row.sourceOrigin,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function buildLocalizedText(zh: string | null, en: string | null, fallback: string): { en: string; zh?: string } {
  const safeZh = zh !== null && zh.trim() !== '' ? zh.trim() : null
  const safeEn = en !== null && en.trim() !== '' ? en.trim() : null
  if (safeZh !== null && safeEn !== null) return { en: safeEn, zh: safeZh }
  if (safeZh !== null) return { en: safeZh, zh: safeZh }
  if (safeEn !== null) return { en: safeEn }
  return { en: fallback }
}

/**
 * Compute SHA-256 digest of a regular file without loading it into memory.
 * @param filePath - Path to an existing file.
 * @returns Lowercase 64-character SHA-256 hex digest.
 */
async function hashFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath) as AsyncIterable<Buffer>) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

async function verifyNoSymlinksOrHardlinks(
  rootDir: string,
  logger?: PluginMarketLogger,
): Promise<Set<string>> {
  const skippedHardlinks = new Set<string>()
  const rootStat = await lstat(rootDir)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Seed directory must be a real directory, not a symlink.')
  }
  const stack: string[] = [rootDir]
  while (stack.length > 0) {
    const current = stack.pop() as string
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = join(current, entry.name)
      if (!isContainedPath(rootDir, fullPath)) {
        throw new Error('Seed path escapes root directory: ' + entry.name)
      }
      const info = await lstat(fullPath)
      if (info.isSymbolicLink()) {
        throw new Error('Seed directory must not contain symlinks: ' + fullPath)
      }
      if (info.isDirectory()) {
        stack.push(fullPath)
      } else if (info.isFile()) {
        if (info.nlink > 1) {
          logger?.warn?.('plugin_market.seed.hardlink_skipped', { fullPath, nlink: info.nlink })
          skippedHardlinks.add(fullPath)
        }
      } else {
        logger?.warn?.('plugin_market.seed.special_file_skipped', { fullPath })
        skippedHardlinks.add(fullPath)
      }
    }
  }
  return skippedHardlinks
}

async function collectFilesBySuffix(rootDir: string, suffix: string): Promise<string[]> {
  const matched: string[] = []
  const stack: string[] = [rootDir]
  while (stack.length > 0) {
    const current = stack.pop() as string
    const entries = await readdir(current, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const fullPath = join(current, entry.name)
      const info = await lstat(fullPath).catch(() => undefined)
      if (info === undefined || info.isSymbolicLink()) continue
      if (info.isDirectory()) stack.push(fullPath)
      else if (info.isFile() && entry.name.toLowerCase().endsWith(suffix)) matched.push(fullPath)
    }
  }
  return matched.sort((a, b) => a.localeCompare(b))
}

/** Owns enterprise plugin market storage, read-only npm registry generation, seed sync, and chunked uploads. */
export class PluginMarketService {
  private readonly rootDir: string
  private readonly seedDir: string
  private readonly configuredPublicOrigin: string | undefined
  private readonly supportedKernels: readonly string[]
  private readonly maxPackageBytes: number
  private readonly maxChunkBytes: number
  private readonly uploadTtlMs: number
  private activePartWrites = 0
  private readonly uploadLocks = new Map<string, Promise<void>>()

  /**
   * @param db - Open enterprise SQLite database migrated to schema v9.
   * @param config - Storage root, optional seed directory, limits, and compatibility settings.
   * @param now - Clock returning Unix milliseconds.
   * @param logger - Optional logger for seed sync and cleanup warnings.
   */
  constructor(
    private readonly db: DatabaseSync,
    config: PluginMarketServiceConfig,
    private readonly now: () => number,
    private readonly logger?: PluginMarketLogger,
  ) {
    this.rootDir = resolve(config.dir)
    this.seedDir = resolve(config.seedDir ?? process.env['DSH_PLUGIN_SEED_DIR'] ?? DEFAULT_PLUGIN_SEED_DIR)
    this.configuredPublicOrigin = config.publicOrigin === undefined
      ? undefined
      : parseConfiguredPublicOrigin(config.publicOrigin)
    this.supportedKernels = config.supportedKernels ?? DEFAULT_SUPPORTED_KERNELS
    this.maxPackageBytes = config.maxPackageBytes ?? PLUGIN_MARKET_MAX_PACKAGE_BYTES
    this.maxChunkBytes = config.maxChunkBytes ?? PLUGIN_MARKET_MAX_CHUNK_BYTES
    this.uploadTtlMs = config.uploadTtlMs ?? PLUGIN_MARKET_UPLOAD_TTL_MS
  }

  private resolveStoredPath(relPath: string): string {
    const target = resolve(this.rootDir, relPath)
    if (!isContainedPath(this.rootDir, target)) {
      throw new Error('Resolved plugin market path escapes storage root: ' + relPath)
    }
    return target
  }

  private npmRelpath(packageName: string, filename: string): string {
    return 'npm/' + encodeFsKey(packageName) + '/' + filename
  }

  private skillRelpath(sha256: string): string {
    return 'skills/' + sha256 + '.tar.gz'
  }

  private detailDirRelpath(packageName: string, version: string): string {
    return 'details/' + encodeFsKey(packageName) + '/' + version
  }

  private async ensureStorageDirs(): Promise<void> {
    for (const sub of ['npm', 'skills', 'details', '.tmp']) {
      await mkdir(join(this.rootDir, sub), { recursive: true, mode: 0o700 })
    }
  }

  private async withUploadLock<T>(uploadId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.uploadLocks.get(uploadId)
    const current = Promise.withResolvers<void>()
    this.uploadLocks.set(uploadId, current.promise)
    if (previous !== undefined) await previous
    try {
      return await operation()
    } finally {
      current.resolve()
      if (this.uploadLocks.get(uploadId) === current.promise) this.uploadLocks.delete(uploadId)
    }
  }

  private async truncateTemporary(tempPath: string, length: number): Promise<void> {
    const handle = await open(tempPath, 'r+')
    try {
      await handle.truncate(length)
    } finally {
      await handle.close()
    }
  }

  /**
   * Remove expired upload sessions and orphan `.part` files left in `.tmp/`.
   * @returns Number of expired upload sessions removed.
   */
  async cleanupExpiredUploads(): Promise<number> {
    const expired = listExpiredPluginUploads(this.db, this.now())
    for (const upload of expired) {
      await rm(this.resolveStoredPath(upload.tempRelpath), { force: true }).catch(() => undefined)
      deletePluginUpload(this.db, upload.uploadId)
    }
    const tmpDir = join(this.rootDir, '.tmp')
    const entries = await readdir(tmpDir, { withFileTypes: true }).catch(() => [])
    const staleCutoff = this.now() - this.uploadTtlMs
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.part')) continue
      const uploadId = entry.name.slice(0, -'.part'.length)
      if (findPluginUpload(this.db, uploadId) !== undefined) continue
      const fullPath = join(tmpDir, entry.name)
      const info = await lstat(fullPath).catch(() => undefined)
      if (info !== undefined && !info.isSymbolicLink() && info.mtimeMs <= staleCutoff) {
        await rm(fullPath, { force: true }).catch(() => undefined)
      }
    }
    return expired.length
  }

  private async expireUploadIfDue(upload: PluginMarketUploadRow): Promise<boolean> {
    if (upload.expiresAt > this.now()) return false
    await rm(this.resolveStoredPath(upload.tempRelpath), { force: true }).catch(() => undefined)
    deletePluginUpload(this.db, upload.uploadId)
    return true
  }

  /**
   * Write extracted README/locale JSON files and safely referenced image assets to `details/`.
   * @param packageName - Exact npm package name.
   * @param version - Exact version string.
   * @param detail - Extracted detail payload from archive inspection.
   * @returns Relative path to the stored `detail.json`, or null when no README/locale files exist.
   */
  private async persistDetailFiles(
    packageName: string, version: string, detail: ExtractedPackageDetail,
  ): Promise<PersistedDetailFilesResult | null> {
    const fileKeys = Object.keys(detail.files)
    if (fileKeys.length === 0 && detail.assets.size === 0) return null
    const baseRel = this.detailDirRelpath(packageName, version)
    const baseAbs = this.resolveStoredPath(baseRel)
    const createdDir = (await lstat(baseAbs).catch(() => undefined)) === undefined
    const createdFiles: string[] = []
    await mkdir(baseAbs, { recursive: true, mode: 0o700 })
    const savedAssets: string[] = []
    for (const [assetRel, buffer] of detail.assets) {
      const safeRel = normalizeSafeRelativePath(assetRel)
      if (safeRel === undefined || imageMimeForPath(safeRel) === undefined) continue
      const assetAbs = resolve(baseAbs, 'assets', safeRel)
      if (!isContainedPath(join(baseAbs, 'assets'), assetAbs)) continue
      const existed = (await lstat(assetAbs).catch(() => undefined)) !== undefined
      await mkdir(dirname(assetAbs), { recursive: true, mode: 0o700 })
      const tempAsset = assetAbs + '.' + randomBytes(8).toString('hex') + '.tmp'
      await writeFile(tempAsset, buffer, { mode: 0o600 })
      await rename(tempAsset, assetAbs)
      if (!existed) createdFiles.push(assetAbs)
      savedAssets.push(safeRel)
    }
    savedAssets.sort((a, b) => a.localeCompare(b))
    const sanitizedFiles: Record<string, string> = {}
    for (const [key, value] of Object.entries(detail.files)) {
      sanitizedFiles[key] = /\.(?:md|markdown)$|(?:^|[\\/])readme$/iu.test(key)
        ? sanitizeExternalMarkdownImages(value)
        : value
    }
    const doc: PackageDetailDocument = {
      packageName,
      version,
      defaultReadme: detail.defaultReadme,
      files: sanitizedFiles,
      assets: savedAssets,
    }
    const detailRel = baseRel + '/detail.json'
    const detailAbs = this.resolveStoredPath(detailRel)
    const detailExisted = (await lstat(detailAbs).catch(() => undefined)) !== undefined
    const tempJson = detailAbs + '.' + randomBytes(8).toString('hex') + '.tmp'
    await writeFile(tempJson, JSON.stringify(doc), { encoding: 'utf8', mode: 0o600 })
    await rename(tempJson, detailAbs)
    if (!detailExisted) createdFiles.push(detailAbs)
    return { detailRel, baseAbs, createdDir, createdFiles }
  }

  private async rollbackPersistedFiles(
    tarballRelpath: string,
    tarballState: 'written' | 'exists',
    persistedDetail: PersistedDetailFilesResult | null,
  ): Promise<void> {
    if (tarballState === 'written') {
      await rm(this.resolveStoredPath(tarballRelpath), { force: true }).catch(() => undefined)
    }
    if (persistedDetail !== null) {
      if (persistedDetail.createdDir) {
        await rm(persistedDetail.baseAbs, { recursive: true, force: true }).catch(() => undefined)
      } else {
        for (const filePath of persistedDetail.createdFiles) {
          await rm(filePath, { force: true }).catch(() => undefined)
        }
      }
    }
  }

  private async writeImmutableFile(sourcePath: string, relpath: string, expectedSha256: string): Promise<'written' | 'exists' | 'conflict'> {
    const destination = this.resolveStoredPath(relpath)
    const existingInfo = await lstat(destination).catch(() => undefined)
    if (existingInfo !== undefined) {
      if (existingInfo.isSymbolicLink() || !existingInfo.isFile()) return 'conflict'
      const existingSha = await hashFileSha256(destination)
      return existingSha === expectedSha256 ? 'exists' : 'conflict'
    }
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
    const tempPath = destination + '.' + randomBytes(8).toString('hex') + '.tmp'
    try {
      await copyFile(sourcePath, tempPath)
      const handle = await open(tempPath, 'r+')
      try {
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(tempPath, destination)
      return 'written'
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined)
      throw error
    }
  }

  private async moveImmutableFile(tempSourcePath: string, relpath: string, expectedSha256: string): Promise<'written' | 'exists' | 'conflict'> {
    const destination = this.resolveStoredPath(relpath)
    const existingInfo = await lstat(destination).catch(() => undefined)
    if (existingInfo !== undefined) {
      if (existingInfo.isSymbolicLink() || !existingInfo.isFile()) return 'conflict'
      const existingSha = await hashFileSha256(destination)
      if (existingSha === expectedSha256) {
        await rm(tempSourcePath, { force: true }).catch(() => undefined)
        return 'exists'
      }
      return 'conflict'
    }
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
    const syncHandle = await open(tempSourcePath, 'r+')
    try {
      await syncHandle.sync()
    } finally {
      await syncHandle.close()
    }
    await rename(tempSourcePath, destination)
    return 'written'
  }

  /**
   * Check whether a plugin's external `dependencies` and their transitive `dependencies` are satisfied
   * by tarballs already present in `/npm/`, using a cycle-safe BFS traversal.
   * Skips host built-ins (`@deepseek-ai/cordis`, `@deepseek-ai/dsh-*` except `schemastery`/`cosmokit`) and `peerDependencies`.
   * @param dependencies - Dependency map from `package.json`.
   * @returns Missing or unsatisfied dependency entries.
   */
  findMissingDependencies(dependencies: Readonly<Record<string, string>>): MissingDependencyDetail[] {
    const missing: MissingDependencyDetail[] = []
    const missingSeen = new Set<string>()
    const visitedQueries = new Set<string>()
    const visitedPackages = new Set<string>()
    const queue: Array<{ readonly name: string; readonly range: string }> = Object.entries(dependencies)
      .map(([name, range]) => ({ name, range }))

    const recordMissing = (name: string, range: string): void => {
      const key = name + '\0' + range
      if (missingSeen.has(key)) return
      missingSeen.add(key)
      missing.push({ name, range })
    }

    let head = 0
    while (head < queue.length) {
      const current = queue[head]
      head += 1
      if (current === undefined) continue
      const depName = current.name
      if (isHostBuiltinDependency(depName)) continue
      const range = current.range.trim()
      if (range === '' || range.startsWith('workspace:')) continue
      if (UNSUPPORTED_OFFLINE_DEP_PROTOCOL_PATTERN.test(range)) {
        recordMissing(depName, range)
        continue
      }

      const queryKey = depName + '\0' + range
      if (visitedQueries.has(queryKey)) continue
      visitedQueries.add(queryKey)

      const validRange = semver.validRange(range, { includePrerelease: true })
      if (validRange === null) {
        recordMissing(depName, range)
        continue
      }
      const available = listNpmTarballsByPackage(this.db, depName)
      if (available.length === 0) {
        recordMissing(depName, range)
        continue
      }
      const chosen = available.find(row => satisfiesMarketVersion(row.version, range))
      if (chosen === undefined) {
        recordMissing(depName, range)
        continue
      }

      const pkgKey = depName + '@' + chosen.version
      if (visitedPackages.has(pkgKey)) continue
      visitedPackages.add(pkgKey)

      let parsedManifest: unknown
      try {
        parsedManifest = JSON.parse(chosen.packageJsonRaw)
      } catch {
        continue
      }
      if (!isPlainRecord(parsedManifest) || !isPlainRecord(parsedManifest['dependencies'])) continue
      for (const [childName, childRange] of Object.entries(parsedManifest['dependencies'])) {
        if (typeof childRange === 'string') {
          queue.push({ name: childName, range: childRange })
        }
      }
    }

    return missing.sort((a, b) => a.name.localeCompare(b.name) || a.range.localeCompare(b.range))
  }

  /**
   * Evaluate a plugin's optional `engines.dsh` range against supported enterprise kernel versions.
   * @param enginesDsh - Raw `engines.dsh` SemVer range or null.
   * @returns Advisory compatibility assessment.
   */
  checkKernelCompatibility(enginesDsh: string | null): KernelCompatibilityInfo {
    if (enginesDsh === null || enginesDsh.trim() === '') {
      return {
        compatible: true,
        enginesDsh: null,
        supportedKernels: [...this.supportedKernels],
        message: '未声明 engines.dsh，默认允许安装并建议在测试环境核验兼容性。',
      }
    }
    const trimmed = enginesDsh.trim()
    const validRange = semver.validRange(trimmed, { includePrerelease: true })
    if (validRange === null) {
      return {
        compatible: false,
        enginesDsh: trimmed,
        supportedKernels: [...this.supportedKernels],
        message: 'engines.dsh 范围格式无法解析（' + trimmed + '），请管理员确认兼容性。',
      }
    }
    const matched = this.supportedKernels.filter(ver => semver.satisfies(ver, validRange, { includePrerelease: true }))
    if (matched.length > 0) {
      return {
        compatible: true,
        enginesDsh: trimmed,
        supportedKernels: [...this.supportedKernels],
        message: '兼容当前支持的内核版本：' + matched.join('、'),
      }
    }
    return {
      compatible: false,
      enginesDsh: trimmed,
      supportedKernels: [...this.supportedKernels],
      message: '声明的 engines.dsh（' + trimmed + '）不匹配当前支持的内核版本（' + this.supportedKernels.join('、') + '）。',
    }
  }

  private async loadSeedTemplates(seedRoot: string): Promise<{
    readonly plugins: ReadonlyMap<string, SeedPluginTemplate>
    readonly skills: readonly SeedSkillEntry[]
  }> {
    const plugins = new Map<string, SeedPluginTemplate>()
    const skills: SeedSkillEntry[] = []

    const indexPath = join(seedRoot, 'index.template.json')
    const indexRaw = await readFile(indexPath, 'utf8').catch(() => undefined)
    if (indexRaw !== undefined) {
      try {
        const parsed: unknown = JSON.parse(indexRaw)
        if (isPlainRecord(parsed) && Array.isArray(parsed['plugins'])) {
          for (const entry of parsed['plugins']) {
            if (!isPlainRecord(entry) || !isValidNpmPackageName(entry['name'])) continue
            const title = extractLocalized(entry['title'])
            const description = extractLocalized(entry['description'])
            const metadata = isPlainRecord(entry['metadata']) ? entry['metadata'] : {}
            const category = typeof metadata['category'] === 'string' && metadata['category'].trim() !== ''
              ? metadata['category'].trim()
              : 'tools'
            const labels = parseStringArrayInput(metadata['labels']) ?? []
            const keywords = parseStringArrayInput(metadata['keywords']) ?? []
            const versionTimestamps = new Map<string, number>()
            if (Array.isArray(entry['versions'])) {
              for (const ver of entry['versions']) {
                if (isPlainRecord(ver) && typeof ver['version'] === 'string' && typeof ver['publishTimestamp'] === 'number') {
                  versionTimestamps.set(ver['version'], ver['publishTimestamp'])
                }
              }
            }
            plugins.set(entry['name'], {
              titleZh: title.zh,
              titleEn: title.en,
              descriptionZh: description.zh,
              descriptionEn: description.en,
              category,
              labels,
              keywords,
              author: extractAuthor(entry['author']),
              homepage: typeof entry['homepage'] === 'string' && entry['homepage'].trim() !== '' ? entry['homepage'].trim() : null,
              repositoryUrl: extractRepositoryUrl(entry['repository']),
              icon: typeof entry['icon'] === 'string' && entry['icon'].trim() !== '' ? entry['icon'].trim() : null,
              recommended: labels.includes('recommended'),
              versionTimestamps,
            })
          }
        }
      } catch (error) {
        this.logger?.warn?.('Failed to parse seed index.template.json', error)
      }
    }

    const skillsPath = join(seedRoot, 'skills.json')
    const skillsRaw = await readFile(skillsPath, 'utf8').catch(() => undefined)
    if (skillsRaw !== undefined) {
      try {
        const parsed: unknown = JSON.parse(skillsRaw)
        if (isPlainRecord(parsed) && Array.isArray(parsed['skills'])) {
          for (const entry of parsed['skills']) {
            if (!isPlainRecord(entry) || !isValidSkillSlug(entry['name'])) continue
            const versions = Array.isArray(entry['versions']) ? entry['versions'] : []
            const sortedVersions = versions
              .filter(isPlainRecord)
              .filter(v => typeof v['version'] === 'string' && typeof v['sha256'] === 'string' && HEX_SHA256_PATTERN.test(v['sha256']))
              .sort((a, b) => compareWarehouseVersions(a['version'] as string, b['version'] as string))
            const chosen = sortedVersions.find(v => !isMarketPrerelease(v['version'] as string)) ?? sortedVersions[0]
            if (chosen === undefined) continue
            const warehouse = isPlainRecord(chosen['warehouse']) ? chosen['warehouse'] : {}
            const archs = Array.isArray(warehouse['architectures'])
              ? warehouse['architectures'].filter((a): a is string => a === 'amd64' || a === 'arm64')
              : []
            const tags = parseStringArrayInput(entry['tags']) ?? []
            const title = extractLocalized(entry['title'])
            const description = extractLocalized(entry['description'])
            skills.push({
              skillName: entry['name'],
              version: chosen['version'] as string,
              titleZh: title.zh,
              titleEn: title.en,
              descriptionZh: description.zh,
              descriptionEn: description.en,
              category: typeof entry['category'] === 'string' && entry['category'].trim() !== '' ? entry['category'].trim() : 'tools',
              tags,
              architectures: archs.length > 0 ? archs : ['amd64'],
              runtimeCondition: typeof warehouse['runtimeCondition'] === 'string' ? warehouse['runtimeCondition'] : 'local',
              prerequisites: typeof warehouse['requirements'] === 'string' ? warehouse['requirements'] : null,
              sha256: chosen['sha256'] as string,
              sizeBytes: typeof chosen['bytes'] === 'number' && Number.isSafeInteger(chosen['bytes']) ? chosen['bytes'] : 0,
              recommended: entry['recommended'] === true || tags.includes('recommended'),
            })
          }
        }
      } catch (error) {
        this.logger?.warn?.('Failed to parse seed skills.json', error)
      }
    }

    return { plugins, skills }
  }

  private async ingestSeedTarball(
    tarballPath: string,
    pluginTemplates: ReadonlyMap<string, SeedPluginTemplate>,
    currentTime: number,
  ): Promise<'plugin' | 'dependency' | 'skipped'> {
    const inspected = await inspectNpmTarballFile(tarballPath)
    const template = pluginTemplates.get(inspected.name)
    const isPlugin = template !== undefined
    const filename = sanitizeTarballFilename(tarballPath) ?? defaultTarballFilename(inspected.name, inspected.version)
    const relpath = this.npmRelpath(inspected.name, filename)
    const existingTarball = findNpmTarball(this.db, inspected.name, inspected.version)

    if (existingTarball !== undefined) {
      if (existingTarball.sha256 !== inspected.sha256) {
        throw new Error('Existing seed tarball SHA-256 mismatch for ' + inspected.name + '@' + inspected.version)
      }
      if (!isPlugin) {
        return 'skipped'
      }
      if (existingTarball.role !== 'plugin') {
        updateNpmTarballRole(this.db, inspected.name, inspected.version, 'plugin', currentTime)
      }
      if (findPluginVersion(this.db, inspected.name, inspected.version) !== undefined) {
        // Keep admin overrides untouched on already-imported versions.
        return 'skipped'
      }
    }

    const writeState = await this.writeImmutableFile(tarballPath, relpath, inspected.sha256)
    if (writeState === 'conflict') {
      throw new Error('Disk tarball SHA-256 conflict for ' + inspected.name + '@' + inspected.version)
    }

    const publishTimestamp = normalizePublishTimestampMs(
      template?.versionTimestamps.get(inspected.version),
      currentTime,
    )
    let persistedDetail: PersistedDetailFilesResult | null = null

    try {
      persistedDetail = isPlugin
        ? await this.persistDetailFiles(inspected.name, inspected.version, inspected.detail)
        : null
      const detailRel = persistedDetail?.detailRel ?? null
      runPluginMarketTransaction(this.db, () => {
        if (existingTarball === undefined) {
          insertNpmTarball(this.db, {
            packageName: inspected.name,
            version: inspected.version,
            role: isPlugin ? 'plugin' : 'dependency',
            tarballFilename: filename,
            tarballRelpath: relpath,
            sizeBytes: inspected.compressedBytes,
            sha256: inspected.sha256,
            shasum: inspected.shasum,
            integrity: inspected.integrity,
            packageJsonRaw: inspected.packageJsonRaw,
            publishTimestamp,
            sourceOrigin: 'seed',
            createdAt: currentTime,
            updatedAt: currentTime,
          })
        }

        if (!isPlugin) return

        const existingPkg = findPluginPackage(this.db, inspected.name)
        const defaults = extractDshPluginDefaults(inspected.manifest)
        if (existingPkg === undefined) {
          insertPluginPackage(this.db, {
            packageName: inspected.name,
            titleZh: template.titleZh ?? defaults.titleZh ?? inspected.name,
            titleEn: template.titleEn ?? defaults.titleEn ?? inspected.name,
            descriptionZh: template.descriptionZh ?? defaults.descriptionZh,
            descriptionEn: template.descriptionEn ?? defaults.descriptionEn,
            category: template.category || defaults.category,
            labelsJson: JSON.stringify(template.labels),
            keywordsJson: JSON.stringify(template.keywords.length > 0 ? template.keywords : defaults.keywords),
            author: template.author ?? extractAuthor(inspected.manifest['author']),
            homepage: template.homepage ?? (typeof inspected.manifest['homepage'] === 'string' ? inspected.manifest['homepage'] : null),
            repositoryUrl: template.repositoryUrl ?? extractRepositoryUrl(inspected.manifest['repository']),
            icon: template.icon,
            status: 'published',
            recommended: template.recommended ? 1 : 0,
            adminOverrideStatus: 0,
            adminOverrideMeta: 0,
            adminOverrideRecommended: 0,
            sourceOrigin: 'seed',
            createdAt: currentTime,
            updatedAt: currentTime,
          })
        } else {
        // Strictly honor admin_override_* flags during idempotent seed merges.
          updatePluginPackage(this.db, inspected.name, {
            ...(existingPkg.adminOverrideMeta === 1 ? {} : {
              titleZh: existingPkg.titleZh ?? template.titleZh ?? defaults.titleZh ?? inspected.name,
              titleEn: existingPkg.titleEn ?? template.titleEn ?? defaults.titleEn ?? inspected.name,
              descriptionZh: existingPkg.descriptionZh ?? template.descriptionZh ?? defaults.descriptionZh,
              descriptionEn: existingPkg.descriptionEn ?? template.descriptionEn ?? defaults.descriptionEn,
              category: template.category || existingPkg.category,
              labelsJson: JSON.stringify(template.labels),
              keywordsJson: JSON.stringify(template.keywords.length > 0 ? template.keywords : defaults.keywords),
            }),
            ...(existingPkg.adminOverrideRecommended === 1 ? {} : {
              recommended: template.recommended ? 1 : existingPkg.recommended,
            }),
            updatedAt: currentTime,
          })
        }

        const existingVersion = findPluginVersion(this.db, inspected.name, inspected.version)
        if (existingVersion === undefined) {
          insertPluginVersion(this.db, {
            packageName: inspected.name,
            version: inspected.version,
            tarballFilename: filename,
            tarballRelpath: relpath,
            sizeBytes: inspected.compressedBytes,
            sha256: inspected.sha256,
            shasum: inspected.shasum,
            integrity: inspected.integrity,
            enginesDsh: inspected.enginesDsh,
            enginesNode: inspected.enginesNode,
            dependenciesJson: JSON.stringify(inspected.dependencies),
            peerDependenciesJson: JSON.stringify(inspected.peerDependencies),
            publishTimestamp,
            status: 'published',
            adminOverrideStatus: 0,
            hasDetail: detailRel === null ? 0 : 1,
            detailRelpath: detailRel,
            sourceOrigin: 'seed',
            createdAt: currentTime,
            updatedAt: currentTime,
          })
        } else if (existingVersion.hasDetail === 0 && detailRel !== null) {
          updatePluginVersionDetail(this.db, inspected.name, inspected.version, detailRel, currentTime)
        }
      })
    } catch (error) {
      await this.rollbackPersistedFiles(relpath, writeState, persistedDetail)
      throw error
    }

    return isPlugin ? 'plugin' : 'dependency'
  }

  private async loadSeedManifest(seedRoot: string): Promise<Map<string, SeedManifestEntry> | 'invalid' | undefined> {
    const manifestPath = join(seedRoot, 'SEED_MANIFEST.json')
    const info = await lstat(manifestPath).catch(() => undefined)
    if (info === undefined) return undefined
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_SEED_MANIFEST_BYTES) {
      this.logger?.warn?.('plugin_market.seed.manifest_invalid', { manifestPath, reason: 'invalid_file_or_size' })
      return 'invalid'
    }
    try {
      const parsed: unknown = JSON.parse(await readFile(manifestPath, 'utf8'))
      if (!isPlainRecord(parsed) || parsed['schema'] !== 1 || !Array.isArray(parsed['files'])) {
        this.logger?.warn?.('plugin_market.seed.manifest_invalid', { manifestPath, reason: 'schema_mismatch' })
        return 'invalid'
      }
      const entries = new Map<string, SeedManifestEntry>()
      for (const item of parsed['files']) {
        if (!isPlainRecord(item)) continue
        const rel = typeof item['path'] === 'string' ? item['path'].replaceAll('\\', '/') : ''
        const sha = typeof item['sha256'] === 'string' ? item['sha256'].toLowerCase() : ''
        const sizeBytes = item['sizeBytes']
        if (!isSafeSeedRelativePath(rel) || !HEX_SHA256_PATTERN.test(sha)
            || typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
          this.logger?.warn?.('plugin_market.seed.manifest_entry_invalid', { manifestPath, entry: item['path'] })
          return 'invalid'
        }
        entries.set(rel, { path: rel, sha256: sha, sizeBytes })
      }
      return entries
    } catch (error) {
      this.logger?.warn?.('plugin_market.seed.manifest_parse_failed', { manifestPath, error })
      return 'invalid'
    }
  }

  private async verifySeedFileAgainstManifest(
    seedRoot: string,
    filePath: string,
    manifest: ReadonlyMap<string, SeedManifestEntry> | undefined,
  ): Promise<boolean> {
    if (manifest === undefined) return true
    const rel = relative(seedRoot, filePath).replaceAll(sep, '/')
    const entry = manifest.get(rel)
    if (entry === undefined) {
      this.logger?.warn?.('plugin_market.seed.unlisted_file_skipped', { filePath, rel })
      return false
    }
    const actualSha = await hashFileSha256(filePath)
    if (actualSha !== entry.sha256) {
      this.logger?.warn?.('plugin_market.seed.manifest_sha_mismatch', {
        filePath, rel, expectedSha256: entry.sha256, actualSha256: actualSha,
      })
      return false
    }
    return true
  }

  private async extractSeedBundleTarballs(bundlePath: string, extractDir: string): Promise<string[]> {
    const extracted: string[] = []
    const writeDone: Promise<void>[] = []
    const openStreams = new Set<{ readonly pass: PassThrough; readonly outStream: ReturnType<typeof createWriteStream> }>()
    await mkdir(extractDir, { recursive: true, mode: 0o700 })
    let counter = 0
    let activeWrites = 0
    let concurrencyPaused = false
    let activeControls: TarStreamControls | undefined
    const maybeResumeConcurrency = (): void => {
      if (concurrencyPaused && activeWrites < MAX_CONCURRENT_EXTRACT_WRITES) {
        concurrencyPaused = false
        activeControls?.resume()
      }
    }
    try {
      await streamTarEntries(bundlePath, {}, (entry, controls) => {
        if (entry.type !== 'file' || !entry.name.toLowerCase().endsWith('.tgz')) return
        activeControls = controls
        counter += 1
        const outPath = join(extractDir, String(counter) + '-' + (posix.basename(entry.name) || 'pkg.tgz'))
        const pass = new PassThrough()
        const outStream = createWriteStream(outPath, { mode: 0o600 })
        const handle = { pass, outStream }
        openStreams.add(handle)
        activeWrites += 1
        if (activeWrites >= MAX_CONCURRENT_EXTRACT_WRITES && !concurrencyPaused) {
          concurrencyPaused = true
          controls.pause()
        }
        const finished = pipeline(pass, outStream)
        writeDone.push(finished)
        let failed = false
        let paused = false
        const releasePause = (): void => {
          if (paused) {
            paused = false
            controls.resume()
          }
        }
        finished
          .catch(() => {
            failed = true
            releasePause()
          })
          .finally(() => {
            openStreams.delete(handle)
            activeWrites -= 1
            releasePause()
            maybeResumeConcurrency()
          })
        extracted.push(outPath)
        return {
          onChunk: (chunk) => {
            if (failed) return
            if (!pass.write(chunk) && !paused) {
              paused = true
              controls.pause()
              pass.once('drain', releasePause)
            }
          },
          onEnd: () => {
            releasePause()
            pass.end()
          },
        }
      })
      await Promise.all(writeDone)
      return extracted
    } catch (error) {
      for (const { pass, outStream } of openStreams) {
        pass.destroy()
        outStream.destroy()
      }
      await Promise.allSettled(writeDone)
      throw error
    } finally {
      if (openStreams.size > 0) {
        for (const { pass, outStream } of openStreams) {
          pass.destroy()
          outStream.destroy()
        }
        await Promise.allSettled(writeDone)
      }
    }
  }

  /**
   * Perform idempotent startup seed synchronization from `seedDir` (or `DSH_PLUGIN_SEED_DIR`).
   * Rejects symlinks, hardlinks, and path traversal; preserves existing tarball bytes and honors all
   * `admin_override_*` flags on previously imported plugins and skills.
   * @param overrideSeedDir - Optional explicit directory overriding the configured seed dir.
   * @returns Counts of imported, skipped, and failed seed items.
   */
  async syncSeedOnStartup(overrideSeedDir?: string): Promise<SeedSyncSummary> {
    await this.ensureStorageDirs()
    const seedRoot = resolve(overrideSeedDir ?? this.seedDir)
    const dirInfo = await lstat(seedRoot).catch(() => undefined)
    if (dirInfo === undefined) {
      this.logger?.info?.('plugin_market.seed.skipped', { seedDir: seedRoot, reason: 'missing' })
      return {
        skipped: true, reason: 'missing',
        pluginsImported: 0, dependenciesImported: 0, skillsImported: 0, existingSkipped: 0, failed: 0,
      }
    }
    const entries = await readdir(seedRoot).catch(() => [])
    if (entries.length === 0) {
      this.logger?.info?.('plugin_market.seed.skipped', { seedDir: seedRoot, reason: 'empty' })
      return {
        skipped: true, reason: 'empty',
        pluginsImported: 0, dependenciesImported: 0, skillsImported: 0, existingSkipped: 0, failed: 0,
      }
    }

    const skippedHardlinks = await verifyNoSymlinksOrHardlinks(seedRoot, this.logger)
    const manifestResult = await this.loadSeedManifest(seedRoot)
    if (manifestResult === 'invalid') {
      return {
        skipped: true, reason: 'invalid_manifest',
        pluginsImported: 0, dependenciesImported: 0, skillsImported: 0, existingSkipped: 0, failed: 0,
      }
    }
    const manifest = manifestResult
    const currentTime = this.now()
    const templates = await this.loadSeedTemplates(seedRoot)

    let pluginsImported = 0
    let dependenciesImported = 0
    let skillsImported = 0
    let existingSkipped = 0
    let failed = 0

    const unpackedNpmDir = join(seedRoot, 'npm')
    const hasUnpackedNpm = (await lstat(unpackedNpmDir).catch(() => undefined))?.isDirectory() === true
    let tempExtractDir: string | undefined
    let tarballPaths: string[] = []
    let extractedFromBundle = false

    try {
      if (hasUnpackedNpm) {
        tarballPaths = await collectFilesBySuffix(unpackedNpmDir, '.tgz')
      } else {
        const bundleCandidate = [
          join(seedRoot, 'seed', 'registry-storage.tar.gz'),
          join(seedRoot, 'registry-storage.tar.gz'),
        ]
        for (const candidate of bundleCandidate) {
          const info = await lstat(candidate).catch(() => undefined)
          if (info !== undefined && info.isFile()) {
            if (skippedHardlinks.has(candidate)) {
              failed += 1
              break
            }
            if (!(await this.verifySeedFileAgainstManifest(seedRoot, candidate, manifest))) {
              failed += 1
              break
            }
            tempExtractDir = join(this.rootDir, '.tmp', 'seed-extract-' + randomBytes(8).toString('hex'))
            try {
              tarballPaths = await this.extractSeedBundleTarballs(candidate, tempExtractDir)
              extractedFromBundle = true
            } catch (error) {
              failed += 1
              this.logger?.warn?.('plugin_market.seed.bundle_extract_failed', { bundlePath: candidate, error })
            }
            break
          }
        }
      }

      for (const tarballPath of tarballPaths) {
        if (skippedHardlinks.has(tarballPath)) {
          failed += 1
          continue
        }
        if (!extractedFromBundle && !(await this.verifySeedFileAgainstManifest(seedRoot, tarballPath, manifest))) {
          failed += 1
          continue
        }
        try {
          const outcome = await this.ingestSeedTarball(tarballPath, templates.plugins, currentTime)
          if (outcome === 'plugin') pluginsImported += 1
          else if (outcome === 'dependency') dependenciesImported += 1
          else existingSkipped += 1
        } catch (error) {
          failed += 1
          this.logger?.warn?.('plugin_market.seed.tarball_failed', { tarballPath, error })
        }
      }
    } finally {
      if (tempExtractDir !== undefined) {
        await rm(tempExtractDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }

    // Ingest standalone skill archives referenced by skills.json or present under skills/.
    const skillDirs = [join(seedRoot, 'skills', 'packages'), join(seedRoot, 'skills')]
    const skillTemplateBySha = new Map<string, SeedSkillEntry>()
    for (const item of templates.skills) {
      skillTemplateBySha.set(item.sha256, item)
    }
    const seenSkillFiles = new Set<string>()
    for (const dir of skillDirs) {
      const files = await collectFilesBySuffix(dir, '.tar.gz')
      for (const filePath of files) {
        if (seenSkillFiles.has(filePath)) continue
        seenSkillFiles.add(filePath)
        if (skippedHardlinks.has(filePath)) {
          failed += 1
          continue
        }
        if (!(await this.verifySeedFileAgainstManifest(seedRoot, filePath, manifest))) {
          failed += 1
          continue
        }
        try {
          const inspected = await inspectSkillArchiveFile(filePath)
          const meta = skillTemplateBySha.get(inspected.sha256)
          const relpath = this.skillRelpath(inspected.sha256)
          const existingSkill = findPluginSkill(this.db, inspected.skillName)
          const seedVersion = meta?.version ?? inspected.version
          if (existingSkill !== undefined) {
            if (existingSkill.tarballSha256 === inspected.sha256) {
              existingSkipped += 1
              continue
            }
            if (existingSkill.sourceOrigin === 'upload') {
              existingSkipped += 1
              continue
            }
            // compareWarehouseVersions returns negative when the first argument is strictly newer.
            if (compareWarehouseVersions(seedVersion, existingSkill.version) >= 0) {
              existingSkipped += 1
              continue
            }
          }
          const writeState = await this.writeImmutableFile(filePath, relpath, inspected.sha256)
          if (writeState === 'conflict') {
            throw new Error('Disk skill archive SHA-256 conflict for ' + inspected.sha256)
          }
          runPluginMarketTransaction(this.db, () => {
            if (existingSkill === undefined) {
              insertPluginSkill(this.db, {
                skillName: inspected.skillName,
                version: seedVersion,
                titleZh: meta?.titleZh ?? inspected.titleZh,
                titleEn: meta?.titleEn ?? inspected.titleEn,
                descriptionZh: meta?.descriptionZh ?? inspected.descriptionZh,
                descriptionEn: meta?.descriptionEn ?? inspected.descriptionEn,
                category: meta?.category ?? inspected.category,
                tagsJson: JSON.stringify(meta?.tags ?? inspected.tags),
                architecturesJson: JSON.stringify(meta?.architectures ?? inspected.architectures),
                runtimeCondition: meta?.runtimeCondition ?? inspected.runtimeCondition,
                prerequisites: meta?.prerequisites ?? inspected.prerequisites,
                tarballSha256: inspected.sha256,
                tarballRelpath: relpath,
                sizeBytes: inspected.compressedBytes,
                status: 'published',
                recommended: meta?.recommended ? 1 : 0,
                adminOverrideStatus: 0,
                adminOverrideMeta: 0,
                adminOverrideRecommended: 0,
                sourceOrigin: 'seed',
                createdAt: currentTime,
                updatedAt: currentTime,
              })
            } else {
              updatePluginSkillArchive(
                this.db, inspected.skillName, seedVersion,
                inspected.sha256, relpath, inspected.compressedBytes, currentTime, 'seed',
              )
              updatePluginSkill(this.db, inspected.skillName, {
                ...(existingSkill.adminOverrideMeta === 1 ? {} : {
                  titleZh: meta?.titleZh ?? inspected.titleZh,
                  titleEn: meta?.titleEn ?? inspected.titleEn,
                  descriptionZh: meta?.descriptionZh ?? inspected.descriptionZh,
                  descriptionEn: meta?.descriptionEn ?? inspected.descriptionEn,
                  category: meta?.category ?? inspected.category,
                  tagsJson: JSON.stringify(meta?.tags ?? inspected.tags),
                  architecturesJson: JSON.stringify(meta?.architectures ?? inspected.architectures),
                  runtimeCondition: meta?.runtimeCondition ?? inspected.runtimeCondition,
                  prerequisites: meta?.prerequisites ?? inspected.prerequisites,
                }),
                ...(existingSkill.adminOverrideRecommended === 1 ? {} : {
                  recommended: meta?.recommended ? 1 : existingSkill.recommended,
                }),
                updatedAt: currentTime,
              })
            }
          })
          skillsImported += 1
        } catch (error) {
          failed += 1
          this.logger?.warn?.('plugin_market.seed.skill_failed', { filePath, error })
        }
      }
    }

    const summary: SeedSyncSummary = {
      skipped: false, pluginsImported, dependenciesImported, skillsImported, existingSkipped, failed,
    }
    this.logger?.info?.('plugin_market.seed.completed', summary)
    return summary
  }

  private isExposedNpmTarball(row: PluginMarketNpmTarballRow): boolean {
    const pkg = findPluginPackage(this.db, row.packageName)
    if (pkg !== undefined) {
      if (pkg.status !== 'published') return false
      const ver = findPluginVersion(this.db, row.packageName, row.version)
      if (ver !== undefined && ver.status !== 'published') return false
      return row.role === 'plugin' ? ver !== undefined : true
    }
    return row.role !== 'plugin'
  }

  /**
   * Build the npm packument JSON document for `pnpm view` / `pnpm add`.
   * Excludes unpublished plugin packages and unpublished plugin versions.
   * @param packageName - Decoded npm package name.
   * @param requestOrigin - Public origin derived from the incoming request.
   * @returns Serialized JSON body and strong ETag, or undefined when the package is unknown or unpublished.
   */
  getPackument(packageName: string, requestOrigin?: string): CachedJsonPayload | undefined {
    if (!isValidNpmPackageName(packageName)) return undefined
    const rows = listNpmTarballsByPackage(this.db, packageName).filter(row => this.isExposedNpmTarball(row))
    if (rows.length === 0) return undefined
    const origin = normalizeOrigin(this.configuredPublicOrigin ?? requestOrigin ?? 'http://127.0.0.1')
    const encodedPkg = encodeNpmPackageUrlSegment(packageName)
    const versions: Record<string, Record<string, unknown>> = {}
    const time: Record<string, string> = {}
    for (const row of rows) {
      let parsed: Record<string, unknown> = {}
      try {
        const loaded: unknown = JSON.parse(row.packageJsonRaw)
        if (isPlainRecord(loaded)) parsed = loaded
      } catch {
        parsed = {}
      }
      versions[row.version] = {
        ...parsed,
        name: row.packageName,
        version: row.version,
        dist: {
          tarball: origin + '/npm/' + encodedPkg + '/-/' + encodeURIComponent(row.tarballFilename),
          shasum: row.shasum,
          integrity: row.integrity,
        },
      }
      time[row.version] = new Date(row.publishTimestamp).toISOString()
    }
    const latest = pickDefaultStableVersion(rows) as PluginMarketNpmTarballRow
    const oldest = rows[rows.length - 1] as PluginMarketNpmTarballRow
    time['created'] = new Date(oldest.publishTimestamp).toISOString()
    time['modified'] = new Date(latest.updatedAt).toISOString()
    const payload = {
      _id: packageName,
      name: packageName,
      'dist-tags': { latest: latest.version },
      versions,
      time,
    }
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    return { body, etag: '"' + sha256Hex(body) + '"' }
  }

  /**
   * Resolve a validated npm tarball on disk for streaming download.
   * @param packageName - Decoded npm package name.
   * @param filename - Requested tarball filename under `/-/<filename>`.
   * @returns File metadata for streaming, or undefined when absent or unsafe.
   */
  async resolveTarball(packageName: string, filename: string): Promise<ResolvedMarketFile | undefined> {
    if (!isValidNpmPackageName(packageName)) return undefined
    const safeName = sanitizeTarballFilename(filename)
    if (safeName === undefined || safeName !== filename) return undefined
    const row = findNpmTarballByFilename(this.db, packageName, filename)
    if (row === undefined || !this.isExposedNpmTarball(row)) return undefined
    const filePath = this.resolveStoredPath(row.tarballRelpath)
    if (!isContainedPath(join(this.rootDir, 'npm'), filePath)) return undefined
    const info = await lstat(filePath).catch(() => undefined)
    if (info === undefined || info.isSymbolicLink() || !info.isFile()) return undefined
    return {
      path: filePath,
      filename: row.tarballFilename,
      size: info.size,
      mtimeMs: info.mtimeMs,
      sha256: row.sha256,
      contentType: 'application/octet-stream',
    }
  }

  /**
   * Build and self-validate the Format 1 `/plugin-market/index.json` catalog.
   * Includes only published packages containing at least one published version.
   * @param requestOrigin - Public origin derived from the incoming request.
   * @returns Validated JSON bytes and strong SHA-256 ETag.
   */
  buildMarketIndex(requestOrigin?: string): CachedJsonPayload {
    const origin = normalizeOrigin(this.configuredPublicOrigin ?? requestOrigin ?? 'http://127.0.0.1')
    const indexUrl = origin + '/plugin-market/index.json'
    const registryUrl = origin + '/npm/'
    const entries = listPluginPackagesWithVersions(this.db, { status: 'published' }, true)

    const categories: Record<string, { title: { en: string; zh?: string } }> = {}
    for (const [id, title] of Object.entries(DEFAULT_CATEGORIES)) {
      if (FORBIDDEN_RECORD_KEYS.has(id)) continue
      defineOwnRecordEntry(categories, id, { title: { en: title.en, zh: title.zh } })
    }
    const labels: Record<string, { title: { en: string; zh?: string } }> = {}
    for (const [id, title] of Object.entries(DEFAULT_LABELS)) {
      if (FORBIDDEN_RECORD_KEYS.has(id)) continue
      defineOwnRecordEntry(labels, id, { title: { en: title.en, zh: title.zh } })
    }

    const plugins = entries.map(({ pkg, versions }) => {
      const rawCatId = pkg.category.trim()
      const catId = rawCatId === '' || FORBIDDEN_RECORD_KEYS.has(rawCatId) ? 'tools' : rawCatId
      if (!Object.hasOwn(categories, catId)) {
        defineOwnRecordEntry(categories, catId, { title: { en: catId, zh: catId } })
      }
      const pkgLabels = [...new Set(parseJsonStringArray(pkg.labelsJson))]
        .filter(label => !FORBIDDEN_RECORD_KEYS.has(label) && (pkg.recommended === 1 || label !== 'recommended'))
      if (pkg.recommended === 1 && !pkgLabels.includes('recommended')) {
        pkgLabels.push('recommended')
      }
      for (const labelId of pkgLabels) {
        if (!Object.hasOwn(labels, labelId)) {
          defineOwnRecordEntry(labels, labelId, { title: { en: labelId, zh: labelId } })
        }
      }
      const rawIcon = pkg.icon !== null ? pkg.icon.trim() : ''
      let iconValue: string | undefined
      if (rawIcon !== '') {
        if (rawIcon.startsWith('data:')) {
          const match = DATA_ICON_PATTERN.exec(rawIcon)
          const payload = match?.[1]
          if (payload !== undefined && payload.length % 4 === 0 && Buffer.from(payload, 'base64').byteLength <= MAX_INLINE_ICON_BYTES) {
            iconValue = rawIcon
          }
        } else if (URL.canParse(rawIcon)) {
          const parsedIcon = new URL(rawIcon)
          if ((parsedIcon.protocol === 'http:' || parsedIcon.protocol === 'https:') && parsedIcon.origin === origin) {
            iconValue = rawIcon
          }
        }
      }
      const rawHomepage = pkg.homepage !== null ? pkg.homepage.trim() : ''
      let homepageValue: string | undefined
      if (rawHomepage !== '' && URL.canParse(rawHomepage)) {
        const parsedHomepage = new URL(rawHomepage)
        if (parsedHomepage.protocol === 'http:' || parsedHomepage.protocol === 'https:') {
          homepageValue = rawHomepage
        }
      }
      let repositoryValue: { url: string } | undefined
      if (pkg.repositoryUrl !== null && URL.canParse(pkg.repositoryUrl.trim())) {
        try {
          const parsedRepo = new URL(pkg.repositoryUrl.trim())
          if ((parsedRepo.protocol === 'https:' || parsedRepo.protocol === 'http:')
              && parsedRepo.username === '' && parsedRepo.password === ''
              && !parsedRepo.href.includes('?') && !parsedRepo.href.includes('#')) {
            repositoryValue = { url: parsedRepo.href }
          }
        } catch {
          repositoryValue = undefined
        }
      }
      return {
        name: pkg.packageName,
        title: buildLocalizedText(pkg.titleZh, pkg.titleEn, pkg.packageName),
        description: buildLocalizedText(pkg.descriptionZh, pkg.descriptionEn, pkg.titleZh ?? pkg.titleEn ?? pkg.packageName),
        ...(iconValue === undefined ? {} : { icon: iconValue }),
        ...(pkg.author === null || pkg.author.trim() === '' ? {} : { author: pkg.author.trim() }),
        ...(homepageValue === undefined ? {} : { homepage: homepageValue }),
        ...(repositoryValue === undefined ? {} : { repository: repositoryValue }),
        metadata: {
          category: catId,
          labels: pkgLabels,
          keywords: parseJsonStringArray(pkg.keywordsJson),
          sortKeys: {},
        },
        versions: versions.map((ver) => {
          const publishSeconds = Math.max(0, Math.min(99_999_999_999, Math.floor(ver.publishTimestamp / 1000)))
          const validDsh = ver.enginesDsh !== null && !ver.enginesDsh.startsWith('workspace:') && semver.validRange(ver.enginesDsh) !== null
            ? ver.enginesDsh
            : undefined
          return {
            version: ver.version,
            publishTimestamp: publishSeconds,
            source: { type: 'npm' as const, registry: registryUrl },
            ...(validDsh === undefined ? {} : { engines: { dsh: validDsh } }),
          }
        }),
      }
    })

    const rawDoc = {
      format: 1 as const,
      title: { en: 'Enterprise Plugin Market', zh: '企业内网插件市场' },
      description: { en: 'Air-gapped curated Harness plugin catalog', zh: '企业级离线插件与技能目录' },
      metadata: { categories, labels, sortKeys: {} },
      plugins,
    }
    const validated: MarketIndex = parseMarketIndex(rawDoc, indexUrl)
    const body = Buffer.from(JSON.stringify(validated), 'utf8')
    return { body, etag: '"' + sha256Hex(body) + '"' }
  }

  /**
   * Build the public standalone skills catalog served at `/plugin-market/skills.json`.
   * @param requestOrigin - Public origin derived from the incoming request.
   * @returns Serialized JSON payload and strong SHA-256 ETag.
   */
  buildSkillsCatalog(requestOrigin?: string): CachedJsonPayload {
    const origin = normalizeOrigin(this.configuredPublicOrigin ?? requestOrigin ?? 'http://127.0.0.1')
    const skills = listPluginSkills(this.db, { status: 'published' })
    const items: PublicSkillManifestItem[] = skills.map(skill => ({
      name: skill.skillName,
      version: skill.version,
      title: skill.titleZh ?? skill.titleEn ?? skill.skillName,
      description: skill.descriptionZh ?? skill.descriptionEn ?? '',
      category: skill.category,
      tags: parseJsonStringArray(skill.tagsJson),
      architectures: parseJsonStringArray(skill.architecturesJson),
      runtimeCondition: skill.runtimeCondition ?? 'local',
      prerequisites: skill.prerequisites ?? '',
      sizeBytes: skill.sizeBytes,
      sha256: skill.tarballSha256,
      downloadUrl: origin + '/plugin-market/skills/' + skill.tarballSha256 + '.tar.gz',
      recommended: skill.recommended === 1,
      installGuide: '将压缩包解压至工作区 .agents/skills/ 目录（包含 ' + skill.skillName + '/SKILL.md），重启或刷新会话即可识别。',
    }))
    const body = Buffer.from(JSON.stringify({ schema: 1, skills: items }), 'utf8')
    return { body, etag: '"' + sha256Hex(body) + '"' }
  }

  /**
   * Resolve a published standalone skill archive on disk by its SHA-256 digest.
   * @param sha256 - Lowercase 64-character SHA-256 digest.
   * @returns File metadata for streaming, or undefined when absent or unpublished.
   */
  async resolveSkillTarball(sha256: string): Promise<ResolvedMarketFile | undefined> {
    if (!HEX_SHA256_PATTERN.test(sha256)) return undefined
    const skill = findPluginSkillBySha256(this.db, sha256)
    if (skill === undefined || skill.status !== 'published') return undefined
    const filePath = this.resolveStoredPath(skill.tarballRelpath)
    if (!isContainedPath(join(this.rootDir, 'skills'), filePath)) return undefined
    const info = await lstat(filePath).catch(() => undefined)
    if (info === undefined || info.isSymbolicLink() || !info.isFile()) return undefined
    return {
      path: filePath,
      filename: skill.skillName + '-' + skill.version + '.tar.gz',
      size: info.size,
      mtimeMs: info.mtimeMs,
      sha256: skill.tarballSha256,
      contentType: 'application/gzip',
    }
  }

  /**
   * Read the extracted README/locale JSON detail document for one package version.
   * @param packageName - Exact npm package name.
   * @param version - Exact version string.
   * @param includeUnpublished - Whether unpublished packages/versions are allowed (admin preview).
   * @returns Serialized detail payload and ETag, or undefined when missing/unpublished.
   */
  async getPackageDetail(
    packageName: string, version: string, includeUnpublished = false,
  ): Promise<CachedJsonPayload | undefined> {
    if (!isValidNpmPackageName(packageName)) return undefined
    const pkg = findPluginPackage(this.db, packageName)
    const ver = findPluginVersion(this.db, packageName, version)
    if (pkg === undefined || ver === undefined) return undefined
    if (!includeUnpublished && (pkg.status !== 'published' || ver.status !== 'published')) return undefined
    if (ver.hasDetail === 0 || ver.detailRelpath === null) {
      const emptyDoc: PackageDetailDocument = { packageName, version, defaultReadme: null, files: {}, assets: [] }
      const body = Buffer.from(JSON.stringify(emptyDoc), 'utf8')
      return { body, etag: '"' + sha256Hex(body) + '"' }
    }
    const filePath = this.resolveStoredPath(ver.detailRelpath)
    const info = await lstat(filePath).catch(() => undefined)
    if (info === undefined || info.isSymbolicLink() || !info.isFile()) return undefined
    if (info.size > MAX_DETAIL_JSON_BYTES) return undefined
    const rawBody = await readFile(filePath)
    let body: Buffer = rawBody
    try {
      const parsed: unknown = JSON.parse(rawBody.toString('utf8'))
      if (isPlainRecord(parsed) && isPlainRecord(parsed['files'])) {
        let changed = false
        const sanitizedFiles: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(parsed['files'])) {
          if (typeof value === 'string' && /\.(?:md|markdown)$|(?:^|[\\/])readme$/iu.test(key)) {
            const nextValue = sanitizeExternalMarkdownImages(value)
            if (nextValue !== value) changed = true
            sanitizedFiles[key] = nextValue
          } else {
            sanitizedFiles[key] = value
          }
        }
        if (changed) {
          body = Buffer.from(JSON.stringify({ ...parsed, files: sanitizedFiles }), 'utf8')
        }
      }
    } catch (error) {
      this.logger?.warn?.('plugin_market.detail.sanitize_failed', { packageName, version, filePath, error })
      const emptyDoc: PackageDetailDocument = { packageName, version, defaultReadme: null, files: {}, assets: [] }
      body = Buffer.from(JSON.stringify(emptyDoc), 'utf8')
    }
    return { body, etag: '"' + sha256Hex(body) + '"' }
  }

  /**
   * Resolve a safely extracted README image asset for sandboxed public delivery.
   * @param packageName - Exact npm package name.
   * @param version - Exact version string.
   * @param relPath - Relative POSIX path inside the package's extracted `assets/` directory.
   * @returns File metadata and exact image MIME type, or undefined when absent or disallowed.
   */
  async resolveDetailAsset(
    packageName: string, version: string, relPath: string,
  ): Promise<ResolvedMarketFile | undefined> {
    if (!isValidNpmPackageName(packageName)) return undefined
    const safeRel = normalizeSafeRelativePath(relPath)
    if (safeRel === undefined) return undefined
    const mime = imageMimeForPath(safeRel)
    if (mime === undefined) return undefined
    const pkg = findPluginPackage(this.db, packageName)
    const ver = findPluginVersion(this.db, packageName, version)
    if (pkg === undefined || ver === undefined || pkg.status !== 'published' || ver.status !== 'published') {
      return undefined
    }
    const assetsRoot = this.resolveStoredPath(this.detailDirRelpath(packageName, version) + '/assets')
    const targetPath = resolve(assetsRoot, safeRel)
    if (!isContainedPath(assetsRoot, targetPath)) return undefined
    const info = await lstat(targetPath).catch(() => undefined)
    if (info === undefined || info.isSymbolicLink() || !info.isFile()) return undefined
    return {
      path: targetPath,
      filename: posix.basename(safeRel),
      size: info.size,
      mtimeMs: info.mtimeMs,
      contentType: mime,
    }
  }

  /**
   * Read aggregate warehouse statistics for the admin dashboard overview.
   * @returns Plugin, version, skill, and dependency counters.
   */
  getOverview(): PluginMarketOverviewCounts {
    return readPluginMarketOverview(this.db)
  }

  /**
   * List plugin packages and all their versions for the admin console.
   * @param filter - Optional search, category, status, and recommendation filters.
   * @returns Array of plugin DTOs.
   */
  listAdminPlugins(filter: PluginMarketListFilter = {}): AdminPluginDto[] {
    return listPluginPackagesWithVersions(this.db, filter, false).map(pluginDto)
  }

  /**
   * Update plugin package metadata, status, or recommendation flag and mark corresponding `admin_override_*`.
   * @param packageName - Target npm package name.
   * @param input - JSON patch payload.
   * @returns Updated plugin DTO.
   */
  updatePlugin(packageName: string, input: Record<string, unknown>): PluginMarketResult<AdminPluginDto> {
    const existing = findPluginPackage(this.db, packageName)
    if (existing === undefined) return fail('not_found')

    let metaChanged = false
    let statusChanged = false
    let recommendedChanged = false

    const patch: {
      titleZh?: string | null
      titleEn?: string | null
      descriptionZh?: string | null
      descriptionEn?: string | null
      category?: string
      labelsJson?: string
      keywordsJson?: string
      status?: PluginMarketStatus
      recommended?: number
      adminOverrideStatus?: number
      adminOverrideMeta?: number
      adminOverrideRecommended?: number
      updatedAt: number
    } = { updatedAt: this.now() }

    const applyNullableText = (key: string, assign: (value: string | null) => void): boolean => {
      if (!Object.hasOwn(input, key)) return true
      const raw = input[key]
      if (raw !== null && typeof raw !== 'string') return false
      const normalized = raw === null || raw.trim() === '' ? null : raw.trim()
      assign(normalized)
      metaChanged = true
      return true
    }

    if (!applyNullableText('titleZh', (v) => { patch.titleZh = v })) return fail('invalid_request', { field: 'titleZh' })
    if (!applyNullableText('titleEn', (v) => { patch.titleEn = v })) return fail('invalid_request', { field: 'titleEn' })
    if (!applyNullableText('descriptionZh', (v) => { patch.descriptionZh = v })) return fail('invalid_request', { field: 'descriptionZh' })
    if (!applyNullableText('descriptionEn', (v) => { patch.descriptionEn = v })) return fail('invalid_request', { field: 'descriptionEn' })

    if (Object.hasOwn(input, 'category')) {
      if (typeof input['category'] !== 'string' || input['category'].trim() === '') {
        return fail('invalid_request', { field: 'category' })
      }
      patch.category = input['category'].trim()
      metaChanged = true
    }
    if (Object.hasOwn(input, 'labels')) {
      const labels = parseStringArrayInput(input['labels'])
      if (labels === undefined) return fail('invalid_request', { field: 'labels' })
      patch.labelsJson = JSON.stringify(labels)
      metaChanged = true
    }
    if (Object.hasOwn(input, 'keywords')) {
      const keywords = parseStringArrayInput(input['keywords'])
      if (keywords === undefined) return fail('invalid_request', { field: 'keywords' })
      patch.keywordsJson = JSON.stringify(keywords)
      metaChanged = true
    }
    if (Object.hasOwn(input, 'status')) {
      const status = parseStatusValue(input['status'])
      if (status === undefined) return fail('invalid_request', { field: 'status' })
      patch.status = status
      statusChanged = true
    }
    if (Object.hasOwn(input, 'recommended')) {
      if (typeof input['recommended'] !== 'boolean') return fail('invalid_request', { field: 'recommended' })
      patch.recommended = input['recommended'] ? 1 : 0
      const baseLabels = patch.labelsJson !== undefined
        ? parseJsonStringArray(patch.labelsJson)
        : parseJsonStringArray(existing.labelsJson)
      const syncedLabels = [...new Set(baseLabels.filter(label => label !== 'recommended'))]
      if (input['recommended']) syncedLabels.push('recommended')
      patch.labelsJson = JSON.stringify(syncedLabels)
      recommendedChanged = true
    }

    if (metaChanged) patch.adminOverrideMeta = 1
    if (statusChanged) patch.adminOverrideStatus = 1
    if (recommendedChanged) patch.adminOverrideRecommended = 1

    runPluginMarketTransaction(this.db, () => {
      updatePluginPackage(this.db, packageName, patch)
      if (patch.status === 'published') {
        const versions = listPluginVersions(this.db, packageName)
        const latest = pickDefaultStableVersion(versions)
        if (latest !== undefined && versions.every(version => version.status === 'unpublished')) {
          updatePluginVersionStatus(this.db, packageName, latest.version, 'published', 1, patch.updatedAt)
        }
      }
    })
    const updated = findPluginPackage(this.db, packageName) as PluginMarketPackageRow
    return ok(pluginDto({ pkg: updated, versions: listPluginVersions(this.db, packageName) }))
  }

  /**
   * Toggle publication status of one specific plugin version and set `admin_override_status = 1`.
   * @param packageName - Target npm package name.
   * @param version - Exact version string.
   * @param input - JSON payload containing `status`.
   * @returns Updated plugin version DTO.
   */
  updatePluginVersion(
    packageName: string, version: string, input: Record<string, unknown>,
  ): PluginMarketResult<AdminPluginVersionDto> {
    const existing = findPluginVersion(this.db, packageName, version)
    if (existing === undefined) return fail('not_found')
    const status = parseStatusValue(input['status'])
    if (status === undefined) return fail('invalid_request', { field: 'status' })
    updatePluginVersionStatus(this.db, packageName, version, status, 1, this.now())
    const updated = findPluginVersion(this.db, packageName, version) as PluginMarketVersionRow
    return ok(versionDto(updated))
  }

  /**
   * List standalone skills for the admin console.
   * @param filter - Optional search, category, status, and recommendation filters.
   * @returns Array of skill DTOs.
   */
  listAdminSkills(filter: PluginMarketListFilter = {}): AdminSkillDto[] {
    return listPluginSkills(this.db, filter).map(skillDto)
  }

  /**
   * Update standalone skill metadata, status, or recommendation flag and set corresponding `admin_override_*`.
   * @param skillName - Target skill slug name.
   * @param input - JSON patch payload.
   * @returns Updated skill DTO.
   */
  updateSkill(skillName: string, input: Record<string, unknown>): PluginMarketResult<AdminSkillDto> {
    const existing = findPluginSkill(this.db, skillName)
    if (existing === undefined) return fail('not_found')

    let metaChanged = false
    let statusChanged = false
    let recommendedChanged = false

    const patch: {
      titleZh?: string | null
      titleEn?: string | null
      descriptionZh?: string | null
      descriptionEn?: string | null
      category?: string
      tagsJson?: string
      architecturesJson?: string
      runtimeCondition?: string | null
      prerequisites?: string | null
      status?: PluginMarketStatus
      recommended?: number
      adminOverrideStatus?: number
      adminOverrideMeta?: number
      adminOverrideRecommended?: number
      updatedAt: number
    } = { updatedAt: this.now() }

    const applyNullableText = (key: string, assign: (value: string | null) => void): boolean => {
      if (!Object.hasOwn(input, key)) return true
      const raw = input[key]
      if (raw !== null && typeof raw !== 'string') return false
      assign(raw === null || raw.trim() === '' ? null : raw.trim())
      metaChanged = true
      return true
    }

    if (!applyNullableText('titleZh', (v) => { patch.titleZh = v })) return fail('invalid_request', { field: 'titleZh' })
    if (!applyNullableText('titleEn', (v) => { patch.titleEn = v })) return fail('invalid_request', { field: 'titleEn' })
    if (!applyNullableText('descriptionZh', (v) => { patch.descriptionZh = v })) return fail('invalid_request', { field: 'descriptionZh' })
    if (!applyNullableText('descriptionEn', (v) => { patch.descriptionEn = v })) return fail('invalid_request', { field: 'descriptionEn' })
    if (!applyNullableText('runtimeCondition', (v) => { patch.runtimeCondition = v })) return fail('invalid_request', { field: 'runtimeCondition' })
    if (!applyNullableText('prerequisites', (v) => { patch.prerequisites = v })) return fail('invalid_request', { field: 'prerequisites' })

    if (Object.hasOwn(input, 'category')) {
      if (typeof input['category'] !== 'string' || input['category'].trim() === '') {
        return fail('invalid_request', { field: 'category' })
      }
      patch.category = input['category'].trim()
      metaChanged = true
    }
    if (Object.hasOwn(input, 'tags')) {
      const tags = parseStringArrayInput(input['tags'])
      if (tags === undefined) return fail('invalid_request', { field: 'tags' })
      patch.tagsJson = JSON.stringify(tags)
      metaChanged = true
    }
    if (Object.hasOwn(input, 'architectures')) {
      const archs = parseStringArrayInput(input['architectures'])
      if (archs === undefined || archs.length === 0 || archs.some(a => a !== 'amd64' && a !== 'arm64')) {
        return fail('invalid_request', { field: 'architectures' })
      }
      patch.architecturesJson = JSON.stringify(archs)
      metaChanged = true
    }
    if (Object.hasOwn(input, 'status')) {
      const status = parseStatusValue(input['status'])
      if (status === undefined) return fail('invalid_request', { field: 'status' })
      patch.status = status
      statusChanged = true
    }
    if (Object.hasOwn(input, 'recommended')) {
      if (typeof input['recommended'] !== 'boolean') return fail('invalid_request', { field: 'recommended' })
      patch.recommended = input['recommended'] ? 1 : 0
      recommendedChanged = true
    }

    if (metaChanged) patch.adminOverrideMeta = 1
    if (statusChanged) patch.adminOverrideStatus = 1
    if (recommendedChanged) patch.adminOverrideRecommended = 1

    updatePluginSkill(this.db, skillName, patch)
    return ok(skillDto(findPluginSkill(this.db, skillName) as PluginMarketSkillRow))
  }

  /**
   * List npm dependency tarballs along with the plugin packages that reference each dependency.
   * @param query - Optional case-insensitive substring query.
   * @returns Dependency tarball DTOs.
   */
  listAdminDependencies(query?: string): AdminDependencyDto[] {
    const allPlugins = listPluginPackagesWithVersions(this.db, {}, false)
    const refMap = new Map<string, Set<string>>()
    for (const { pkg, versions } of allPlugins) {
      for (const ver of versions) {
        const deps = parseJsonStringMap(ver.dependenciesJson)
        for (const depName of Object.keys(deps)) {
          let set = refMap.get(depName)
          if (set === undefined) {
            set = new Set<string>()
            refMap.set(depName, set)
          }
          set.add(pkg.packageName + '@' + ver.version)
        }
      }
    }
    return listNpmTarballs(this.db, { role: 'dependency', ...(query === undefined ? {} : { q: query }) }).map(row => ({
      packageName: row.packageName,
      version: row.version,
      tarballFilename: row.tarballFilename,
      sizeBytes: row.sizeBytes,
      sha256: row.sha256,
      shasum: row.shasum,
      integrity: row.integrity,
      publishTimestamp: row.publishTimestamp,
      sourceOrigin: row.sourceOrigin,
      referencedBy: [...(refMap.get(row.packageName) ?? [])].sort((a, b) => a.localeCompare(b)),
    }))
  }

  /**
   * Initialize one chunked upload session for a plugin, dependency, or standalone skill archive.
   * @param input - JSON body with `kind`, `filename`, `sizeBytes`, and optional `expectedSha256`.
   * @param adminUserId - Acting administrator identifier.
   * @returns Session identifier, advertised chunk size (8 MiB default), and expiry timestamp.
   */
  async initUpload(
    input: Record<string, unknown>, adminUserId: string,
  ): Promise<PluginMarketResult<{ uploadId: string; chunkBytes: number; expiresAt: number }>> {
    await this.ensureStorageDirs()
    const kindRaw = input['kind']
    if (kindRaw !== 'plugin' && kindRaw !== 'dependency' && kindRaw !== 'skill') {
      return fail('invalid_request', { field: 'kind' })
    }
    const kind: PluginMarketUploadKind = kindRaw

    const filenameRaw = input['filename']
    if (typeof filenameRaw !== 'string') return fail('invalid_request', { field: 'filename' })
    const filename = sanitizeTarballFilename(filenameRaw)
    if (filename === undefined) return fail('invalid_request', { field: 'filename' })
    const lower = filename.toLowerCase()
    if (kind === 'skill') {
      if (!lower.endsWith('.tar.gz') && !lower.endsWith('.tgz')) return fail('invalid_request', { field: 'filename' })
    } else if (!lower.endsWith('.tgz') && !lower.endsWith('.tar.gz')) {
      return fail('invalid_request', { field: 'filename' })
    }

    const sizeRaw = input['sizeBytes']
    if (typeof sizeRaw !== 'number' || !Number.isSafeInteger(sizeRaw) || sizeRaw <= 0) {
      return fail('invalid_request', { field: 'sizeBytes' })
    }
    if (sizeRaw > this.maxPackageBytes) return fail('payload_too_large')

    const expectedRaw = input['expectedSha256']
    let expectedSha256: string | null = null
    if (expectedRaw !== undefined && expectedRaw !== null && expectedRaw !== '') {
      if (typeof expectedRaw !== 'string' || !HEX_SHA256_PATTERN.test(expectedRaw)) {
        return fail('invalid_request', { field: 'expectedSha256' })
      }
      expectedSha256 = expectedRaw
    }

    await this.cleanupExpiredUploads()
    const current = this.now()
    const uploadId = 'pmupl_' + randomBytes(16).toString('hex')
    const expiresAt = current + this.uploadTtlMs
    insertPluginUpload(this.db, {
      uploadId,
      kind,
      filename,
      declaredSizeBytes: sizeRaw,
      receivedBytes: 0,
      nextPartIndex: 0,
      expectedSha256,
      tempRelpath: '.tmp/' + uploadId + '.part',
      createdBy: adminUserId,
      createdAt: current,
      expiresAt,
    })
    return ok({
      uploadId,
      chunkBytes: Math.min(PLUGIN_MARKET_PREFERRED_CHUNK_BYTES, this.maxChunkBytes),
      expiresAt,
    })
  }

  /**
   * Append one sequential binary chunk to an upload session's temporary `.part` file.
   * @param uploadId - Upload session identifier.
   * @param partIndexRaw - Zero-based chunk index string.
   * @param body - Incoming binary chunk stream.
   * @returns Updated upload progress.
   */
  async writeChunk(
    uploadId: string, partIndexRaw: string, body: AsyncIterable<Buffer>,
  ): Promise<PluginMarketResult<{ uploadId: string; partIndex: number; receivedBytes: number; nextPartIndex: number }>> {
    return this.withUploadLock(uploadId, async () => {
      const upload = findPluginUpload(this.db, uploadId)
      if (upload === undefined) return fail('not_found')
      if (await this.expireUploadIfDue(upload)) return fail('not_found')
      if (!PART_INDEX_PATTERN.test(partIndexRaw)) return fail('invalid_request', { field: 'partIndex' })
      const partIndex = Number(partIndexRaw)
      if (!Number.isSafeInteger(partIndex)) return fail('invalid_request', { field: 'partIndex' })
      if (partIndex !== upload.nextPartIndex) return fail('upload_part_conflict')
      if (this.activePartWrites >= MAX_CONCURRENT_PART_WRITES) return fail('service_unavailable')

      this.activePartWrites += 1
      try {
        const tempPath = this.resolveStoredPath(upload.tempRelpath)
        await mkdir(dirname(tempPath), { recursive: true, mode: 0o700 })
        const handle = await open(tempPath, 'a')
        let chunkBytes = 0
        let failure: EnterpriseErrorCode | undefined
        let streamError: Error | undefined
        const httpBody = isIncomingHttpMessage(body) ? body : undefined
        const chunkStream: AsyncIterable<Buffer> = httpBody === undefined
          ? body
          : httpBody.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>
        try {
          for await (const chunk of chunkStream) {
            chunkBytes += chunk.length
            if (chunkBytes > this.maxChunkBytes) {
              failure = 'payload_too_large'
              if (httpBody !== undefined) {
                httpBody.resume()
              } else {
                destroyReadableIfSupported(body)
              }
              break
            }
            if (upload.receivedBytes + chunkBytes > upload.declaredSizeBytes) {
              failure = 'upload_part_conflict'
              if (httpBody !== undefined) {
                httpBody.resume()
              } else {
                destroyReadableIfSupported(body)
              }
              break
            }
            await handle.write(chunk)
          }
          if (failure === undefined && chunkBytes === 0) failure = 'upload_part_conflict'
        } catch (error) {
          streamError = error instanceof Error ? error : new Error(String(error))
        } finally {
          await handle.close()
        }
        if (streamError !== undefined) {
          await this.truncateTemporary(tempPath, upload.receivedBytes).catch(() => undefined)
          throw streamError
        }
        if (failure !== undefined) {
          await this.truncateTemporary(tempPath, upload.receivedBytes).catch(() => undefined)
          return fail(failure)
        }
        const receivedBytes = upload.receivedBytes + chunkBytes
        const nextPartIndex = upload.nextPartIndex + 1
        const expiresAt = this.now() + this.uploadTtlMs
        const advanced = updatePluginUploadProgress(this.db, uploadId, upload.nextPartIndex, receivedBytes, nextPartIndex, expiresAt)
        if (!advanced) return fail('upload_part_conflict')
        return ok({ uploadId, partIndex, receivedBytes, nextPartIndex })
      } finally {
        this.activePartWrites -= 1
      }
    })
  }

  private async verifyReadyUpload(
    uploadId: string, input: Record<string, unknown>,
  ): Promise<PluginMarketResult<{ upload: PluginMarketUploadRow; tempPath: string }>> {
    const upload = findPluginUpload(this.db, uploadId)
    if (upload === undefined) return fail('not_found')
    if (await this.expireUploadIfDue(upload)) return fail('not_found')
    const expectedRaw = input['expectedSha256']
    if (expectedRaw !== undefined && expectedRaw !== null && expectedRaw !== '') {
      if (typeof expectedRaw !== 'string' || !HEX_SHA256_PATTERN.test(expectedRaw)) {
        return fail('invalid_request', { field: 'expectedSha256' })
      }
    }
    if (upload.receivedBytes !== upload.declaredSizeBytes) return fail('upload_part_conflict')
    const tempPath = this.resolveStoredPath(upload.tempRelpath)
    const info = await stat(tempPath).catch(() => undefined)
    if (info === undefined || !info.isFile() || info.size !== upload.declaredSizeBytes) {
      return fail('upload_part_conflict')
    }
    const sha256 = await hashFileSha256(tempPath)
    if (upload.expectedSha256 !== null && sha256 !== upload.expectedSha256) return fail('checksum_mismatch')
    if (typeof expectedRaw === 'string' && expectedRaw !== '' && sha256 !== expectedRaw) return fail('checksum_mismatch')
    return ok({ upload, tempPath })
  }

  private mapInspectionError<T>(error: unknown): PluginMarketResult<T> {
    if (error instanceof ArchiveInspectionError) {
      return fail(error.code, {
        reason: error.message,
        ...(error.lifecycleScripts.length > 0 ? { lifecycleScripts: error.lifecycleScripts } : {}),
      })
    }
    throw error
  }

  private async commitNpmInspection(
    upload: PluginMarketUploadRow,
    tempPath: string,
    inspected: NpmTarballInspection,
    input: Record<string, unknown>,
  ): Promise<PluginMarketResult<UploadCommitDto>> {
    const isPlugin = upload.kind === 'plugin'
    const missingDependencies = isPlugin ? this.findMissingDependencies(inspected.dependencies) : []
    const allowMissing = input['allowMissingDependencies'] === true
    if (isPlugin && missingDependencies.length > 0 && !allowMissing) {
      return fail('missing_dependencies', { missingDependencies })
    }

    const compatibility = this.checkKernelCompatibility(inspected.enginesDsh)
    const filename = defaultTarballFilename(inspected.name, inspected.version)
    const relpath = this.npmRelpath(inspected.name, filename)
    const existingTarball = findNpmTarball(this.db, inspected.name, inspected.version)
    if (existingTarball !== undefined && existingTarball.sha256 !== inspected.sha256) {
      return fail('plugin_version_conflict')
    }
    const moveState = await this.moveImmutableFile(tempPath, relpath, inspected.sha256)
    if (moveState === 'conflict') return fail('plugin_version_conflict')

    const currentTime = this.now()
    let persistedDetail: PersistedDetailFilesResult | null = null
    const defaults = extractDshPluginDefaults(inspected.manifest)
    const publishNow = input['publishNow'] === undefined ? true : input['publishNow'] === true
    const status: PluginMarketStatus = publishNow ? 'published' : 'unpublished'
    const titleZh = typeof input['titleZh'] === 'string' && input['titleZh'].trim() !== '' ? input['titleZh'].trim() : (defaults.titleZh ?? inspected.name)
    const titleEn = typeof input['titleEn'] === 'string' && input['titleEn'].trim() !== '' ? input['titleEn'].trim() : (defaults.titleEn ?? inspected.name)
    const descriptionZh = typeof input['descriptionZh'] === 'string' && input['descriptionZh'].trim() !== '' ? input['descriptionZh'].trim() : defaults.descriptionZh
    const descriptionEn = typeof input['descriptionEn'] === 'string' && input['descriptionEn'].trim() !== '' ? input['descriptionEn'].trim() : defaults.descriptionEn
    const category = typeof input['category'] === 'string' && input['category'].trim() !== '' ? input['category'].trim() : defaults.category
    const hasExplicitRecommended = Object.hasOwn(input, 'recommended')
    const overrideLabels = parseStringArrayInput(input['labels'])
    const recommended = input['recommended'] === true
    const labels = [...new Set([...(overrideLabels ?? ['admin-uploaded']), 'admin-uploaded'])]
      .filter(label => recommended || label !== 'recommended')
    if (recommended && !labels.includes('recommended')) labels.push('recommended')

    try {
      persistedDetail = isPlugin
        ? await this.persistDetailFiles(inspected.name, inspected.version, inspected.detail)
        : null
      const detailRel = persistedDetail?.detailRel ?? null
      runPluginMarketTransaction(this.db, () => {
        if (existingTarball === undefined) {
          insertNpmTarball(this.db, {
            packageName: inspected.name,
            version: inspected.version,
            role: isPlugin ? 'plugin' : 'dependency',
            tarballFilename: filename,
            tarballRelpath: relpath,
            sizeBytes: inspected.compressedBytes,
            sha256: inspected.sha256,
            shasum: inspected.shasum,
            integrity: inspected.integrity,
            packageJsonRaw: inspected.packageJsonRaw,
            publishTimestamp: currentTime,
            sourceOrigin: 'upload',
            createdAt: currentTime,
            updatedAt: currentTime,
          })
        } else if (isPlugin && existingTarball.role !== 'plugin') {
          updateNpmTarballRole(this.db, inspected.name, inspected.version, 'plugin', currentTime)
        }

        if (isPlugin) {
          const existingPkg = findPluginPackage(this.db, inspected.name)
          if (existingPkg === undefined) {
            insertPluginPackage(this.db, {
              packageName: inspected.name,
              titleZh,
              titleEn,
              descriptionZh,
              descriptionEn,
              category,
              labelsJson: JSON.stringify(labels),
              keywordsJson: JSON.stringify(defaults.keywords),
              author: extractAuthor(inspected.manifest['author']),
              homepage: typeof inspected.manifest['homepage'] === 'string' ? inspected.manifest['homepage'] : null,
              repositoryUrl: extractRepositoryUrl(inspected.manifest['repository']),
              icon: null,
              status,
              recommended: recommended ? 1 : 0,
              adminOverrideStatus: 1,
              adminOverrideMeta: 1,
              adminOverrideRecommended: recommended ? 1 : 0,
              sourceOrigin: 'upload',
              createdAt: currentTime,
              updatedAt: currentTime,
            })
          } else {
            const hasExplicitMeta = Object.hasOwn(input, 'titleZh') || Object.hasOwn(input, 'titleEn')
            || Object.hasOwn(input, 'descriptionZh') || Object.hasOwn(input, 'descriptionEn')
            || Object.hasOwn(input, 'category') || Object.hasOwn(input, 'labels')
            const baseLabels = hasExplicitMeta ? labels : parseJsonStringArray(existingPkg.labelsJson)
            const effectiveRecommended = hasExplicitRecommended ? recommended : existingPkg.recommended === 1
            const nextLabels = [...new Set(baseLabels.filter(label => effectiveRecommended || label !== 'recommended'))]
            if (effectiveRecommended && !nextLabels.includes('recommended')) nextLabels.push('recommended')
            updatePluginPackage(this.db, inspected.name, {
              ...(hasExplicitMeta ? {
                titleZh,
                titleEn,
                descriptionZh,
                descriptionEn,
                category,
                adminOverrideMeta: 1,
              } : {}),
              ...(hasExplicitMeta || hasExplicitRecommended ? {
                labelsJson: JSON.stringify(nextLabels),
              } : {}),
              ...(hasExplicitRecommended ? {
                recommended: recommended ? 1 : 0,
                adminOverrideRecommended: 1,
              } : {}),
              ...(publishNow && existingPkg.status !== 'published' ? {
                status: 'published',
                adminOverrideStatus: 1,
              } : {}),
              updatedAt: currentTime,
            })
          }

          const existingVersion = findPluginVersion(this.db, inspected.name, inspected.version)
          if (existingVersion === undefined) {
            insertPluginVersion(this.db, {
              packageName: inspected.name,
              version: inspected.version,
              tarballFilename: filename,
              tarballRelpath: relpath,
              sizeBytes: inspected.compressedBytes,
              sha256: inspected.sha256,
              shasum: inspected.shasum,
              integrity: inspected.integrity,
              enginesDsh: inspected.enginesDsh,
              enginesNode: inspected.enginesNode,
              dependenciesJson: JSON.stringify(inspected.dependencies),
              peerDependenciesJson: JSON.stringify(inspected.peerDependencies),
              publishTimestamp: currentTime,
              status,
              adminOverrideStatus: 1,
              hasDetail: detailRel === null ? 0 : 1,
              detailRelpath: detailRel,
              sourceOrigin: 'upload',
              createdAt: currentTime,
              updatedAt: currentTime,
            })
          } else if (existingVersion.sha256 === inspected.sha256) {
            updatePluginVersionStatus(this.db, inspected.name, inspected.version, status, 1, currentTime)
            if (detailRel !== null) updatePluginVersionDetail(this.db, inspected.name, inspected.version, detailRel, currentTime)
          }
        }

        deletePluginUpload(this.db, upload.uploadId)
      })
    } catch (error) {
      await this.rollbackPersistedFiles(relpath, moveState, persistedDetail)
      throw error
    }

    return ok({
      mode: 'commit',
      uploadId: upload.uploadId,
      kind: upload.kind,
      name: inspected.name,
      version: inspected.version,
      sha256: inspected.sha256,
      sizeBytes: inspected.compressedBytes,
      status,
      compatibility,
      missingDependencies,
    })
  }

  private async commitSkillInspection(
    upload: PluginMarketUploadRow,
    tempPath: string,
    inspected: SkillArchiveInspection,
    input: Record<string, unknown>,
  ): Promise<PluginMarketResult<UploadCommitDto>> {
    const relpath = this.skillRelpath(inspected.sha256)
    const moveState = await this.moveImmutableFile(tempPath, relpath, inspected.sha256)
    if (moveState === 'conflict') return fail('plugin_version_conflict')

    const currentTime = this.now()
    const publishNow = input['publishNow'] === undefined ? true : input['publishNow'] === true
    const status: PluginMarketStatus = publishNow ? 'published' : 'unpublished'
    const titleZh = typeof input['titleZh'] === 'string' && input['titleZh'].trim() !== '' ? input['titleZh'].trim() : inspected.titleZh
    const titleEn = typeof input['titleEn'] === 'string' && input['titleEn'].trim() !== '' ? input['titleEn'].trim() : inspected.titleEn
    const descriptionZh = typeof input['descriptionZh'] === 'string' && input['descriptionZh'].trim() !== '' ? input['descriptionZh'].trim() : inspected.descriptionZh
    const descriptionEn = typeof input['descriptionEn'] === 'string' && input['descriptionEn'].trim() !== '' ? input['descriptionEn'].trim() : inspected.descriptionEn
    const category = typeof input['category'] === 'string' && input['category'].trim() !== '' ? input['category'].trim() : inspected.category
    const tags = parseStringArrayInput(input['tags']) ?? [...inspected.tags]
    const rawArchs = parseStringArrayInput(input['architectures'])
    const architectures = rawArchs !== undefined && rawArchs.length > 0 && rawArchs.every(a => a === 'amd64' || a === 'arm64')
      ? rawArchs
      : [...inspected.architectures]
    const runtimeCondition = typeof input['runtimeCondition'] === 'string' && input['runtimeCondition'].trim() !== ''
      ? input['runtimeCondition'].trim()
      : inspected.runtimeCondition
    const prerequisites = typeof input['prerequisites'] === 'string' && input['prerequisites'].trim() !== ''
      ? input['prerequisites'].trim()
      : inspected.prerequisites
    const recommended = input['recommended'] === true

    try {
      runPluginMarketTransaction(this.db, () => {
        const existing = findPluginSkill(this.db, inspected.skillName)
        if (existing === undefined) {
          insertPluginSkill(this.db, {
            skillName: inspected.skillName,
            version: inspected.version,
            titleZh,
            titleEn,
            descriptionZh,
            descriptionEn,
            category,
            tagsJson: JSON.stringify(tags),
            architecturesJson: JSON.stringify(architectures),
            runtimeCondition,
            prerequisites,
            tarballSha256: inspected.sha256,
            tarballRelpath: relpath,
            sizeBytes: inspected.compressedBytes,
            status,
            recommended: recommended ? 1 : 0,
            adminOverrideStatus: 1,
            adminOverrideMeta: 1,
            adminOverrideRecommended: recommended ? 1 : 0,
            sourceOrigin: 'upload',
            createdAt: currentTime,
            updatedAt: currentTime,
          })
        } else {
          updatePluginSkillArchive(
            this.db, inspected.skillName, inspected.version, inspected.sha256, relpath, inspected.compressedBytes, currentTime, 'upload',
          )
          updatePluginSkill(this.db, inspected.skillName, {
            titleZh,
            titleEn,
            descriptionZh,
            descriptionEn,
            category,
            tagsJson: JSON.stringify(tags),
            architecturesJson: JSON.stringify(architectures),
            runtimeCondition,
            prerequisites,
            status,
            recommended: recommended ? 1 : 0,
            adminOverrideStatus: 1,
            adminOverrideMeta: 1,
            adminOverrideRecommended: recommended ? 1 : 0,
            updatedAt: currentTime,
          })
        }
        deletePluginUpload(this.db, upload.uploadId)
      })
    } catch (error) {
      await this.rollbackPersistedFiles(relpath, moveState, null)
      throw error
    }

    return ok({
      mode: 'commit',
      uploadId: upload.uploadId,
      kind: 'skill',
      name: inspected.skillName,
      version: inspected.version,
      sha256: inspected.sha256,
      sizeBytes: inspected.compressedBytes,
      status,
      compatibility: this.checkKernelCompatibility(null),
      missingDependencies: [],
    })
  }

  /**
   * Complete an upload session: verify checksums and inspect archive contents.
   * When `mode === 'preview'` or `commit === false`, returns extracted metadata, dependency checks,
   * and kernel compatibility hints while keeping the session ready for {@link commitUpload}.
   * Otherwise commits immediately with any provided metadata overrides.
   * @param uploadId - Upload session identifier.
   * @param input - Completion options and optional metadata overrides.
   * @returns Preview payload or committed upload result.
   */
  async completeUpload(
    uploadId: string, input: Record<string, unknown>,
  ): Promise<PluginMarketResult<UploadPreviewDto | UploadCommitDto>> {
    return this.withUploadLock(uploadId, async () => {
      const ready = await this.verifyReadyUpload(uploadId, input)
      if (!ready.ok) return ready
      const { upload, tempPath } = ready.value
      const previewOnly = input['mode'] === 'preview' || input['commit'] === false

      if (upload.kind === 'skill') {
        let inspected: SkillArchiveInspection
        try {
          inspected = await inspectSkillArchiveFile(tempPath)
        } catch (error) {
          return this.mapInspectionError(error)
        }
        if (previewOnly) {
          const existingSkill = findPluginSkill(this.db, inspected.skillName)
          const existingArchs = existingSkill !== undefined ? parseJsonStringArray(existingSkill.architecturesJson) : []
          return ok({
            mode: 'preview',
            uploadId: upload.uploadId,
            kind: 'skill',
            name: inspected.skillName,
            version: inspected.version,
            sha256: inspected.sha256,
            shasum: inspected.shasum,
            integrity: inspected.integrity,
            sizeBytes: inspected.compressedBytes,
            defaults: {
              titleZh: existingSkill?.titleZh ?? inspected.titleZh,
              titleEn: existingSkill?.titleEn ?? inspected.titleEn,
              descriptionZh: existingSkill?.descriptionZh ?? inspected.descriptionZh,
              descriptionEn: existingSkill?.descriptionEn ?? inspected.descriptionEn,
              category: existingSkill !== undefined && existingSkill.category.trim() !== '' ? existingSkill.category : inspected.category,
              labels: [],
              tags: existingSkill !== undefined ? parseJsonStringArray(existingSkill.tagsJson) : [...inspected.tags],
              architectures: existingArchs.length > 0 ? existingArchs : [...inspected.architectures],
              runtimeCondition: existingSkill?.runtimeCondition ?? inspected.runtimeCondition,
              prerequisites: existingSkill?.prerequisites ?? inspected.prerequisites,
            },
            missingDependencies: [],
            compatibility: this.checkKernelCompatibility(null),
            isUpdate: existingSkill !== undefined,
            existingRecommended: existingSkill?.recommended === 1,
          })
        }
        return this.commitSkillInspection(upload, tempPath, inspected, input)
      }

      let inspected: NpmTarballInspection
      try {
        inspected = await inspectNpmTarballFile(tempPath)
      } catch (error) {
        return this.mapInspectionError(error)
      }
      if (previewOnly) {
        const defaults = extractDshPluginDefaults(inspected.manifest)
        const existingPkg = upload.kind === 'plugin' ? findPluginPackage(this.db, inspected.name) : undefined
        const missingDependencies = upload.kind === 'plugin' ? this.findMissingDependencies(inspected.dependencies) : []
        return ok({
          mode: 'preview',
          uploadId: upload.uploadId,
          kind: upload.kind,
          name: inspected.name,
          version: inspected.version,
          sha256: inspected.sha256,
          shasum: inspected.shasum,
          integrity: inspected.integrity,
          sizeBytes: inspected.compressedBytes,
          defaults: {
            titleZh: existingPkg?.titleZh ?? defaults.titleZh ?? inspected.name,
            titleEn: existingPkg?.titleEn ?? defaults.titleEn ?? inspected.name,
            descriptionZh: existingPkg?.descriptionZh ?? defaults.descriptionZh,
            descriptionEn: existingPkg?.descriptionEn ?? defaults.descriptionEn,
            category: existingPkg !== undefined && existingPkg.category.trim() !== '' ? existingPkg.category : defaults.category,
            labels: existingPkg !== undefined ? parseJsonStringArray(existingPkg.labelsJson) : ['admin-uploaded'],
            tags: [],
            architectures: ['amd64'],
            runtimeCondition: null,
            prerequisites: null,
          },
          missingDependencies,
          compatibility: this.checkKernelCompatibility(inspected.enginesDsh),
          isUpdate: existingPkg !== undefined,
          existingRecommended: existingPkg?.recommended === 1,
        })
      }
      return this.commitNpmInspection(upload, tempPath, inspected, input)
    })
  }

  /**
   * Commit a completed upload session using administrator-confirmed metadata fields.
   * @param uploadId - Upload session identifier.
   * @param input - Form override fields (`titleZh`, `descriptionZh`, `category`, `recommended`, `publishNow`, etc.).
   * @returns Committed upload summary.
   */
  async commitUpload(
    uploadId: string, input: Record<string, unknown>,
  ): Promise<PluginMarketResult<UploadCommitDto>> {
    const result = await this.completeUpload(uploadId, { ...input, mode: 'commit', commit: true })
    if (!result.ok) return result
    return ok(result.value as UploadCommitDto)
  }

  /**
   * Cancel an active upload session and delete its temporary `.part` file.
   * @param uploadId - Upload session identifier.
   * @returns Cancellation confirmation.
   */
  async cancelUpload(uploadId: string): Promise<PluginMarketResult<{ cancelled: true }>> {
    return this.withUploadLock(uploadId, async () => {
      const upload = findPluginUpload(this.db, uploadId)
      if (upload === undefined) return fail('not_found')
      await rm(this.resolveStoredPath(upload.tempRelpath), { force: true }).catch(() => undefined)
      deletePluginUpload(this.db, uploadId)
      return ok({ cancelled: true })
    })
  }
}
