/** Synchronous SQLite repository for plugin market packages, versions, npm tarballs, skills, and chunked uploads. */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import semver from 'semver'

/** Publication state shared by plugin packages, versions, and standalone skills. */
export type PluginMarketStatus = 'published' | 'unpublished'

/** Provenance recorded for seeded or administrator-uploaded entries. */
export type PluginMarketOrigin = 'seed' | 'upload'

/** Classification of a tarball served by the built-in read-only npm registry. */
export type NpmTarballRole = 'plugin' | 'dependency'

/** Upload session target kind. */
export type PluginMarketUploadKind = 'plugin' | 'dependency' | 'skill'

/** Stored plugin market package row. */
export interface PluginMarketPackageRow {
  readonly packageName: string
  readonly titleZh: string | null
  readonly titleEn: string | null
  readonly descriptionZh: string | null
  readonly descriptionEn: string | null
  readonly category: string
  readonly labelsJson: string
  readonly keywordsJson: string
  readonly author: string | null
  readonly homepage: string | null
  readonly repositoryUrl: string | null
  readonly icon: string | null
  readonly status: PluginMarketStatus
  readonly recommended: number
  readonly adminOverrideStatus: number
  readonly adminOverrideMeta: number
  readonly adminOverrideRecommended: number
  readonly sourceOrigin: PluginMarketOrigin
  readonly createdAt: number
  readonly updatedAt: number
}

/** Stored plugin market version row. */
export interface PluginMarketVersionRow {
  readonly packageName: string
  readonly version: string
  readonly tarballFilename: string
  readonly tarballRelpath: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly shasum: string
  readonly integrity: string
  readonly enginesDsh: string | null
  readonly enginesNode: string | null
  readonly dependenciesJson: string
  readonly peerDependenciesJson: string
  readonly publishTimestamp: number
  readonly status: PluginMarketStatus
  readonly adminOverrideStatus: number
  readonly hasDetail: number
  readonly detailRelpath: string | null
  readonly sourceOrigin: PluginMarketOrigin
  readonly createdAt: number
  readonly updatedAt: number
}

/** Stored npm registry tarball row (plugins and transitive dependencies). */
export interface PluginMarketNpmTarballRow {
  readonly packageName: string
  readonly version: string
  readonly role: NpmTarballRole
  readonly tarballFilename: string
  readonly tarballRelpath: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly shasum: string
  readonly integrity: string
  readonly packageJsonRaw: string
  readonly publishTimestamp: number
  readonly sourceOrigin: PluginMarketOrigin
  readonly createdAt: number
  readonly updatedAt: number
}

/** Stored standalone skill row. */
export interface PluginMarketSkillRow {
  readonly skillName: string
  readonly version: string
  readonly titleZh: string | null
  readonly titleEn: string | null
  readonly descriptionZh: string | null
  readonly descriptionEn: string | null
  readonly category: string
  readonly tagsJson: string
  readonly architecturesJson: string
  readonly runtimeCondition: string | null
  readonly prerequisites: string | null
  readonly tarballSha256: string
  readonly tarballRelpath: string
  readonly sizeBytes: number
  readonly status: PluginMarketStatus
  readonly recommended: number
  readonly adminOverrideStatus: number
  readonly adminOverrideMeta: number
  readonly adminOverrideRecommended: number
  readonly sourceOrigin: PluginMarketOrigin
  readonly createdAt: number
  readonly updatedAt: number
}

/** Stored chunked upload session row for plugins, dependencies, or skills. */
export interface PluginMarketUploadRow {
  readonly uploadId: string
  readonly kind: PluginMarketUploadKind
  readonly filename: string
  readonly declaredSizeBytes: number
  readonly receivedBytes: number
  readonly nextPartIndex: number
  readonly expectedSha256: string | null
  readonly tempRelpath: string
  readonly createdBy: string
  readonly createdAt: number
  readonly expiresAt: number
}

/** Filter parameters for listing plugin market packages or skills in the admin console. */
export interface PluginMarketListFilter {
  readonly q?: string
  readonly category?: string
  readonly status?: PluginMarketStatus
  readonly recommended?: boolean
}

/** Overview counters summarizing the persisted plugin market warehouse. */
export interface PluginMarketOverviewCounts {
  readonly totalPlugins: number
  readonly publishedPlugins: number
  readonly totalPluginVersions: number
  readonly publishedPluginVersions: number
  readonly totalSkills: number
  readonly publishedSkills: number
  readonly totalDependencies: number
  readonly totalNpmTarballs: number
  readonly lastUpdatedAt: number | null
}

/** Package record paired with its sorted versions. */
export interface PluginMarketPackageWithVersions {
  readonly pkg: PluginMarketPackageRow
  readonly versions: PluginMarketVersionRow[]
}

/** Partial administrator update fields for a plugin package. */
export interface PluginMarketPackageUpdate {
  readonly titleZh?: string | null
  readonly titleEn?: string | null
  readonly descriptionZh?: string | null
  readonly descriptionEn?: string | null
  readonly category?: string
  readonly labelsJson?: string
  readonly keywordsJson?: string
  readonly status?: PluginMarketStatus
  readonly recommended?: number
  readonly adminOverrideStatus?: number
  readonly adminOverrideMeta?: number
  readonly adminOverrideRecommended?: number
  readonly updatedAt: number
}

/** Partial administrator update fields for a standalone skill. */
export interface PluginMarketSkillUpdate {
  readonly titleZh?: string | null
  readonly titleEn?: string | null
  readonly descriptionZh?: string | null
  readonly descriptionEn?: string | null
  readonly category?: string
  readonly tagsJson?: string
  readonly architecturesJson?: string
  readonly runtimeCondition?: string | null
  readonly prerequisites?: string | null
  readonly status?: PluginMarketStatus
  readonly recommended?: number
  readonly adminOverrideStatus?: number
  readonly adminOverrideMeta?: number
  readonly adminOverrideRecommended?: number
  readonly updatedAt: number
}

const PACKAGE_COLUMNS = `
  package_name AS packageName, title_zh AS titleZh, title_en AS titleEn,
  description_zh AS descriptionZh, description_en AS descriptionEn,
  category, labels_json AS labelsJson, keywords_json AS keywordsJson,
  author, homepage, repository_url AS repositoryUrl, icon, status, recommended,
  admin_override_status AS adminOverrideStatus,
  admin_override_meta AS adminOverrideMeta,
  admin_override_recommended AS adminOverrideRecommended,
  source_origin AS sourceOrigin, created_at AS createdAt, updated_at AS updatedAt
`

const VERSION_COLUMNS = `
  package_name AS packageName, version, tarball_filename AS tarballFilename,
  tarball_relpath AS tarballRelpath, size_bytes AS sizeBytes, sha256, shasum, integrity,
  engines_dsh AS enginesDsh, engines_node AS enginesNode,
  dependencies_json AS dependenciesJson, peer_dependencies_json AS peerDependenciesJson,
  publish_timestamp AS publishTimestamp, status,
  admin_override_status AS adminOverrideStatus,
  has_detail AS hasDetail, detail_relpath AS detailRelpath,
  source_origin AS sourceOrigin, created_at AS createdAt, updated_at AS updatedAt
`

const NPM_TARBALL_COLUMNS = `
  package_name AS packageName, version, role, tarball_filename AS tarballFilename,
  tarball_relpath AS tarballRelpath, size_bytes AS sizeBytes, sha256, shasum, integrity,
  package_json_raw AS packageJsonRaw, publish_timestamp AS publishTimestamp,
  source_origin AS sourceOrigin, created_at AS createdAt, updated_at AS updatedAt
`

const SKILL_COLUMNS = `
  skill_name AS skillName, version, title_zh AS titleZh, title_en AS titleEn,
  description_zh AS descriptionZh, description_en AS descriptionEn,
  category, tags_json AS tagsJson, architectures_json AS architecturesJson,
  runtime_condition AS runtimeCondition, prerequisites,
  tarball_sha256 AS tarballSha256, tarball_relpath AS tarballRelpath,
  size_bytes AS sizeBytes, status, recommended,
  admin_override_status AS adminOverrideStatus,
  admin_override_meta AS adminOverrideMeta,
  admin_override_recommended AS adminOverrideRecommended,
  source_origin AS sourceOrigin, created_at AS createdAt, updated_at AS updatedAt
`

const UPLOAD_COLUMNS = `
  upload_id AS uploadId, kind, filename, declared_size_bytes AS declaredSizeBytes,
  received_bytes AS receivedBytes, next_part_index AS nextPartIndex,
  expected_sha256 AS expectedSha256, temp_relpath AS tempRelpath,
  created_by AS createdBy, created_at AS createdAt, expires_at AS expiresAt
`

type SqlRow = Record<string, SQLOutputValue>

function readString(row: SqlRow, key: string): string {
  const value = row[key]
  if (typeof value === 'string') return value
  throw new TypeError(`Expected string column "${key}" in plugin market row`)
}

function readNullableString(row: SqlRow, key: string): string | null {
  const value = row[key]
  if (value === null || typeof value === 'string') return value
  throw new TypeError(`Expected nullable string column "${key}" in plugin market row`)
}

function readNumber(row: SqlRow, key: string): number {
  const value = row[key]
  if (typeof value === 'number') return value
  throw new TypeError(`Expected number column "${key}" in plugin market row`)
}

function readNullableNumber(row: SqlRow, key: string): number | null {
  const value = row[key]
  if (value === null || typeof value === 'number') return value
  throw new TypeError(`Expected nullable number column "${key}" in plugin market row`)
}

function readStatus(row: SqlRow, key: string): PluginMarketStatus {
  const value = readString(row, key)
  if (value === 'published' || value === 'unpublished') return value
  throw new TypeError(`Expected PluginMarketStatus column "${key}" in plugin market row`)
}

function readOrigin(row: SqlRow, key: string): PluginMarketOrigin {
  const value = readString(row, key)
  if (value === 'seed' || value === 'upload') return value
  throw new TypeError(`Expected PluginMarketOrigin column "${key}" in plugin market row`)
}

function readTarballRole(row: SqlRow, key: string): NpmTarballRole {
  const value = readString(row, key)
  if (value === 'plugin' || value === 'dependency') return value
  throw new TypeError(`Expected NpmTarballRole column "${key}" in plugin market row`)
}

function readUploadKind(row: SqlRow, key: string): PluginMarketUploadKind {
  const value = readString(row, key)
  if (value === 'plugin' || value === 'dependency' || value === 'skill') return value
  throw new TypeError(`Expected PluginMarketUploadKind column "${key}" in plugin market row`)
}

function mapPackageRow(row: SqlRow): PluginMarketPackageRow {
  return {
    packageName: readString(row, 'packageName'),
    titleZh: readNullableString(row, 'titleZh'),
    titleEn: readNullableString(row, 'titleEn'),
    descriptionZh: readNullableString(row, 'descriptionZh'),
    descriptionEn: readNullableString(row, 'descriptionEn'),
    category: readString(row, 'category'),
    labelsJson: readString(row, 'labelsJson'),
    keywordsJson: readString(row, 'keywordsJson'),
    author: readNullableString(row, 'author'),
    homepage: readNullableString(row, 'homepage'),
    repositoryUrl: readNullableString(row, 'repositoryUrl'),
    icon: readNullableString(row, 'icon'),
    status: readStatus(row, 'status'),
    recommended: readNumber(row, 'recommended'),
    adminOverrideStatus: readNumber(row, 'adminOverrideStatus'),
    adminOverrideMeta: readNumber(row, 'adminOverrideMeta'),
    adminOverrideRecommended: readNumber(row, 'adminOverrideRecommended'),
    sourceOrigin: readOrigin(row, 'sourceOrigin'),
    createdAt: readNumber(row, 'createdAt'),
    updatedAt: readNumber(row, 'updatedAt'),
  }
}

function mapVersionRow(row: SqlRow): PluginMarketVersionRow {
  return {
    packageName: readString(row, 'packageName'),
    version: readString(row, 'version'),
    tarballFilename: readString(row, 'tarballFilename'),
    tarballRelpath: readString(row, 'tarballRelpath'),
    sizeBytes: readNumber(row, 'sizeBytes'),
    sha256: readString(row, 'sha256'),
    shasum: readString(row, 'shasum'),
    integrity: readString(row, 'integrity'),
    enginesDsh: readNullableString(row, 'enginesDsh'),
    enginesNode: readNullableString(row, 'enginesNode'),
    dependenciesJson: readString(row, 'dependenciesJson'),
    peerDependenciesJson: readString(row, 'peerDependenciesJson'),
    publishTimestamp: readNumber(row, 'publishTimestamp'),
    status: readStatus(row, 'status'),
    adminOverrideStatus: readNumber(row, 'adminOverrideStatus'),
    hasDetail: readNumber(row, 'hasDetail'),
    detailRelpath: readNullableString(row, 'detailRelpath'),
    sourceOrigin: readOrigin(row, 'sourceOrigin'),
    createdAt: readNumber(row, 'createdAt'),
    updatedAt: readNumber(row, 'updatedAt'),
  }
}

function mapNpmTarballRow(row: SqlRow): PluginMarketNpmTarballRow {
  return {
    packageName: readString(row, 'packageName'),
    version: readString(row, 'version'),
    role: readTarballRole(row, 'role'),
    tarballFilename: readString(row, 'tarballFilename'),
    tarballRelpath: readString(row, 'tarballRelpath'),
    sizeBytes: readNumber(row, 'sizeBytes'),
    sha256: readString(row, 'sha256'),
    shasum: readString(row, 'shasum'),
    integrity: readString(row, 'integrity'),
    packageJsonRaw: readString(row, 'packageJsonRaw'),
    publishTimestamp: readNumber(row, 'publishTimestamp'),
    sourceOrigin: readOrigin(row, 'sourceOrigin'),
    createdAt: readNumber(row, 'createdAt'),
    updatedAt: readNumber(row, 'updatedAt'),
  }
}

function mapSkillRow(row: SqlRow): PluginMarketSkillRow {
  return {
    skillName: readString(row, 'skillName'),
    version: readString(row, 'version'),
    titleZh: readNullableString(row, 'titleZh'),
    titleEn: readNullableString(row, 'titleEn'),
    descriptionZh: readNullableString(row, 'descriptionZh'),
    descriptionEn: readNullableString(row, 'descriptionEn'),
    category: readString(row, 'category'),
    tagsJson: readString(row, 'tagsJson'),
    architecturesJson: readString(row, 'architecturesJson'),
    runtimeCondition: readNullableString(row, 'runtimeCondition'),
    prerequisites: readNullableString(row, 'prerequisites'),
    tarballSha256: readString(row, 'tarballSha256'),
    tarballRelpath: readString(row, 'tarballRelpath'),
    sizeBytes: readNumber(row, 'sizeBytes'),
    status: readStatus(row, 'status'),
    recommended: readNumber(row, 'recommended'),
    adminOverrideStatus: readNumber(row, 'adminOverrideStatus'),
    adminOverrideMeta: readNumber(row, 'adminOverrideMeta'),
    adminOverrideRecommended: readNumber(row, 'adminOverrideRecommended'),
    sourceOrigin: readOrigin(row, 'sourceOrigin'),
    createdAt: readNumber(row, 'createdAt'),
    updatedAt: readNumber(row, 'updatedAt'),
  }
}

function mapUploadRow(row: SqlRow): PluginMarketUploadRow {
  return {
    uploadId: readString(row, 'uploadId'),
    kind: readUploadKind(row, 'kind'),
    filename: readString(row, 'filename'),
    declaredSizeBytes: readNumber(row, 'declaredSizeBytes'),
    receivedBytes: readNumber(row, 'receivedBytes'),
    nextPartIndex: readNumber(row, 'nextPartIndex'),
    expectedSha256: readNullableString(row, 'expectedSha256'),
    tempRelpath: readString(row, 'tempRelpath'),
    createdBy: readString(row, 'createdBy'),
    createdAt: readNumber(row, 'createdAt'),
    expiresAt: readNumber(row, 'expiresAt'),
  }
}

interface ParsedWarehouseVersion {
  readonly base: string
  readonly revision: number
}

function parseWarehouseVersion(version: string): ParsedWarehouseVersion {
  const match = /^(.+)-intranet\.(\d+)$/u.exec(version)
  if (match !== null) {
    const base = match[1] as string
    if (semver.valid(base) !== null) {
      return { base, revision: Number(match[2]) }
    }
  }
  return { base: version, revision: 0 }
}

/**
 * Compare two warehouse version strings in descending display/selection order so the newest
 * version sorts first (index 0). Stable versions precede prereleases on the same base range,
 * higher base SemVer versions sort first, and higher `-intranet.N` revisions sort before lower ones.
 * @param a - First version string.
 * @param b - Second version string.
 * @returns Negative when `a` should sort before `b`, zero when equal, positive otherwise.
 */
export function compareWarehouseVersions(a: string, b: string): number {
  if (a === b) return 0
  const left = parseWarehouseVersion(a)
  const right = parseWarehouseVersion(b)
  const leftValid = semver.valid(left.base)
  const rightValid = semver.valid(right.base)
  if (leftValid === null && rightValid === null) return b.localeCompare(a)
  if (leftValid === null) return 1
  if (rightValid === null) return -1
  const stabilityDiff = Number(semver.prerelease(leftValid) !== null) - Number(semver.prerelease(rightValid) !== null)
  if (stabilityDiff !== 0) return stabilityDiff
  const baseDiff = semver.rcompare(leftValid, rightValid)
  if (baseDiff !== 0) return baseDiff
  return right.revision - left.revision
}

/**
 * Execute a synchronous write callback inside an immediate SQLite transaction.
 * @param db - Open enterprise database.
 * @param operation - Synchronous SQL operations to run atomically.
 * @returns The callback result.
 */
export function runPluginMarketTransaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = operation()
    db.exec('COMMIT')
    return value
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

/**
 * Insert one plugin market package row.
 * @param db - Open enterprise database.
 * @param row - Package row to insert.
 */
export function insertPluginPackage(db: DatabaseSync, row: PluginMarketPackageRow): void {
  db.prepare(`
    INSERT INTO plugin_market_packages (
      package_name, title_zh, title_en, description_zh, description_en,
      category, labels_json, keywords_json, author, homepage, repository_url, icon,
      status, recommended, admin_override_status, admin_override_meta, admin_override_recommended,
      source_origin, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.packageName, row.titleZh, row.titleEn, row.descriptionZh, row.descriptionEn,
    row.category, row.labelsJson, row.keywordsJson, row.author, row.homepage, row.repositoryUrl, row.icon,
    row.status, row.recommended, row.adminOverrideStatus, row.adminOverrideMeta, row.adminOverrideRecommended,
    row.sourceOrigin, row.createdAt, row.updatedAt,
  )
}

/**
 * Find one plugin market package by npm package name.
 * @param db - Open enterprise database.
 * @param packageName - Exact npm package name.
 * @returns The package row, or undefined when absent.
 */
export function findPluginPackage(db: DatabaseSync, packageName: string): PluginMarketPackageRow | undefined {
  const row = db.prepare('SELECT ' + PACKAGE_COLUMNS + ' FROM plugin_market_packages WHERE package_name = ?')
    .get(packageName)
  return row === undefined ? undefined : mapPackageRow(row)
}

function compareByWarehouseVersion(a: { readonly version: string }, b: { readonly version: string }): number {
  return compareWarehouseVersions(a.version, b.version)
}

function appendColumnUpdate(
  assignments: string[],
  params: (string | number | null)[],
  column: string,
  value: string | number | null | undefined,
): void {
  if (value === undefined) return
  assignments.push(column + ' = ?')
  params.push(value)
}

/**
 * Update selected mutable fields of one plugin market package.
 * @param db - Open enterprise database.
 * @param packageName - Target npm package name.
 * @param patch - Fields to update.
 */
export function updatePluginPackage(db: DatabaseSync, packageName: string, patch: PluginMarketPackageUpdate): void {
  const assignments: string[] = ['updated_at = ?']
  const params: (string | number | null)[] = [patch.updatedAt]
  appendColumnUpdate(assignments, params, 'title_zh', patch.titleZh)
  appendColumnUpdate(assignments, params, 'title_en', patch.titleEn)
  appendColumnUpdate(assignments, params, 'description_zh', patch.descriptionZh)
  appendColumnUpdate(assignments, params, 'description_en', patch.descriptionEn)
  appendColumnUpdate(assignments, params, 'category', patch.category)
  appendColumnUpdate(assignments, params, 'labels_json', patch.labelsJson)
  appendColumnUpdate(assignments, params, 'keywords_json', patch.keywordsJson)
  appendColumnUpdate(assignments, params, 'status', patch.status)
  appendColumnUpdate(assignments, params, 'recommended', patch.recommended)
  appendColumnUpdate(assignments, params, 'admin_override_status', patch.adminOverrideStatus)
  appendColumnUpdate(assignments, params, 'admin_override_meta', patch.adminOverrideMeta)
  appendColumnUpdate(assignments, params, 'admin_override_recommended', patch.adminOverrideRecommended)
  params.push(packageName)
  db.prepare('UPDATE plugin_market_packages SET ' + assignments.join(', ') + ' WHERE package_name = ?').run(...params)
}

/**
 * Insert one plugin market version row.
 * @param db - Open enterprise database.
 * @param row - Version row to insert.
 */
export function insertPluginVersion(db: DatabaseSync, row: PluginMarketVersionRow): void {
  db.prepare(`
    INSERT INTO plugin_market_versions (
      package_name, version, tarball_filename, tarball_relpath, size_bytes, sha256, shasum, integrity,
      engines_dsh, engines_node, dependencies_json, peer_dependencies_json, publish_timestamp,
      status, admin_override_status, has_detail, detail_relpath, source_origin, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.packageName, row.version, row.tarballFilename, row.tarballRelpath, row.sizeBytes, row.sha256,
    row.shasum, row.integrity, row.enginesDsh, row.enginesNode, row.dependenciesJson, row.peerDependenciesJson,
    row.publishTimestamp, row.status, row.adminOverrideStatus, row.hasDetail, row.detailRelpath,
    row.sourceOrigin, row.createdAt, row.updatedAt,
  )
}

/**
 * Find one plugin market version by package name and exact version.
 * @param db - Open enterprise database.
 * @param packageName - Exact npm package name.
 * @param version - Exact version string.
 * @returns The version row, or undefined when absent.
 */
export function findPluginVersion(
  db: DatabaseSync, packageName: string, version: string,
): PluginMarketVersionRow | undefined {
  const row = db.prepare('SELECT ' + VERSION_COLUMNS + ' FROM plugin_market_versions WHERE package_name = ? AND version = ?')
    .get(packageName, version)
  return row === undefined ? undefined : mapVersionRow(row)
}

/**
 * List all versions of one plugin sorted by {@link compareWarehouseVersions}.
 * @param db - Open enterprise database.
 * @param packageName - Exact npm package name.
 * @returns Versions ordered newest first.
 */
export function listPluginVersions(db: DatabaseSync, packageName: string): PluginMarketVersionRow[] {
  const rows = db.prepare('SELECT ' + VERSION_COLUMNS + ' FROM plugin_market_versions WHERE package_name = ?')
    .all(packageName).map(mapVersionRow)
  return rows.sort(compareByWarehouseVersion)
}

/**
 * Update the publication status of one plugin version.
 * @param db - Open enterprise database.
 * @param packageName - Exact npm package name.
 * @param version - Exact version string.
 * @param status - Target publication status.
 * @param adminOverrideStatus - Override flag value (`0` or `1`).
 * @param updatedAt - Update timestamp in Unix milliseconds.
 */
export function updatePluginVersionStatus(
  db: DatabaseSync, packageName: string, version: string, status: PluginMarketStatus,
  adminOverrideStatus: number, updatedAt: number,
): void {
  db.prepare(`
    UPDATE plugin_market_versions
    SET status = ?, admin_override_status = ?, updated_at = ?
    WHERE package_name = ? AND version = ?
  `).run(status, adminOverrideStatus, updatedAt, packageName, version)
}

/**
 * Update the stored detail extraction markers of one plugin version.
 * @param db - Open enterprise database.
 * @param packageName - Exact npm package name.
 * @param version - Exact version string.
 * @param detailRelpath - Relative path to the saved `detail.json`, or null.
 * @param updatedAt - Update timestamp in Unix milliseconds.
 */
export function updatePluginVersionDetail(
  db: DatabaseSync, packageName: string, version: string, detailRelpath: string | null, updatedAt: number,
): void {
  db.prepare(`
    UPDATE plugin_market_versions
    SET has_detail = ?, detail_relpath = ?, updated_at = ?
    WHERE package_name = ? AND version = ?
  `).run(detailRelpath === null ? 0 : 1, detailRelpath, updatedAt, packageName, version)
}

/**
 * List plugin packages paired with their sorted versions, optionally filtered.
 * @param db - Open enterprise database.
 * @param filter - Optional search, category, status, and recommendation filters.
 * @param onlyPublishedVersions - When true, omit unpublished versions and packages without published versions.
 * @returns Matching packages with sorted version arrays.
 */
export function listPluginPackagesWithVersions(
  db: DatabaseSync, filter: PluginMarketListFilter = {}, onlyPublishedVersions = false,
): PluginMarketPackageWithVersions[] {
  const packages = db.prepare('SELECT ' + PACKAGE_COLUMNS + ' FROM plugin_market_packages ORDER BY recommended DESC, package_name ASC')
    .all().map(mapPackageRow)
  const allVersions = db.prepare('SELECT ' + VERSION_COLUMNS + ' FROM plugin_market_versions')
    .all().map(mapVersionRow)
  const versionMap = new Map<string, PluginMarketVersionRow[]>()
  for (const row of allVersions) {
    if (onlyPublishedVersions && row.status !== 'published') continue
    const list = versionMap.get(row.packageName)
    if (list === undefined) versionMap.set(row.packageName, [row])
    else list.push(row)
  }
  const needle = filter.q?.trim().toLowerCase() ?? ''
  const result: PluginMarketPackageWithVersions[] = []
  for (const pkg of packages) {
    if (filter.category !== undefined && pkg.category !== filter.category) continue
    if (filter.status !== undefined && pkg.status !== filter.status) continue
    if (filter.recommended !== undefined && (pkg.recommended === 1) !== filter.recommended) continue
    if (needle !== '') {
      const haystack = [
        pkg.packageName, pkg.titleZh ?? '', pkg.titleEn ?? '', pkg.descriptionZh ?? '', pkg.descriptionEn ?? '',
        pkg.category, pkg.keywordsJson, pkg.author ?? '',
      ].join('\n').toLowerCase()
      if (!haystack.includes(needle)) continue
    }
    const versions = (versionMap.get(pkg.packageName) ?? []).sort(compareByWarehouseVersion)
    if (onlyPublishedVersions && versions.length === 0) continue
    result.push({ pkg, versions })
  }
  return result
}

/**
 * Insert one npm registry tarball record.
 * @param db - Open enterprise database.
 * @param row - Tarball record to insert.
 */
export function insertNpmTarball(db: DatabaseSync, row: PluginMarketNpmTarballRow): void {
  db.prepare(`
    INSERT INTO plugin_market_npm_tarballs (
      package_name, version, role, tarball_filename, tarball_relpath, size_bytes,
      sha256, shasum, integrity, package_json_raw, publish_timestamp, source_origin,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.packageName, row.version, row.role, row.tarballFilename, row.tarballRelpath, row.sizeBytes,
    row.sha256, row.shasum, row.integrity, row.packageJsonRaw, row.publishTimestamp, row.sourceOrigin,
    row.createdAt, row.updatedAt,
  )
}

/**
 * Find one npm registry tarball record by package name and version.
 * @param db - Open enterprise database.
 * @param packageName - Exact npm package name.
 * @param version - Exact version string.
 * @returns The tarball row, or undefined when absent.
 */
export function findNpmTarball(
  db: DatabaseSync, packageName: string, version: string,
): PluginMarketNpmTarballRow | undefined {
  const row = db.prepare('SELECT ' + NPM_TARBALL_COLUMNS + ' FROM plugin_market_npm_tarballs WHERE package_name = ? AND version = ?')
    .get(packageName, version)
  return row === undefined ? undefined : mapNpmTarballRow(row)
}

/**
 * Find one npm registry tarball record by package name and tarball filename.
 * @param db - Open enterprise database.
 * @param packageName - Exact npm package name.
 * @param filename - Tarball filename requested under `/-/<filename>`.
 * @returns The tarball row, or undefined when absent.
 */
export function findNpmTarballByFilename(
  db: DatabaseSync, packageName: string, filename: string,
): PluginMarketNpmTarballRow | undefined {
  const row = db.prepare('SELECT ' + NPM_TARBALL_COLUMNS + ' FROM plugin_market_npm_tarballs WHERE package_name = ? AND tarball_filename = ?')
    .get(packageName, filename)
  return row === undefined ? undefined : mapNpmTarballRow(row)
}

/**
 * List all npm registry tarballs of one package ordered newest first.
 * @param db - Open enterprise database.
 * @param packageName - Exact npm package name.
 * @returns Tarball rows ordered by {@link compareWarehouseVersions}.
 */
export function listNpmTarballsByPackage(db: DatabaseSync, packageName: string): PluginMarketNpmTarballRow[] {
  const rows = db.prepare('SELECT ' + NPM_TARBALL_COLUMNS + ' FROM plugin_market_npm_tarballs WHERE package_name = ?')
    .all(packageName).map(mapNpmTarballRow)
  return rows.sort(compareByWarehouseVersion)
}

/**
 * List all npm registry tarballs matching an optional role and search query.
 * @param db - Open enterprise database.
 * @param options - Optional role filter and case-insensitive substring query.
 * @returns Matching tarball rows ordered by package name and descending version.
 */
export function listNpmTarballs(
  db: DatabaseSync, options: { readonly role?: NpmTarballRole; readonly q?: string } = {},
): PluginMarketNpmTarballRow[] {
  const rows = options.role === undefined
    ? db.prepare('SELECT ' + NPM_TARBALL_COLUMNS + ' FROM plugin_market_npm_tarballs ORDER BY package_name ASC').all().map(mapNpmTarballRow)
    : db.prepare('SELECT ' + NPM_TARBALL_COLUMNS + ' FROM plugin_market_npm_tarballs WHERE role = ? ORDER BY package_name ASC')
      .all(options.role).map(mapNpmTarballRow)
  const needle = options.q?.trim().toLowerCase() ?? ''
  const filtered = needle === ''
    ? rows
    : rows.filter(row => row.packageName.toLowerCase().includes(needle) || row.version.toLowerCase().includes(needle)
      || row.tarballFilename.toLowerCase().includes(needle))
  return filtered.sort((a, b) => a.packageName === b.packageName
    ? compareWarehouseVersions(a.version, b.version)
    : a.packageName.localeCompare(b.packageName))
}

/**
 * Promote an existing npm tarball row from `dependency` to `plugin` when a plugin is registered.
 * @param db - Open enterprise database.
 * @param packageName - Exact npm package name.
 * @param version - Exact version string.
 * @param role - Target tarball role (`dependency` or `plugin`).
 * @param updatedAt - Update timestamp in Unix milliseconds.
 */
export function updateNpmTarballRole(
  db: DatabaseSync, packageName: string, version: string, role: NpmTarballRole, updatedAt: number,
): void {
  db.prepare('UPDATE plugin_market_npm_tarballs SET role = ?, updated_at = ? WHERE package_name = ? AND version = ?')
    .run(role, updatedAt, packageName, version)
}

/**
 * Insert one standalone skill row.
 * @param db - Open enterprise database.
 * @param row - Skill row to insert.
 */
export function insertPluginSkill(db: DatabaseSync, row: PluginMarketSkillRow): void {
  db.prepare(`
    INSERT INTO plugin_market_skills (
      skill_name, version, title_zh, title_en, description_zh, description_en,
      category, tags_json, architectures_json, runtime_condition, prerequisites,
      tarball_sha256, tarball_relpath, size_bytes, status, recommended,
      admin_override_status, admin_override_meta, admin_override_recommended,
      source_origin, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.skillName, row.version, row.titleZh, row.titleEn, row.descriptionZh, row.descriptionEn,
    row.category, row.tagsJson, row.architecturesJson, row.runtimeCondition, row.prerequisites,
    row.tarballSha256, row.tarballRelpath, row.sizeBytes, row.status, row.recommended,
    row.adminOverrideStatus, row.adminOverrideMeta, row.adminOverrideRecommended,
    row.sourceOrigin, row.createdAt, row.updatedAt,
  )
}

/**
 * Find one standalone skill by its slug name.
 * @param db - Open enterprise database.
 * @param skillName - Exact skill slug name.
 * @returns The skill row, or undefined when absent.
 */
export function findPluginSkill(db: DatabaseSync, skillName: string): PluginMarketSkillRow | undefined {
  const row = db.prepare('SELECT ' + SKILL_COLUMNS + ' FROM plugin_market_skills WHERE skill_name = ?')
    .get(skillName)
  return row === undefined ? undefined : mapSkillRow(row)
}

/**
 * Find one standalone skill by its tarball SHA-256 hex digest.
 * @param db - Open enterprise database.
 * @param sha256 - Lowercase 64-character SHA-256 digest.
 * @returns The skill row, or undefined when absent.
 */
export function findPluginSkillBySha256(db: DatabaseSync, sha256: string): PluginMarketSkillRow | undefined {
  const row = db.prepare('SELECT ' + SKILL_COLUMNS + ' FROM plugin_market_skills WHERE tarball_sha256 = ?')
    .get(sha256)
  return row === undefined ? undefined : mapSkillRow(row)
}

/**
 * Update selected mutable fields of one standalone skill, optionally replacing its archive metadata.
 * @param db - Open enterprise database.
 * @param skillName - Target skill slug name.
 * @param patch - Fields to update.
 */
export function updatePluginSkill(db: DatabaseSync, skillName: string, patch: PluginMarketSkillUpdate): void {
  const assignments: string[] = ['updated_at = ?']
  const params: (string | number | null)[] = [patch.updatedAt]
  appendColumnUpdate(assignments, params, 'title_zh', patch.titleZh)
  appendColumnUpdate(assignments, params, 'title_en', patch.titleEn)
  appendColumnUpdate(assignments, params, 'description_zh', patch.descriptionZh)
  appendColumnUpdate(assignments, params, 'description_en', patch.descriptionEn)
  appendColumnUpdate(assignments, params, 'category', patch.category)
  appendColumnUpdate(assignments, params, 'tags_json', patch.tagsJson)
  appendColumnUpdate(assignments, params, 'architectures_json', patch.architecturesJson)
  appendColumnUpdate(assignments, params, 'runtime_condition', patch.runtimeCondition)
  appendColumnUpdate(assignments, params, 'prerequisites', patch.prerequisites)
  appendColumnUpdate(assignments, params, 'status', patch.status)
  appendColumnUpdate(assignments, params, 'recommended', patch.recommended)
  appendColumnUpdate(assignments, params, 'admin_override_status', patch.adminOverrideStatus)
  appendColumnUpdate(assignments, params, 'admin_override_meta', patch.adminOverrideMeta)
  appendColumnUpdate(assignments, params, 'admin_override_recommended', patch.adminOverrideRecommended)
  params.push(skillName)
  db.prepare('UPDATE plugin_market_skills SET ' + assignments.join(', ') + ' WHERE skill_name = ?').run(...params)
}

/**
 * Replace a skill's archive reference and version (used when uploading a newer version of the same skill).
 * @param db - Open enterprise database.
 * @param skillName - Target skill slug name.
 * @param version - New skill version string.
 * @param tarballSha256 - New archive SHA-256 hex digest.
 * @param tarballRelpath - Relative path under the plugin market root.
 * @param sizeBytes - New archive size in bytes.
 * @param updatedAt - Update timestamp in Unix milliseconds.
 * @param sourceOrigin - Optional updated provenance (`seed` or `upload`).
 */
export function updatePluginSkillArchive(
  db: DatabaseSync, skillName: string, version: string, tarballSha256: string,
  tarballRelpath: string, sizeBytes: number, updatedAt: number,
  sourceOrigin?: PluginMarketOrigin,
): void {
  if (sourceOrigin !== undefined) {
    db.prepare(`
      UPDATE plugin_market_skills
      SET version = ?, tarball_sha256 = ?, tarball_relpath = ?, size_bytes = ?, source_origin = ?, updated_at = ?
      WHERE skill_name = ?
    `).run(version, tarballSha256, tarballRelpath, sizeBytes, sourceOrigin, updatedAt, skillName)
    return
  }
  db.prepare(`
    UPDATE plugin_market_skills
    SET version = ?, tarball_sha256 = ?, tarball_relpath = ?, size_bytes = ?, updated_at = ?
    WHERE skill_name = ?
  `).run(version, tarballSha256, tarballRelpath, sizeBytes, updatedAt, skillName)
}

/**
 * List standalone skills matching optional filters.
 * @param db - Open enterprise database.
 * @param filter - Optional search, category, status, and recommendation filters.
 * @returns Matching skill rows ordered with recommended skills first.
 */
export function listPluginSkills(db: DatabaseSync, filter: PluginMarketListFilter = {}): PluginMarketSkillRow[] {
  const rows = db.prepare('SELECT ' + SKILL_COLUMNS + ' FROM plugin_market_skills ORDER BY recommended DESC, skill_name ASC')
    .all().map(mapSkillRow)
  const needle = filter.q?.trim().toLowerCase() ?? ''
  return rows.filter((skill) => {
    if (filter.category !== undefined && skill.category !== filter.category) return false
    if (filter.status !== undefined && skill.status !== filter.status) return false
    if (filter.recommended !== undefined && (skill.recommended === 1) !== filter.recommended) return false
    if (needle !== '') {
      const haystack = [
        skill.skillName, skill.titleZh ?? '', skill.titleEn ?? '', skill.descriptionZh ?? '', skill.descriptionEn ?? '',
        skill.category, skill.tagsJson,
      ].join('\n').toLowerCase()
      if (!haystack.includes(needle)) return false
    }
    return true
  })
}

/**
 * Insert one chunked upload session row.
 * @param db - Open enterprise database.
 * @param row - Upload session row to insert.
 */
export function insertPluginUpload(db: DatabaseSync, row: PluginMarketUploadRow): void {
  db.prepare(`
    INSERT INTO plugin_market_uploads (
      upload_id, kind, filename, declared_size_bytes, received_bytes, next_part_index,
      expected_sha256, temp_relpath, created_by, created_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.uploadId, row.kind, row.filename, row.declaredSizeBytes, row.receivedBytes, row.nextPartIndex,
    row.expectedSha256, row.tempRelpath, row.createdBy, row.createdAt, row.expiresAt,
  )
}

/**
 * Find one chunked upload session by ID.
 * @param db - Open enterprise database.
 * @param uploadId - Upload session identifier.
 * @returns The upload row, or undefined when absent.
 */
export function findPluginUpload(db: DatabaseSync, uploadId: string): PluginMarketUploadRow | undefined {
  const row = db.prepare('SELECT ' + UPLOAD_COLUMNS + ' FROM plugin_market_uploads WHERE upload_id = ?')
    .get(uploadId)
  return row === undefined ? undefined : mapUploadRow(row)
}

/**
 * Advance one upload session's progress atomically using its expected part index.
 * @param db - Open enterprise database.
 * @param uploadId - Upload session identifier.
 * @param expectedPartIndex - Expected current `next_part_index`.
 * @param receivedBytes - Updated cumulative byte count.
 * @param nextPartIndex - Updated next sequential part index.
 * @param expiresAt - Extended expiry timestamp in Unix milliseconds.
 * @returns True when the row matched and advanced.
 */
export function updatePluginUploadProgress(
  db: DatabaseSync, uploadId: string, expectedPartIndex: number,
  receivedBytes: number, nextPartIndex: number, expiresAt: number,
): boolean {
  const result = db.prepare(`
    UPDATE plugin_market_uploads
    SET received_bytes = ?, next_part_index = ?, expires_at = ?
    WHERE upload_id = ? AND next_part_index = ?
  `).run(receivedBytes, nextPartIndex, expiresAt, uploadId, expectedPartIndex)
  return Number(result.changes) === 1
}

/**
 * List upload sessions whose expiry timestamp has passed.
 * @param db - Open enterprise database.
 * @param now - Current time in Unix milliseconds.
 * @returns Expired upload session rows.
 */
export function listExpiredPluginUploads(db: DatabaseSync, now: number): PluginMarketUploadRow[] {
  return db.prepare('SELECT ' + UPLOAD_COLUMNS + ' FROM plugin_market_uploads WHERE expires_at <= ?')
    .all(now).map(mapUploadRow)
}

/**
 * Delete one upload session row.
 * @param db - Open enterprise database.
 * @param uploadId - Upload session identifier.
 */
export function deletePluginUpload(db: DatabaseSync, uploadId: string): void {
  db.prepare('DELETE FROM plugin_market_uploads WHERE upload_id = ?').run(uploadId)
}

/**
 * Compute aggregate counts and the latest update timestamp across plugin market tables.
 * @param db - Open enterprise database.
 * @returns Warehouse overview counts.
 */
export function readPluginMarketOverview(db: DatabaseSync): PluginMarketOverviewCounts {
  const count = (sql: string): number => {
    const row = db.prepare(sql).get()
    return row === undefined ? 0 : readNumber(row, 'c')
  }
  const maxUpdated = (table: string): number | null => {
    const row = db.prepare('SELECT MAX(updated_at) AS m FROM ' + table).get()
    return row === undefined ? null : readNullableNumber(row, 'm')
  }
  const timestamps = [
    maxUpdated('plugin_market_packages'),
    maxUpdated('plugin_market_versions'),
    maxUpdated('plugin_market_npm_tarballs'),
    maxUpdated('plugin_market_skills'),
  ].filter((value): value is number => value !== null)
  return {
    totalPlugins: count('SELECT COUNT(*) AS c FROM plugin_market_packages'),
    publishedPlugins: count(`
      SELECT COUNT(DISTINCT p.package_name) AS c
      FROM plugin_market_packages p
      JOIN plugin_market_versions v ON v.package_name = p.package_name
      WHERE p.status = 'published' AND v.status = 'published'
    `),
    totalPluginVersions: count('SELECT COUNT(*) AS c FROM plugin_market_versions'),
    publishedPluginVersions: count("SELECT COUNT(*) AS c FROM plugin_market_versions WHERE status = 'published'"),
    totalSkills: count('SELECT COUNT(*) AS c FROM plugin_market_skills'),
    publishedSkills: count("SELECT COUNT(*) AS c FROM plugin_market_skills WHERE status = 'published'"),
    totalDependencies: count("SELECT COUNT(*) AS c FROM plugin_market_npm_tarballs WHERE role = 'dependency'"),
    totalNpmTarballs: count('SELECT COUNT(*) AS c FROM plugin_market_npm_tarballs'),
    lastUpdatedAt: timestamps.length === 0 ? null : Math.max(...timestamps),
  }
}
