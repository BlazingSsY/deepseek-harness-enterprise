/** Synchronous SQLite prepared-statement repository for client releases, artifacts, pointers, and uploads. */
import type { DatabaseSync } from 'node:sqlite'

/** Stored client release batch row. */
export type ReleaseRow = {
  readonly id: string
  readonly appVersion: string
  readonly revision: number
  readonly displayVersion: string
  readonly releaseNotes: string
  readonly status: string
  readonly createdBy: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly publishedAt: number | null
}

/** Stored client release artifact row. */
export type ReleaseArtifactRow = {
  readonly id: string
  readonly releaseId: string
  readonly targetKey: string
  readonly platform: string
  readonly arch: string
  readonly packageType: string
  readonly filename: string
  readonly relativePath: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly uploadedBy: string
  readonly uploadedAt: number
}

/** Stored artifact row joined with its published release metadata. */
export type PublishedArtifactRow = ReleaseArtifactRow & {
  readonly appVersion: string
  readonly revision: number
  readonly displayVersion: string
  readonly releaseNotes: string
  readonly publishedAt: number
}

/** Stored active pointer row. */
export type ReleasePointerRow = {
  readonly targetKey: string
  readonly releaseId: string
  readonly artifactId: string
  readonly isRollback: number
  readonly updatedBy: string
  readonly updatedAt: number
}

/** Active pointer row joined with display metadata. */
export type ReleasePointerViewRow = {
  readonly targetKey: string
  readonly releaseId: string
  readonly artifactId: string
  readonly displayVersion: string
  readonly filename: string
  readonly sha256: string
  readonly sizeBytes: number
  readonly isRollback: number
  readonly updatedAt: number
  readonly updatedBy: string
}

/** Stored chunked upload session row. */
export type ReleaseUploadRow = {
  readonly id: string
  readonly releaseId: string
  readonly targetKey: string
  readonly filename: string
  readonly declaredSizeBytes: number
  readonly expectedSha256: string | null
  readonly receivedBytes: number
  readonly nextPartIndex: number
  readonly tempRelativePath: string
  readonly createdBy: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly expiresAt: number
}

const RELEASE_COLUMNS = `
  id, app_version AS appVersion, revision, display_version AS displayVersion, release_notes AS releaseNotes,
  status, created_by AS createdBy, created_at AS createdAt, updated_at AS updatedAt, published_at AS publishedAt
`

const ARTIFACT_COLUMNS = `
  id, release_id AS releaseId, target_key AS targetKey, platform, arch, package_type AS packageType,
  filename, relative_path AS relativePath, size_bytes AS sizeBytes, sha256,
  uploaded_by AS uploadedBy, uploaded_at AS uploadedAt
`

const POINTER_VIEW_COLUMNS = `
  p.target_key AS targetKey, p.release_id AS releaseId, p.artifact_id AS artifactId,
  r.display_version AS displayVersion, a.filename AS filename, a.sha256 AS sha256,
  a.size_bytes AS sizeBytes, p.is_rollback AS isRollback, p.updated_at AS updatedAt, p.updated_by AS updatedBy
`

const POINTER_VIEW_FROM = `
  FROM client_release_pointers p
  JOIN client_releases r ON r.id = p.release_id
  JOIN client_release_artifacts a ON a.id = p.artifact_id
`

/**
 * Insert one client release batch.
 * @param db - Open enterprise database.
 * @param row - Release batch row to insert.
 */
export function insertRelease(db: DatabaseSync, row: ReleaseRow): void {
  db.prepare(`
    INSERT INTO client_releases (
      id, app_version, revision, display_version, release_notes, status, created_by, created_at, updated_at, published_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.id, row.appVersion, row.revision, row.displayVersion, row.releaseNotes, row.status,
    row.createdBy, row.createdAt, row.updatedAt, row.publishedAt)
}

/**
 * Find one release batch by identifier.
 * @param db - Open enterprise database.
 * @param id - Release identifier.
 * @returns Release batch row, or undefined when absent.
 */
export function findReleaseById(db: DatabaseSync, id: string): ReleaseRow | undefined {
  return db.prepare('SELECT ' + RELEASE_COLUMNS + ' FROM client_releases WHERE id = ?').get(id) as ReleaseRow | undefined
}

/**
 * Find one release batch by normalized application version and revision.
 * @param db - Open enterprise database.
 * @param appVersion - Normalized base semantic version.
 * @param revision - Non-negative intel revision number.
 * @returns Release batch row, or undefined when absent.
 */
export function findReleaseByVersion(db: DatabaseSync, appVersion: string, revision: number): ReleaseRow | undefined {
  return db.prepare('SELECT ' + RELEASE_COLUMNS + ' FROM client_releases WHERE app_version = ? AND revision = ?')
    .get(appVersion, revision) as ReleaseRow | undefined
}

/**
 * List all release batches newest first.
 * @param db - Open enterprise database.
 * @returns All release batches ordered by creation time descending.
 */
export function listReleases(db: DatabaseSync): ReleaseRow[] {
  return db.prepare('SELECT ' + RELEASE_COLUMNS + ' FROM client_releases ORDER BY created_at DESC, id DESC')
    .all() as ReleaseRow[]
}

/**
 * Replace the release notes and update timestamp of one release batch.
 * @param db - Open enterprise database.
 * @param id - Release identifier.
 * @param releaseNotes - Replacement release notes text.
 * @param updatedAt - Update time in Unix milliseconds.
 */
export function updateReleaseNotes(db: DatabaseSync, id: string, releaseNotes: string, updatedAt: number): void {
  db.prepare('UPDATE client_releases SET release_notes = ?, updated_at = ? WHERE id = ?').run(releaseNotes, updatedAt, id)
}

/**
 * Mark one release batch published, preserving its first publication time.
 * @param db - Open enterprise database.
 * @param id - Release identifier.
 * @param updatedAt - Update time in Unix milliseconds.
 */
export function markReleasePublished(db: DatabaseSync, id: string, updatedAt: number): void {
  db.prepare(`
    UPDATE client_releases
    SET status = 'published', updated_at = ?, published_at = COALESCE(published_at, ?)
    WHERE id = ?
  `).run(updatedAt, updatedAt, id)
}

/**
 * Mark one release batch deprecated.
 * @param db - Open enterprise database.
 * @param id - Release identifier.
 * @param updatedAt - Update time in Unix milliseconds.
 */
export function markReleaseDeprecated(db: DatabaseSync, id: string, updatedAt: number): void {
  db.prepare("UPDATE client_releases SET status = 'deprecated', updated_at = ? WHERE id = ?").run(updatedAt, id)
}

/**
 * Delete one release batch row; artifacts and uploads cascade through foreign keys.
 * @param db - Open enterprise database.
 * @param id - Release identifier.
 */
export function deleteReleaseRow(db: DatabaseSync, id: string): void {
  db.prepare('DELETE FROM client_releases WHERE id = ?').run(id)
}

/**
 * Insert one stored release artifact.
 * @param db - Open enterprise database.
 * @param row - Artifact row to insert.
 */
export function insertArtifact(db: DatabaseSync, row: ReleaseArtifactRow): void {
  db.prepare(`
    INSERT INTO client_release_artifacts (
      id, release_id, target_key, platform, arch, package_type, filename, relative_path,
      size_bytes, sha256, uploaded_by, uploaded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.id, row.releaseId, row.targetKey, row.platform, row.arch, row.packageType,
    row.filename, row.relativePath, row.sizeBytes, row.sha256, row.uploadedBy, row.uploadedAt)
}

/**
 * Find one artifact by identifier.
 * @param db - Open enterprise database.
 * @param id - Artifact identifier.
 * @returns Artifact row, or undefined when absent.
 */
export function findArtifactById(db: DatabaseSync, id: string): ReleaseArtifactRow | undefined {
  return db.prepare('SELECT ' + ARTIFACT_COLUMNS + ' FROM client_release_artifacts WHERE id = ?')
    .get(id) as ReleaseArtifactRow | undefined
}

/**
 * Find one artifact belonging to a release and target key.
 * @param db - Open enterprise database.
 * @param releaseId - Owning release identifier.
 * @param targetKey - Controlled target channel key.
 * @returns Artifact row, or undefined when absent.
 */
export function findArtifactByReleaseAndTarget(
  db: DatabaseSync, releaseId: string, targetKey: string,
): ReleaseArtifactRow | undefined {
  return db.prepare('SELECT ' + ARTIFACT_COLUMNS + ' FROM client_release_artifacts WHERE release_id = ? AND target_key = ?')
    .get(releaseId, targetKey) as ReleaseArtifactRow | undefined
}

/**
 * List every artifact of one release batch.
 * @param db - Open enterprise database.
 * @param releaseId - Owning release identifier.
 * @returns Artifacts ordered by upload time.
 */
export function findArtifactsByRelease(db: DatabaseSync, releaseId: string): ReleaseArtifactRow[] {
  return db.prepare('SELECT ' + ARTIFACT_COLUMNS + ' FROM client_release_artifacts WHERE release_id = ? ORDER BY uploaded_at, id')
    .all(releaseId) as ReleaseArtifactRow[]
}

/**
 * Find one artifact whose owning release is currently published.
 * @param db - Open enterprise database.
 * @param id - Artifact identifier.
 * @returns Published artifact row, or undefined when unpublished or absent.
 */
export function findPublishedArtifactById(db: DatabaseSync, id: string): PublishedArtifactRow | undefined {
  return db.prepare(`
    SELECT a.id, a.release_id AS releaseId, a.target_key AS targetKey, a.platform, a.arch,
      a.package_type AS packageType, a.filename, a.relative_path AS relativePath, a.size_bytes AS sizeBytes,
      a.sha256, a.uploaded_by AS uploadedBy, a.uploaded_at AS uploadedAt,
      r.app_version AS appVersion, r.revision, r.display_version AS displayVersion,
      r.release_notes AS releaseNotes, COALESCE(r.published_at, r.updated_at) AS publishedAt
    FROM client_release_artifacts a
    JOIN client_releases r ON r.id = a.release_id
    WHERE a.id = ? AND r.status = 'published'
  `).get(id) as PublishedArtifactRow | undefined
}

/**
 * Delete one artifact row by identifier.
 * @param db - Open enterprise database.
 * @param id - Artifact identifier.
 */
export function deleteArtifactRow(db: DatabaseSync, id: string): void {
  db.prepare('DELETE FROM client_release_artifacts WHERE id = ?').run(id)
}

/**
 * Insert or replace one active pointer row.
 * @param db - Open enterprise database.
 * @param row - Pointer row to upsert.
 */
export function upsertPointer(db: DatabaseSync, row: ReleasePointerRow): void {
  db.prepare(`
    INSERT INTO client_release_pointers (target_key, release_id, artifact_id, is_rollback, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(target_key) DO UPDATE SET
      release_id = excluded.release_id,
      artifact_id = excluded.artifact_id,
      is_rollback = excluded.is_rollback,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at
  `).run(row.targetKey, row.releaseId, row.artifactId, row.isRollback, row.updatedBy, row.updatedAt)
}

/**
 * Find one active pointer by target key.
 * @param db - Open enterprise database.
 * @param targetKey - Controlled target channel key.
 * @returns Pointer row, or undefined when no pointer exists.
 */
export function findPointerByTarget(db: DatabaseSync, targetKey: string): ReleasePointerRow | undefined {
  return db.prepare(`
    SELECT target_key AS targetKey, release_id AS releaseId, artifact_id AS artifactId,
      is_rollback AS isRollback, updated_by AS updatedBy, updated_at AS updatedAt
    FROM client_release_pointers WHERE target_key = ?
  `).get(targetKey) as ReleasePointerRow | undefined
}

/**
 * Find any pointer row that references an artifact.
 * @param db - Open enterprise database.
 * @param artifactId - Artifact identifier.
 * @returns First pointer row referencing the artifact, or undefined.
 */
export function findPointerByArtifact(db: DatabaseSync, artifactId: string): ReleasePointerRow | undefined {
  return db.prepare(`
    SELECT target_key AS targetKey, release_id AS releaseId, artifact_id AS artifactId,
      is_rollback AS isRollback, updated_by AS updatedBy, updated_at AS updatedAt
    FROM client_release_pointers WHERE artifact_id = ? LIMIT 1
  `).get(artifactId) as ReleasePointerRow | undefined
}

/**
 * List every pointer row referencing a release batch.
 * @param db - Open enterprise database.
 * @param releaseId - Release identifier.
 * @returns Pointer rows ordered by target key.
 */
export function findPointersByRelease(db: DatabaseSync, releaseId: string): ReleasePointerRow[] {
  return db.prepare(`
    SELECT target_key AS targetKey, release_id AS releaseId, artifact_id AS artifactId,
      is_rollback AS isRollback, updated_by AS updatedBy, updated_at AS updatedAt
    FROM client_release_pointers WHERE release_id = ? ORDER BY target_key
  `).all(releaseId) as ReleasePointerRow[]
}

/**
 * Remove every pointer row referencing a release batch.
 * @param db - Open enterprise database.
 * @param releaseId - Release identifier.
 */
export function deletePointersByRelease(db: DatabaseSync, releaseId: string): void {
  db.prepare('DELETE FROM client_release_pointers WHERE release_id = ?').run(releaseId)
}

/**
 * List all active pointers with joined display metadata.
 * @param db - Open enterprise database.
 * @returns Pointer rows enriched with release and artifact metadata.
 */
export function listPointerViews(db: DatabaseSync): ReleasePointerViewRow[] {
  return db.prepare('SELECT ' + POINTER_VIEW_COLUMNS + POINTER_VIEW_FROM + ' ORDER BY p.target_key')
    .all() as ReleasePointerViewRow[]
}

/**
 * Insert one chunked upload session.
 * @param db - Open enterprise database.
 * @param row - Upload session row to insert.
 */
export function insertUpload(db: DatabaseSync, row: ReleaseUploadRow): void {
  db.prepare(`
    INSERT INTO client_release_uploads (
      id, release_id, target_key, filename, declared_size_bytes, expected_sha256,
      received_bytes, next_part_index, temp_relative_path, created_by, created_at, updated_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.id, row.releaseId, row.targetKey, row.filename, row.declaredSizeBytes, row.expectedSha256,
    row.receivedBytes, row.nextPartIndex, row.tempRelativePath, row.createdBy, row.createdAt, row.updatedAt, row.expiresAt)
}

/**
 * Find one chunked upload session by identifier.
 * @param db - Open enterprise database.
 * @param id - Upload session identifier.
 * @returns Upload row, or undefined when absent.
 */
export function findUploadById(db: DatabaseSync, id: string): ReleaseUploadRow | undefined {
  return db.prepare(`
    SELECT id, release_id AS releaseId, target_key AS targetKey, filename,
      declared_size_bytes AS declaredSizeBytes, expected_sha256 AS expectedSha256,
      received_bytes AS receivedBytes, next_part_index AS nextPartIndex, temp_relative_path AS tempRelativePath,
      created_by AS createdBy, created_at AS createdAt, updated_at AS updatedAt, expires_at AS expiresAt
    FROM client_release_uploads WHERE id = ?
  `).get(id) as ReleaseUploadRow | undefined
}

/**
 * Advance persisted progress after one accepted chunk when the expected part index still matches.
 * @param db - Open enterprise database.
 * @param id - Upload session identifier.
 * @param expectedNextPartIndex - Part index observed when the chunk started.
 * @param receivedBytes - Cumulative accepted byte count.
 * @param nextPartIndex - Next expected zero-based part index.
 * @param updatedAt - Update time in Unix milliseconds.
 * @param expiresAt - Refreshed upload session expiry in Unix milliseconds.
 * @returns True when exactly one upload row advanced.
 */
export function updateUploadProgress(
  db: DatabaseSync, id: string, expectedNextPartIndex: number, receivedBytes: number, nextPartIndex: number,
  updatedAt: number, expiresAt: number,
): boolean {
  const result = db.prepare(`
    UPDATE client_release_uploads
    SET received_bytes = ?, next_part_index = ?, updated_at = ?, expires_at = ?
    WHERE id = ? AND next_part_index = ?
  `).run(receivedBytes, nextPartIndex, updatedAt, expiresAt, id, expectedNextPartIndex)
  return result.changes === 1
}

/**
 * Delete one upload session row.
 * @param db - Open enterprise database.
 * @param id - Upload session identifier.
 */
export function deleteUploadRow(db: DatabaseSync, id: string): void {
  db.prepare('DELETE FROM client_release_uploads WHERE id = ?').run(id)
}

/**
 * List upload sessions at or past their expiry timestamp.
 * @param db - Open enterprise database.
 * @param now - Current time in Unix milliseconds.
 * @returns Expired upload rows ordered by expiry time.
 */
export function listExpiredUploads(db: DatabaseSync, now: number): ReleaseUploadRow[] {
  return db.prepare(`
    SELECT id, release_id AS releaseId, target_key AS targetKey, filename,
      declared_size_bytes AS declaredSizeBytes, expected_sha256 AS expectedSha256,
      received_bytes AS receivedBytes, next_part_index AS nextPartIndex, temp_relative_path AS tempRelativePath,
      created_by AS createdBy, created_at AS createdAt, updated_at AS updatedAt, expires_at AS expiresAt
    FROM client_release_uploads WHERE expires_at <= ? ORDER BY expires_at, id
  `).all(now) as ReleaseUploadRow[]
}

/**
 * List every upload session belonging to one release batch.
 * @param db - Open enterprise database.
 * @param releaseId - Release identifier.
 * @returns Upload rows ordered by creation time.
 */
export function listUploadsByRelease(db: DatabaseSync, releaseId: string): ReleaseUploadRow[] {
  return db.prepare(`
    SELECT id, release_id AS releaseId, target_key AS targetKey, filename,
      declared_size_bytes AS declaredSizeBytes, expected_sha256 AS expectedSha256,
      received_bytes AS receivedBytes, next_part_index AS nextPartIndex, temp_relative_path AS tempRelativePath,
      created_by AS createdBy, created_at AS createdAt, updated_at AS updatedAt, expires_at AS expiresAt
    FROM client_release_uploads WHERE release_id = ? ORDER BY created_at, id
  `).all(releaseId) as ReleaseUploadRow[]
}
