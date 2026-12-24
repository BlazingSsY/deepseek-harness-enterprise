/** Version normalization, chunked artifact upload transfer, release lifecycle, and client update decisions. */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, realpath, rename, rm, stat } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  deleteArtifactRow, deletePointersByRelease, deleteReleaseRow, deleteUploadRow, findArtifactById,
  findArtifactByReleaseAndTarget, findArtifactsByRelease, findPointerByArtifact, findPointerByTarget,
  findPointersByRelease, findPublishedArtifactById, findReleaseById, findReleaseByVersion, findUploadById,
  insertArtifact, insertRelease, insertUpload, listExpiredUploads, listPointerViews, listReleases,
  listUploadsByRelease, markReleaseDeprecated, markReleasePublished, updateReleaseNotes, updateUploadProgress,
  upsertPointer, type ReleaseArtifactRow, type ReleaseRow, type ReleaseUploadRow,
} from '../db/release-repository.ts'
import type { EnterpriseErrorCode } from '../http/errors.ts'
import type {
  ClientReleasePackageType, ClientReleaseTargetKey, EnterpriseVersion, ReleaseArtifactDto,
  ReleaseDto, ReleaseListDto, ReleasePointerDto, UpdateCheckResponse,
} from '../types.ts'

/** Default maximum accepted artifact size in bytes (1 GiB). */
export const RELEASE_MAX_ARTIFACT_BYTES = 1_073_741_824

/** Default maximum accepted single uploaded chunk size in bytes (16 MiB). */
export const RELEASE_MAX_CHUNK_BYTES = 16_777_216

/** Default upload session lifetime in milliseconds (1 hour). */
export const RELEASE_UPLOAD_TTL_MS = 3_600_000

/** Maximum accepted release notes length in characters. */
export const RELEASE_NOTES_MAX_LENGTH = 10_000

/** Preferred chunk size advertised to the administrator browser (8 MiB). */
const PREFERRED_CHUNK_BYTES = 8_388_608

/** Maximum concurrently active chunk streaming requests. */
const MAX_CONCURRENT_PART_WRITES = 4

const REVISION_PATTERN = /^(0|[1-9]\d*)$/u
const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/u
const APP_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/u
const MALFORMED_KYLIN_SUFFIX_PATTERN = /-kylin(?:[.-].*)?$/iu

/** Metadata describing one controlled client release target channel. */
export interface TargetDefinition {
  readonly platform: 'windows' | 'linux'
  readonly arch: 'x64' | 'arm64'
  readonly packageType: ClientReleasePackageType
  readonly extension: string
  readonly magic: Buffer
}

/** Controlled target definitions shared by uploads, publishing, and update checks. */
export const RELEASE_TARGETS: Record<ClientReleaseTargetKey, TargetDefinition> = {
  'win-x64-nsis': {
    platform: 'windows', arch: 'x64', packageType: 'nsis', extension: '.exe', magic: Buffer.from('MZ', 'ascii'),
  },
  'win-x64-portable-zip': {
    platform: 'windows', arch: 'x64', packageType: 'portable-zip', extension: '.zip',
    magic: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  },
  'kylin-x64-deb': {
    platform: 'linux', arch: 'x64', packageType: 'deb', extension: '.deb', magic: Buffer.from('!<arch>\n', 'ascii'),
  },
  'kylin-x64-appimage': {
    platform: 'linux', arch: 'x64', packageType: 'appimage', extension: '.AppImage',
    magic: Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
  },
  'kylin-arm64-deb': {
    platform: 'linux', arch: 'arm64', packageType: 'deb', extension: '.deb', magic: Buffer.from('!<arch>\n', 'ascii'),
  },
  'kylin-arm64-appimage': {
    platform: 'linux', arch: 'arm64', packageType: 'appimage', extension: '.AppImage',
    magic: Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
  },
}

/** Runtime limits and storage root for one release service instance. */
export interface ReleaseServiceConfig {
  /** Writable root directory for temporary parts and stored artifacts. */
  readonly dir: string
  /** Maximum accepted artifact size in bytes. */
  readonly maxArtifactBytes: number
  /** Maximum accepted single chunk size in bytes. */
  readonly maxChunkBytes: number
  /** Upload session lifetime in milliseconds. */
  readonly uploadTtlMs: number
}

/** Failure returned by release service methods. */
export interface ReleaseServiceFailure {
  readonly ok: false
  readonly error: EnterpriseErrorCode
  readonly field?: string
}

/** Discriminated result returned by release service methods. */
export type ReleaseServiceResult<T> = { readonly ok: true; readonly value: T } | ReleaseServiceFailure

/** Resolved public download metadata for one published artifact. */
export interface ResolvedReleaseDownload {
  readonly filename: string
  readonly path: string
  readonly size: number
  readonly mtimeMs: number
}

function fail<T>(error: EnterpriseErrorCode, field?: string): ReleaseServiceResult<T> {
  return field === undefined ? { ok: false, error } : { ok: false, error, field }
}

function ok<T>(value: T): ReleaseServiceResult<T> {
  return { ok: true, value }
}

/**
 * Resolve one controlled target key to its platform metadata.
 * @param value - Raw target key text.
 * @returns The target definition, or undefined when the key is not controlled.
 */
export function targetDefinition(value: string): TargetDefinition | undefined {
  const definitions: Record<string, TargetDefinition> = RELEASE_TARGETS
  return definitions[value]
}

interface AppVersionParts {
  readonly core: readonly [number, number, number]
  readonly pre: readonly string[]
}

function appVersionParts(appVersion: string): AppVersionParts {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.]+))?$/u.exec(appVersion) as RegExpExecArray
  const prereleaseText = match[4]
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: prereleaseText === undefined ? [] : prereleaseText.split('.'),
  }
}

function compareAppVersionParts(a: AppVersionParts, b: AppVersionParts): number {
  const coreDiff = a.core[0] - b.core[0] || a.core[1] - b.core[1] || a.core[2] - b.core[2]
  if (coreDiff !== 0) return coreDiff
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  const limit = Math.min(a.pre.length, b.pre.length)
  for (let index = 0; index < limit; index++) {
    const left = a.pre[index] as string
    const right = b.pre[index] as string
    if (left === right) continue
    const leftNumeric = /^\d+$/u.test(left)
    const rightNumeric = /^\d+$/u.test(right)
    if (leftNumeric && rightNumeric) return Number(left) - Number(right)
    if (leftNumeric) return -1
    if (rightNumeric) return 1
    return left < right ? -1 : 1
  }
  return a.pre.length - b.pre.length
}

/**
 * Normalize a base or composite version string plus an optional explicit revision.
 * @param raw - Base app version such as `0.1.2`, or composite `0.1.1-kylin.19`.
 * @param explicitRevision - Optional integer revision supplied separately.
 * @returns The normalized version, or undefined when invalid.
 */
export function parseEnterpriseVersion(raw: string, explicitRevision?: number): EnterpriseVersion | undefined {
  const compositeMatch = /^(.+)-kylin\.(\d+)$/u.exec(raw)
  let appVersion = raw
  let compositeRevision: number | undefined
  if (compositeMatch !== null) {
    appVersion = compositeMatch[1] as string
    compositeRevision = Number(compositeMatch[2])
    if (!Number.isSafeInteger(compositeRevision)) return undefined
  }
  if (explicitRevision !== undefined && compositeRevision !== undefined && explicitRevision !== compositeRevision) {
    return undefined
  }
  if (MALFORMED_KYLIN_SUFFIX_PATTERN.test(appVersion)) return undefined
  if (!APP_VERSION_PATTERN.test(appVersion)) return undefined
  const revision = explicitRevision ?? compositeRevision ?? 0
  if (!Number.isSafeInteger(revision) || revision < 0) return undefined
  return revision > 0
    ? { appVersion, revision, displayVersion: appVersion + '-kylin.' + String(revision) }
    : { appVersion, revision, displayVersion: appVersion }
}

/**
 * Compare two normalized enterprise versions by SemVer precedence then integer revision.
 * @param a - First normalized version.
 * @param b - Second normalized version.
 * @returns A negative number, zero, or a positive number when `a` sorts before, equal, or after `b`.
 */
export function compareEnterpriseVersion(a: EnterpriseVersion, b: EnterpriseVersion): number {
  const appDiff = compareAppVersionParts(appVersionParts(a.appVersion), appVersionParts(b.appVersion))
  return appDiff !== 0 ? appDiff : a.revision - b.revision
}

/**
 * Strip path separators from an uploaded filename and reject traversal or control characters.
 * @param raw - Administrator-supplied filename.
 * @returns The safe basename, or undefined when invalid.
 */
export function sanitizeUploadFilename(raw: string): string | undefined {
  const segments = raw.split(/[\\/]/u)
  const name = segments[segments.length - 1] as string
  if (name === '' || name === '.' || name.includes('..') || /[\x00-\x1f\x7f]/u.test(name)) return undefined
  return name
}

function artifactDto(row: ReleaseArtifactRow): ReleaseArtifactDto {
  return {
    artifactId: row.id,
    id: row.id,
    releaseId: row.releaseId,
    targetKey: row.targetKey as ClientReleaseTargetKey,
    platform: row.platform as 'windows' | 'linux',
    arch: row.arch as 'x64' | 'arm64',
    packageType: row.packageType as ClientReleasePackageType,
    filename: row.filename,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    uploadedBy: row.uploadedBy,
    uploadedAt: row.uploadedAt,
  }
}

function pointerDto(row: ReturnType<typeof listPointerViews>[number]): ReleasePointerDto {
  return {
    targetKey: row.targetKey as ClientReleaseTargetKey,
    releaseId: row.releaseId,
    artifactId: row.artifactId,
    displayVersion: row.displayVersion,
    filename: row.filename,
    sha256: row.sha256,
    sizeBytes: row.sizeBytes,
    isRollback: row.isRollback === 1,
    updatedAt: row.updatedAt,
    updatedBy: row.updatedBy,
  }
}

interface TargetArtifact {
  readonly targetKey: ClientReleaseTargetKey
  readonly artifactId: string
}

/** Owns release storage, upload transfer state, and authoritative update decisions. */
export class ReleaseService {
  private readonly releasesDir: string
  private readonly maxArtifactBytes: number
  private readonly maxChunkBytes: number
  private readonly uploadTtlMs: number
  private activePartWrites = 0
  private readonly uploadLocks = new Map<string, Promise<void>>()

  /**
   * @param db - Open enterprise database.
   * @param config - Resolved storage root and upload limits.
   * @param now - Clock returning Unix milliseconds.
   */
  constructor(
    private readonly db: DatabaseSync,
    config: ReleaseServiceConfig,
    private readonly now: () => number,
  ) {
    this.releasesDir = resolve(config.dir)
    this.maxArtifactBytes = config.maxArtifactBytes
    this.maxChunkBytes = config.maxChunkBytes
    this.uploadTtlMs = config.uploadTtlMs
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = operation()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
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

  private artifactDirectory(artifactId: string): string {
    return resolve(this.releasesDir, 'artifacts', artifactId)
  }

  private relativeArtifactPath(artifactId: string, filename: string): string {
    return 'artifacts/' + artifactId + '/' + filename
  }

  private resolveStoredPath(relativePath: string): string {
    return resolve(this.releasesDir, relativePath)
  }

  private buildReleaseDto(row: ReleaseRow): ReleaseDto {
    const artifacts = findArtifactsByRelease(this.db, row.id).map(artifactDto)
    const activeTargets = findPointersByRelease(this.db, row.id).map(pointer => pointer.targetKey as ClientReleaseTargetKey)
    return {
      id: row.id,
      appVersion: row.appVersion,
      revision: row.revision,
      displayVersion: row.displayVersion,
      releaseNotes: row.releaseNotes,
      status: row.status as ReleaseDto['status'],
      createdBy: row.createdBy,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      publishedAt: row.publishedAt,
      activeTargets,
      artifacts,
    }
  }

  private listPointersDto(): ReleasePointerDto[] {
    return listPointerViews(this.db).map(pointerDto)
  }

  /**
   * List all active pointers and every release batch with its artifacts.
   * @returns The administration overview payload.
   */
  list(): ReleaseListDto {
    return {
      pointers: this.listPointersDto(),
      releases: listReleases(this.db).map(release => this.buildReleaseDto(release)),
    }
  }

  /**
   * Create one draft release batch from an administrator payload.
   * @param input - JSON request object carrying version, revision, and release notes.
   * @param adminUserId - Acting administrator identifier.
   * @returns The created release DTO.
   */
  createRelease(input: Record<string, unknown>, adminUserId: string): ReleaseServiceResult<ReleaseDto> {
    const versionRaw = input['version']
    if (typeof versionRaw !== 'string') return fail('invalid_request', 'version')
    const versionText = versionRaw.trim()
    if (versionText === '') return fail('invalid_request', 'version')

    const revisionRaw = input['revision']
    let explicitRevision: number | undefined
    if (revisionRaw !== undefined) {
      if (typeof revisionRaw !== 'number' || !Number.isSafeInteger(revisionRaw) || revisionRaw < 0) {
        return fail('invalid_request', 'revision')
      }
      explicitRevision = revisionRaw
    }

    const notesRaw = input['releaseNotes']
    if (notesRaw !== undefined && (typeof notesRaw !== 'string' || notesRaw.length > RELEASE_NOTES_MAX_LENGTH)) {
      return fail('invalid_request', 'releaseNotes')
    }
    const releaseNotes = notesRaw ?? ''

    const parsed = parseEnterpriseVersion(versionText, explicitRevision)
    if (parsed === undefined) return fail('invalid_request', 'version')
    if (findReleaseByVersion(this.db, parsed.appVersion, parsed.revision) !== undefined) {
      return fail('release_exists')
    }

    const current = this.now()
    const row: ReleaseRow = {
      id: 'rel_' + randomBytes(16).toString('hex'),
      appVersion: parsed.appVersion,
      revision: parsed.revision,
      displayVersion: parsed.displayVersion,
      releaseNotes,
      status: 'draft',
      createdBy: adminUserId,
      createdAt: current,
      updatedAt: current,
      publishedAt: null,
    }
    insertRelease(this.db, row)
    return ok(this.buildReleaseDto(row))
  }

  /**
   * Update the release notes of one non-deprecated release batch.
   * @param releaseId - Target release identifier.
   * @param input - JSON request object carrying releaseNotes.
   * @returns The updated release DTO.
   */
  updateRelease(releaseId: string, input: Record<string, unknown>): ReleaseServiceResult<ReleaseDto> {
    const release = findReleaseById(this.db, releaseId)
    if (release === undefined) return fail('not_found')
    if (release.status === 'deprecated') return fail('release_not_editable')
    const notesRaw = input['releaseNotes']
    if (typeof notesRaw !== 'string' || notesRaw.length > RELEASE_NOTES_MAX_LENGTH) {
      return fail('invalid_request', 'releaseNotes')
    }
    const current = this.now()
    updateReleaseNotes(this.db, release.id, notesRaw, current)
    return ok(this.buildReleaseDto({ ...release, releaseNotes: notesRaw, updatedAt: current }))
  }

  private parseTargetKeysInput(input: Record<string, unknown>): ReleaseServiceResult<ClientReleaseTargetKey[] | undefined> {
    const raw = input['targetKeys']
    if (raw === undefined) return ok(undefined)
    if (!Array.isArray(raw) || raw.length === 0) return fail('invalid_request', 'targetKeys')
    const keys: ClientReleaseTargetKey[] = []
    for (const item of raw) {
      if (typeof item !== 'string') return fail('invalid_request', 'targetKeys')
      if (targetDefinition(item) === undefined) return fail('invalid_request', 'targetKeys')
      keys.push(item as ClientReleaseTargetKey)
    }
    return ok(keys)
  }

  private resolveTargetArtifacts(
    artifacts: ReleaseArtifactRow[], requested: ClientReleaseTargetKey[] | undefined,
  ): ReleaseServiceResult<TargetArtifact[]> {
    const byTarget = new Map(artifacts.map(artifact => [artifact.targetKey, artifact]))
    const resolved: TargetArtifact[] = []
    if (requested === undefined) {
      for (const artifact of artifacts) {
        resolved.push({ targetKey: artifact.targetKey as ClientReleaseTargetKey, artifactId: artifact.id })
      }
      return ok(resolved)
    }
    for (const targetKey of requested) {
      const artifact = byTarget.get(targetKey)
      if (artifact === undefined) return fail('invalid_request', 'targetKeys')
      resolved.push({ targetKey, artifactId: artifact.id })
    }
    return ok(resolved)
  }

  private async cleanupExpiredUploads(): Promise<void> {
    for (const upload of listExpiredUploads(this.db, this.now())) {
      await rm(this.resolveStoredPath(upload.tempRelativePath), { force: true })
      deleteUploadRow(this.db, upload.id)
    }
  }

  private async expireUploadIfDue(upload: ReleaseUploadRow): Promise<boolean> {
    if (upload.expiresAt > this.now()) return false
    await rm(this.resolveStoredPath(upload.tempRelativePath), { force: true })
    deleteUploadRow(this.db, upload.id)
    return true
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
   * Initialize one chunked upload session for a release artifact.
   * @param releaseId - Target release identifier.
   * @param input - JSON request object carrying targetKey, filename, sizeBytes, and optional expectedSha256.
   * @param adminUserId - Acting administrator identifier.
   * @returns The upload session identifier, advertised chunk size, and expiry timestamp.
   */
  async initUpload(
    releaseId: string, input: Record<string, unknown>, adminUserId: string,
  ): Promise<ReleaseServiceResult<{ uploadId: string; chunkBytes: number; expiresAt: number }>> {
    const release = findReleaseById(this.db, releaseId)
    if (release === undefined) return fail('not_found')
    if (release.status === 'deprecated') return fail('release_not_editable')

    const targetRaw = input['targetKey']
    if (typeof targetRaw !== 'string') return fail('invalid_request', 'targetKey')
    const definition = targetDefinition(targetRaw)
    if (definition === undefined) return fail('invalid_request', 'targetKey')
    const targetKey = targetRaw as ClientReleaseTargetKey

    const filenameRaw = input['filename']
    if (typeof filenameRaw !== 'string') return fail('invalid_request', 'filename')
    const filename = sanitizeUploadFilename(filenameRaw)
    if (filename === undefined || !filename.endsWith(definition.extension)) {
      return fail('invalid_request', 'filename')
    }

    const sizeRaw = input['sizeBytes']
    if (typeof sizeRaw !== 'number' || !Number.isSafeInteger(sizeRaw) || sizeRaw <= 0) {
      return fail('invalid_request', 'sizeBytes')
    }
    if (sizeRaw > this.maxArtifactBytes) return fail('payload_too_large')

    const expectedRaw = input['expectedSha256']
    let expectedSha256: string | null = null
    if (expectedRaw !== undefined) {
      if (typeof expectedRaw !== 'string' || !HEX_SHA256_PATTERN.test(expectedRaw)) {
        return fail('invalid_request', 'expectedSha256')
      }
      expectedSha256 = expectedRaw
    }

    await this.cleanupExpiredUploads()
    const current = this.now()
    const uploadId = 'upl_' + randomBytes(16).toString('hex')
    const expiresAt = current + this.uploadTtlMs
    const row: ReleaseUploadRow = {
      id: uploadId,
      releaseId: release.id,
      targetKey,
      filename,
      declaredSizeBytes: sizeRaw,
      expectedSha256,
      receivedBytes: 0,
      nextPartIndex: 0,
      tempRelativePath: '.tmp/' + uploadId + '.part',
      createdBy: adminUserId,
      createdAt: current,
      updatedAt: current,
      expiresAt,
    }
    insertUpload(this.db, row)
    return ok({ uploadId, chunkBytes: Math.min(PREFERRED_CHUNK_BYTES, this.maxChunkBytes), expiresAt })
  }

  /**
   * Append one sequential binary chunk to an upload session's temporary file.
   * @param uploadId - Upload session identifier.
   * @param partIndexRaw - Requested zero-based part index text.
   * @param body - Incoming binary chunks.
   * @returns The accepted part progress.
   */
  async writePart(
    uploadId: string, partIndexRaw: string, body: AsyncIterable<Buffer>,
  ): Promise<ReleaseServiceResult<{ uploadId: string; partIndex: number; receivedBytes: number; nextPartIndex: number }>> {
    return this.withUploadLock(uploadId, async () => {
      const upload = findUploadById(this.db, uploadId)
      if (upload === undefined) return fail('not_found')
      if (await this.expireUploadIfDue(upload)) return fail('not_found')
      if (!REVISION_PATTERN.test(partIndexRaw)) return fail('invalid_request', 'partIndex')
      const partIndex = Number(partIndexRaw)
      if (!Number.isSafeInteger(partIndex)) return fail('invalid_request', 'partIndex')
      if (partIndex !== upload.nextPartIndex) return fail('upload_part_conflict')
      if (this.activePartWrites >= MAX_CONCURRENT_PART_WRITES) return fail('service_unavailable')

      this.activePartWrites += 1
      try {
        const tempPath = this.resolveStoredPath(upload.tempRelativePath)
        await mkdir(dirname(tempPath), { recursive: true })
        const handle = await open(tempPath, 'a')
        let chunkBytes = 0
        let failure: EnterpriseErrorCode | undefined
        let streamError: Error | undefined
        try {
          for await (const chunk of body) {
            if (failure !== undefined) continue
            chunkBytes += chunk.length
            if (chunkBytes > this.maxChunkBytes) {
              failure = 'payload_too_large'
              continue
            }
            if (upload.receivedBytes + chunkBytes > upload.declaredSizeBytes) {
              failure = 'upload_part_conflict'
              continue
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
          await this.truncateTemporary(tempPath, upload.receivedBytes)
          throw streamError
        }
        if (failure !== undefined) {
          await this.truncateTemporary(tempPath, upload.receivedBytes)
          return fail(failure)
        }
        const receivedBytes = upload.receivedBytes + chunkBytes
        const nextPartIndex = upload.nextPartIndex + 1
        const now = this.now()
        const advanced = updateUploadProgress(
          this.db, upload.id, upload.nextPartIndex, receivedBytes, nextPartIndex, now, now + this.uploadTtlMs,
        )
        if (!advanced) return fail('upload_part_conflict')
        return ok({ uploadId, partIndex, receivedBytes, nextPartIndex })
      } finally {
        this.activePartWrites -= 1
      }
    })
  }

  /**
   * Verify a fully uploaded temporary file, atomically move it into artifact storage, and persist metadata.
   * @param uploadId - Upload session identifier.
   * @param input - JSON request object carrying optional expectedSha256.
   * @param adminUserId - Acting administrator identifier.
   * @returns The stored artifact and refreshed release DTO.
   */
  async completeUpload(
    uploadId: string, input: Record<string, unknown>, adminUserId: string,
  ): Promise<ReleaseServiceResult<{ artifact: ReleaseArtifactDto; release: ReleaseDto }>> {
    return this.withUploadLock(uploadId, async () => {
      const upload = findUploadById(this.db, uploadId)
      if (upload === undefined) return fail('not_found')
      if (await this.expireUploadIfDue(upload)) return fail('not_found')
      const release = findReleaseById(this.db, upload.releaseId) as ReleaseRow
      if (release.status === 'deprecated') return fail('release_not_editable')

      const expectedRaw = input['expectedSha256']
      let bodyExpected: string | undefined
      if (expectedRaw !== undefined) {
        if (typeof expectedRaw !== 'string' || !HEX_SHA256_PATTERN.test(expectedRaw)) {
          return fail('invalid_request', 'expectedSha256')
        }
        bodyExpected = expectedRaw
      }
      if (upload.receivedBytes !== upload.declaredSizeBytes) return fail('upload_part_conflict')

      const definition = targetDefinition(upload.targetKey) as TargetDefinition
      const tempPath = this.resolveStoredPath(upload.tempRelativePath)
      const fileInfo = await stat(tempPath).catch(() => undefined)
      if (fileInfo === undefined || !fileInfo.isFile() || fileInfo.size !== upload.declaredSizeBytes) {
        return fail('upload_part_conflict')
      }
      const magicHandle = await open(tempPath, 'r')
      const header = Buffer.alloc(definition.magic.length)
      let headerBytes = 0
      try {
        headerBytes = (await magicHandle.read(header, 0, definition.magic.length, 0)).bytesRead
      } finally {
        await magicHandle.close()
      }
      if (headerBytes !== definition.magic.length || !header.equals(definition.magic)) {
        return fail('checksum_mismatch')
      }

      const hash = createHash('sha256')
      for await (const chunk of createReadStream(tempPath) as AsyncIterable<Buffer>) hash.update(chunk)
      const sha256 = hash.digest('hex')
      if (upload.expectedSha256 !== null && sha256 !== upload.expectedSha256) return fail('checksum_mismatch')
      if (bodyExpected !== undefined && sha256 !== bodyExpected) return fail('checksum_mismatch')

      const existing = findArtifactByReleaseAndTarget(this.db, release.id, upload.targetKey)
      if (existing !== undefined && findPointerByArtifact(this.db, existing.id) !== undefined) {
        return fail('release_currently_active')
      }

      const current = this.now()
      const artifactId = 'art_' + randomBytes(16).toString('hex')
      const relativePath = this.relativeArtifactPath(artifactId, upload.filename)
      const destination = this.resolveStoredPath(relativePath)
      await mkdir(dirname(destination), { recursive: true })
      const syncHandle = await open(tempPath, 'r+')
      try {
        await syncHandle.sync()
      } finally {
        await syncHandle.close()
      }
      await rename(tempPath, destination)

      const artifact: ReleaseArtifactRow = {
        id: artifactId,
        releaseId: release.id,
        targetKey: upload.targetKey,
        platform: definition.platform,
        arch: definition.arch,
        packageType: definition.packageType,
        filename: upload.filename,
        relativePath,
        sizeBytes: upload.declaredSizeBytes,
        sha256,
        uploadedBy: adminUserId,
        uploadedAt: current,
      }
      this.transaction(() => {
        if (existing !== undefined) deleteArtifactRow(this.db, existing.id)
        insertArtifact(this.db, artifact)
        deleteUploadRow(this.db, upload.id)
      })
      if (existing !== undefined) await rm(this.artifactDirectory(existing.id), { recursive: true, force: true })
      return ok({ artifact: artifactDto(artifact), release: this.buildReleaseDto(release) })
    })
  }

  /**
   * Cancel one upload session and remove its temporary part file.
   * @param uploadId - Upload session identifier.
   * @returns Confirmation when cancelled.
   */
  async cancelUpload(uploadId: string): Promise<ReleaseServiceResult<{ cancelled: true }>> {
    return this.withUploadLock(uploadId, async () => {
      const upload = findUploadById(this.db, uploadId)
      if (upload === undefined) return fail('not_found')
      await rm(this.resolveStoredPath(upload.tempRelativePath), { force: true })
      deleteUploadRow(this.db, upload.id)
      return ok({ cancelled: true })
    })
  }

  /**
   * Delete one artifact that no active pointer references.
   * @param releaseId - Owning release identifier.
   * @param artifactId - Target artifact identifier.
   * @returns Confirmation and refreshed release DTO.
   */
  async deleteArtifact(
    releaseId: string, artifactId: string,
  ): Promise<ReleaseServiceResult<{ deleted: true; release: ReleaseDto }>> {
    const release = findReleaseById(this.db, releaseId)
    if (release === undefined) return fail('not_found')
    const artifact = findArtifactById(this.db, artifactId)
    if (artifact === undefined || artifact.releaseId !== releaseId) return fail('not_found')
    if (findPointerByArtifact(this.db, artifactId) !== undefined) return fail('release_currently_active')
    this.transaction(() => {
      deleteArtifactRow(this.db, artifactId)
    })
    await rm(this.artifactDirectory(artifactId), { recursive: true, force: true })
    return ok({ deleted: true, release: this.buildReleaseDto(release) })
  }

  private requireRelease(releaseId: string): ReleaseServiceResult<ReleaseRow> {
    const release = findReleaseById(this.db, releaseId)
    if (release === undefined) return fail('not_found')
    if (release.status === 'deprecated') return fail('release_not_editable')
    return ok(release)
  }

  /**
   * Publish one release batch to its contained or explicitly selected target pointers.
   * @param releaseId - Target release identifier.
   * @param input - JSON request object carrying optional targetKeys.
   * @param adminUserId - Acting administrator identifier.
   * @returns The published release and every current pointer.
   */
  publishRelease(
    releaseId: string, input: Record<string, unknown>, adminUserId: string,
  ): ReleaseServiceResult<{ release: ReleaseDto; pointers: ReleasePointerDto[] }> {
    const releaseResult = this.requireRelease(releaseId)
    if (!releaseResult.ok) return releaseResult
    const release = releaseResult.value
    const artifacts = findArtifactsByRelease(this.db, release.id)
    if (artifacts.length === 0) return fail('release_has_no_artifacts')
    const keysResult = this.parseTargetKeysInput(input)
    if (!keysResult.ok) return keysResult
    const targetsResult = this.resolveTargetArtifacts(artifacts, keysResult.value)
    if (!targetsResult.ok) return targetsResult
    const current = this.now()
    this.transaction(() => {
      markReleasePublished(this.db, release.id, current)
      for (const target of targetsResult.value) {
        upsertPointer(this.db, {
          targetKey: target.targetKey,
          releaseId: release.id,
          artifactId: target.artifactId,
          isRollback: 0,
          updatedBy: adminUserId,
          updatedAt: current,
        })
      }
    })
    const updated = findReleaseById(this.db, release.id) as ReleaseRow
    return ok({ release: this.buildReleaseDto(updated), pointers: this.listPointersDto() })
  }

  /**
   * Point selected target pointers back at a historical release with rollback markers.
   * @param releaseId - Historical release identifier.
   * @param input - JSON request object carrying optional targetKeys and reason.
   * @param adminUserId - Acting administrator identifier.
   * @returns The restored release and every current pointer.
   */
  rollbackRelease(
    releaseId: string, input: Record<string, unknown>, adminUserId: string,
  ): ReleaseServiceResult<{ release: ReleaseDto; pointers: ReleasePointerDto[] }> {
    const releaseResult = this.requireRelease(releaseId)
    if (!releaseResult.ok) return releaseResult
    const release = releaseResult.value
    const reasonRaw = input['reason']
    if (reasonRaw !== undefined && typeof reasonRaw !== 'string') return fail('invalid_request', 'reason')
    const artifacts = findArtifactsByRelease(this.db, release.id)
    if (artifacts.length === 0) return fail('release_has_no_artifacts')
    const keysResult = this.parseTargetKeysInput(input)
    if (!keysResult.ok) return keysResult
    const targetsResult = this.resolveTargetArtifacts(artifacts, keysResult.value)
    if (!targetsResult.ok) return targetsResult
    const current = this.now()
    this.transaction(() => {
      markReleasePublished(this.db, release.id, current)
      for (const target of targetsResult.value) {
        upsertPointer(this.db, {
          targetKey: target.targetKey,
          releaseId: release.id,
          artifactId: target.artifactId,
          isRollback: 1,
          updatedBy: adminUserId,
          updatedAt: current,
        })
      }
    })
    const updated = findReleaseById(this.db, release.id) as ReleaseRow
    return ok({ release: this.buildReleaseDto(updated), pointers: this.listPointersDto() })
  }

  /**
   * Deprecate one release batch, optionally detaching pointers that still reference it.
   * @param releaseId - Target release identifier.
   * @param input - JSON request object carrying optional detachActivePointers.
   * @param _adminUserId - Acting administrator identifier.
   * @returns The deprecated release and every current pointer.
   */
  deprecateRelease(
    releaseId: string, input: Record<string, unknown>, _adminUserId: string,
  ): ReleaseServiceResult<{ release: ReleaseDto; pointers: ReleasePointerDto[] }> {
    const release = findReleaseById(this.db, releaseId)
    if (release === undefined) return fail('not_found')
    const detachRaw = input['detachActivePointers']
    if (detachRaw !== undefined && typeof detachRaw !== 'boolean') {
      return fail('invalid_request', 'detachActivePointers')
    }
    const detach = detachRaw === true
    const activePointers = findPointersByRelease(this.db, release.id)
    if (activePointers.length > 0 && !detach) return fail('release_currently_active')
    const current = this.now()
    this.transaction(() => {
      if (detach) deletePointersByRelease(this.db, release.id)
      markReleaseDeprecated(this.db, release.id, current)
    })
    const updated = findReleaseById(this.db, release.id) as ReleaseRow
    return ok({ release: this.buildReleaseDto(updated), pointers: this.listPointersDto() })
  }

  /**
   * Delete one unreferenced release batch, its artifact directories, and its upload temp files.
   * @param releaseId - Target release identifier.
   * @returns Confirmation when deleted.
   */
  async deleteRelease(releaseId: string): Promise<ReleaseServiceResult<{ deleted: true }>> {
    const release = findReleaseById(this.db, releaseId)
    if (release === undefined) return fail('not_found')
    if (findPointersByRelease(this.db, release.id).length > 0) return fail('release_currently_active')
    const artifacts = findArtifactsByRelease(this.db, release.id)
    const uploads = listUploadsByRelease(this.db, release.id)
    this.transaction(() => {
      deleteReleaseRow(this.db, release.id)
    })
    for (const artifact of artifacts) {
      await rm(this.artifactDirectory(artifact.id), { recursive: true, force: true })
    }
    for (const upload of uploads) {
      await rm(this.resolveStoredPath(upload.tempRelativePath), { force: true })
    }
    return ok({ deleted: true })
  }

  /**
   * Compute the authoritative update decision for one client key holder.
   * @param targetKeyRaw - Requested controlled target key.
   * @param appVersionRaw - Client base or composite application version.
   * @param revisionRaw - Optional client revision text.
   * @returns The update check response payload.
   */
  checkUpdate(
    targetKeyRaw: string | null, appVersionRaw: string | null, revisionRaw: string | null,
  ): ReleaseServiceResult<UpdateCheckResponse> {
    if (targetKeyRaw === null) return fail('invalid_request', 'targetKey')
    if (targetDefinition(targetKeyRaw) === undefined) return fail('invalid_request', 'targetKey')
    if (appVersionRaw === null) return fail('invalid_request', 'appVersion')
    let explicitRevision: number | undefined
    if (revisionRaw !== null) {
      if (!REVISION_PATTERN.test(revisionRaw)) return fail('invalid_request', 'revision')
      const parsedRevision = Number(revisionRaw)
      if (!Number.isSafeInteger(parsedRevision)) return fail('invalid_request', 'revision')
      explicitRevision = parsedRevision
    }
    const currentVersion = parseEnterpriseVersion(appVersionRaw, explicitRevision)
    if (currentVersion === undefined) return fail('invalid_request', 'appVersion')
    const targetKey = targetKeyRaw as ClientReleaseTargetKey
    const pointer = findPointerByTarget(this.db, targetKeyRaw)
    if (pointer === undefined) {
      return ok({ updateAvailable: false, targetKey, currentVersion, release: null })
    }
    const release = findReleaseById(this.db, pointer.releaseId) as ReleaseRow
    const artifact = findArtifactById(this.db, pointer.artifactId) as ReleaseArtifactRow
    const activeVersion = parseEnterpriseVersion(release.appVersion, release.revision)
    if (activeVersion === undefined) {
      return ok({ updateAvailable: false, isRollback: false, targetKey, currentVersion, release: null })
    }
    const comparison = compareEnterpriseVersion(activeVersion, currentVersion)
    let updateAvailable: boolean
    let isRollback = false
    if (pointer.isRollback === 0) {
      updateAvailable = comparison > 0
    } else {
      updateAvailable = comparison !== 0
      isRollback = comparison < 0
    }
    if (!updateAvailable) {
      return ok({ updateAvailable: false, targetKey, currentVersion, release: null })
    }
    return ok({
      updateAvailable: true,
      isRollback,
      targetKey,
      currentVersion,
      release: {
        releaseId: release.id,
        appVersion: release.appVersion,
        revision: release.revision,
        displayVersion: release.displayVersion,
        releaseNotes: release.releaseNotes,
        publishedAt: release.publishedAt as number,
        artifact: {
          artifactId: artifact.id,
          targetKey: artifact.targetKey as ClientReleaseTargetKey,
          filename: artifact.filename,
          sizeBytes: artifact.sizeBytes,
          sha256: artifact.sha256,
          downloadPath: '/updates/artifacts/' + artifact.id + '/download',
        },
      },
    })
  }

  /**
   * Resolve a published artifact to a validated real path inside the release storage root.
   * @param artifactId - Artifact identifier from the download route.
   * @returns Validated file metadata, or undefined when unpublished, missing, or unsafe.
   */
  async resolvePublishedArtifact(artifactId: string): Promise<ResolvedReleaseDownload | undefined> {
    const artifact = findPublishedArtifactById(this.db, artifactId)
    if (artifact === undefined) return undefined
    const rootReal = await realpath(this.releasesDir)
    const candidate = resolve(rootReal, artifact.relativePath)
    let fileReal: string
    try {
      fileReal = await realpath(candidate)
    } catch {
      return undefined
    }
    if (fileReal !== rootReal && !fileReal.startsWith(rootReal + sep)) return undefined
    const info = await stat(fileReal)
    if (!info.isFile()) return undefined
    return { filename: artifact.filename, path: fileReal, size: info.size, mtimeMs: info.mtimeMs }
  }
}
