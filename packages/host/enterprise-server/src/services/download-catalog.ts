/** Live discovery, manifest overrides, and serial SHA-256 hashing for client installers. */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import type { Dirent, Stats } from 'node:fs'
import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

/** Fixed identifiers of the six public client download slots. */
export type DownloadSlotId =
  | 'kylin-x64-deb'
  | 'kylin-x64-portable'
  | 'kylin-arm64-deb'
  | 'kylin-arm64-portable'
  | 'windows-x64-setup'
  | 'windows-x64-portable'

/** One installer slot and the physical filename pattern that fills it. */
export interface DownloadSlot {
  /** Stable public slot identifier returned by `/api/downloads`. */
  readonly id: DownloadSlotId
  /** Anchored regular expression with the application version and optional revision groups. */
  readonly pattern: RegExp
}

/** The six standard client installer slots in stable response order. */
export const DOWNLOAD_SLOTS: readonly DownloadSlot[] = [
  {
    id: 'kylin-x64-deb',
    pattern: /^jz-harness_(\d+\.\d+\.\d+)(?:-kylin(?:\.([1-9]\d*))?)?_amd64\.deb$/,
  },
  {
    id: 'kylin-x64-portable',
    pattern: /^jz-harness-(\d+\.\d+\.\d+)(?:-kylin(?:\.([1-9]\d*))?)?-x86_64\.AppImage\.tar\.gz$/,
  },
  {
    id: 'kylin-arm64-deb',
    pattern: /^jz-harness_(\d+\.\d+\.\d+)(?:-kylin(?:\.([1-9]\d*))?)?_arm64\.deb$/,
  },
  {
    id: 'kylin-arm64-portable',
    pattern: /^jz-harness-(\d+\.\d+\.\d+)(?:-kylin(?:\.([1-9]\d*))?)?-arm64\.AppImage\.tar\.gz$/,
  },
  {
    id: 'windows-x64-setup',
    pattern: /^jizai-harness-win(?:dows|7)-(\d+\.\d+\.\d+)-setup-x64\.exe$/i,
  },
  {
    id: 'windows-x64-portable',
    pattern: /^jizai-harness-win(?:dows|7)-(\d+\.\d+\.\d+)-portable-x64\.zip$/i,
  },
]

/** SHA-256 computation state exposed for one package entry. */
export type DownloadSha256Status = 'pending' | 'ready' | 'mismatch'

/** Public metadata for one client installer slot. */
export interface DownloadPackageInfo {
  /** Stable public slot identifier. */
  readonly id: DownloadSlotId
  /** Whether the package is present, not hidden, and not rejected by the manifest. */
  readonly available: boolean
  /** Public download filename (Windows legacy prefixes are normalized to `windows`). */
  readonly filename?: string
  /** Installer size in bytes. */
  readonly size?: number
  /** Lowercase SHA-256 digest once hashed, or null while pending or rejected. */
  readonly sha256?: string | null
  /** SHA-256 computation state for the currently selected file. */
  readonly sha256Status?: DownloadSha256Status
  /** File modification time formatted as an ISO timestamp. */
  readonly updatedAt?: string
  /** Same-origin download URL derived from the public filename. */
  readonly url?: string
}

/** Public `/api/downloads` response payload. */
export interface DownloadCatalogSnapshot {
  /** Highest package version or the manifest version override. */
  readonly version: string
  /** ISO timestamp when this snapshot was generated. */
  readonly generatedAt: string
  /** All six slots in fixed catalog order. */
  readonly packages: readonly DownloadPackageInfo[]
}

/** Resolved physical file backing one whitelisted public download. */
export interface ResolvedDownload {
  /** Slot identifier selected for this download. */
  readonly id: DownloadSlotId
  /** Public filename safe to expose in URLs and headers. */
  readonly filename: string
  /** Physical filename currently present in the downloads directory. */
  readonly physicalFilename: string
  /** Real path validated inside the downloads directory. */
  readonly path: string
  /** Fresh file size in bytes. */
  readonly size: number
  /** Fresh file modification time in Unix milliseconds. */
  readonly mtimeMs: number
}

/** Optional logger subset used by the download catalog. */
export interface DownloadCatalogLogger {
  debug?(...args: unknown[]): void
  warn?(...args: unknown[]): void
  error?(...args: unknown[]): void
}

/** Options controlling manifest handling and diagnostics for {@link DownloadCatalog}. */
export interface DownloadCatalogOptions {
  /** Optional override manifest filename inside the downloads directory. Default: `manifest.json`. */
  readonly manifestFile?: string
  /** Optional logger for discovery, manifest, hashing, and digest mismatch diagnostics. */
  readonly logger?: DownloadCatalogLogger
}

interface ManifestPackageRule {
  filename?: string
  sha256?: string
  readonly hidden: boolean
}

interface ParsedManifest {
  version?: string
  readonly packages: Map<string, ManifestPackageRule>
}

interface ParsedFilename {
  readonly version: string
  readonly versionParts: readonly [number, number, number]
  readonly revision: number
  readonly kylinTagRank: number
  readonly windowsPrefixRank: number
}

interface CandidateFile {
  readonly filename: string
  readonly parsed: ParsedFilename
  readonly realPath: string
  readonly size: number
  readonly mtimeMs: number
}

interface SelectedEntry {
  readonly id: DownloadSlotId
  readonly physicalFilename: string
  readonly publicFilename: string
  readonly available: boolean
  readonly realPath: string
  readonly size: number
  readonly mtimeMs: number
}

interface ScanResult {
  readonly snapshot: DownloadCatalogSnapshot
  readonly selected: ReadonlyMap<DownloadSlotId, SelectedEntry>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read a string error code from an unknown rejection value.
 * @param error - Captured error value.
 * @returns The string code when present.
 */
export function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code: unknown = Reflect.get(error, 'code')
  return typeof code === 'string' ? code : undefined
}

function isInsideRoot(root: string, candidate: string): boolean {
  const fromRoot = relative(root, candidate)
  return fromRoot !== '' && !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith('..' + sep)
}

function compareSemver(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  for (let index = 0; index < 3; index++) {
    const diff = (a[index] as number) - (b[index] as number)
    if (diff !== 0) return diff
  }
  return 0
}

function parseFilename(slot: DownloadSlot, filename: string, match: RegExpExecArray): ParsedFilename | undefined {
  const version = match[1] as string
  const parts = version.split('.').map(part => Number(part))
  if (!parts.every(part => Number.isSafeInteger(part))) return undefined
  const isWindows = slot.id === 'windows-x64-setup' || slot.id === 'windows-x64-portable'
  const revision = isWindows || match[2] === undefined ? 0 : Number(match[2])
  if (!Number.isSafeInteger(revision)) return undefined
  return {
    version,
    versionParts: [parts[0] as number, parts[1] as number, parts[2] as number],
    revision,
    kylinTagRank: !isWindows && /-kylin(?:[._-]|$)/u.test(filename) ? 1 : 0,
    windowsPrefixRank: isWindows && /^jizai-harness-windows-/iu.test(filename) ? 1 : 0,
  }
}

function publicFilenameFor(id: DownloadSlotId, physicalFilename: string, version: string): string {
  if (id === 'windows-x64-setup') return 'jizai-harness-windows-' + version + '-setup-x64.exe'
  if (id === 'windows-x64-portable') return 'jizai-harness-windows-' + version + '-portable-x64.zip'
  return physicalFilename
}

function compareCandidates(a: CandidateFile, b: CandidateFile): number {
  const semver = compareSemver(b.parsed.versionParts, a.parsed.versionParts)
  if (semver !== 0) return semver
  if (a.parsed.revision !== b.parsed.revision) return b.parsed.revision - a.parsed.revision
  if (a.parsed.kylinTagRank !== b.parsed.kylinTagRank) {
    return b.parsed.kylinTagRank - a.parsed.kylinTagRank
  }
  if (a.parsed.windowsPrefixRank !== b.parsed.windowsPrefixRank) {
    return b.parsed.windowsPrefixRank - a.parsed.windowsPrefixRank
  }
  return b.mtimeMs - a.mtimeMs
}

/**
 * Scan a read-only downloads directory, select the newest file per slot,
 * apply optional manifest overrides, and hash selected files serially in the
 * background with an in-memory content cache keyed by realpath, size, and mtime.
 */
export class DownloadCatalog {
  private readonly manifestFile: string
  private readonly logger: DownloadCatalogLogger | undefined
  private readonly hashes = new Map<string, string>()
  private readonly pendingKeys = new Set<string>()
  private readonly activeStreams = new Set<ReturnType<typeof createReadStream>>()
  private readonly loggedMismatches = new Set<string>()
  private queue: Array<{ readonly key: string; readonly path: string }> = []
  private draining = false
  private drainPromise: Promise<void> | undefined
  private manifestWarned = false
  private closed = false

  constructor(private readonly directory: string, options: DownloadCatalogOptions = {}) {
    this.manifestFile = options.manifestFile ?? 'manifest.json'
    this.logger = options.logger
  }

  /**
   * Build the current public catalog snapshot from the directory contents.
   * @returns All six package slots with current availability and digest state.
   */
  async snapshot(): Promise<DownloadCatalogSnapshot> {
    return (await this.scan()).snapshot
  }

  /**
   * Resolve a requested public or legacy physical filename against the current
   * whitelist and revalidate its real path inside the downloads directory.
   * @param filename - Requested filename without path separators.
   * @returns The validated physical download target, or `undefined` when unavailable or unsafe.
   */
  async resolveDownload(filename: string): Promise<ResolvedDownload | undefined> {
    if (filename === '' || filename === '.' || filename.includes('..') || filename.includes('/')
      || filename.includes('\\') || filename.includes('\0')) return undefined
    const { selected } = await this.scan()
    let match: SelectedEntry | undefined
    for (const entry of selected.values()) {
      if (entry.available && (entry.publicFilename === filename || entry.physicalFilename === filename)) {
        match = entry
        break
      }
    }
    if (match === undefined) return undefined
    return {
      id: match.id,
      filename: match.publicFilename,
      physicalFilename: match.physicalFilename,
      path: match.realPath,
      size: match.size,
      mtimeMs: match.mtimeMs,
    }
  }

  /** Stop background hashing, cancel queued work, and await the active stream shutdown. */
  async close(): Promise<void> {
    if (this.closed) {
      await this.drainPromise
      return
    }
    this.closed = true
    this.queue = []
    this.pendingKeys.clear()
    for (const stream of this.activeStreams) stream.destroy()
    await this.drainPromise
  }

  private async scan(): Promise<ScanResult> {
    const generatedAt = new Date().toISOString()
    let rootReal: string
    try {
      rootReal = await realpath(this.directory)
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        this.logger?.warn?.('Download directory cannot be resolved', this.directory, error)
      }
      return this.emptyScan(generatedAt)
    }
    let entries: Dirent[]
    try {
      entries = await readdir(rootReal, { withFileTypes: true })
    } catch (error) {
      this.logger?.warn?.('Download directory cannot be read', this.directory, error)
      return this.emptyScan(generatedAt)
    }

    const manifest = await this.readManifest(rootReal)
    const fileNames = new Set(entries.map(entry => entry.name))
    const selected = new Map<DownloadSlotId, SelectedEntry>()
    const packages: DownloadPackageInfo[] = []
    let latestVersion: string | undefined
    let latestParts: readonly [number, number, number] = [0, 0, 0]

    for (const slot of DOWNLOAD_SLOTS) {
      const rule = manifest?.packages.get(slot.id)
      if (rule?.hidden === true) {
        packages.push({ id: slot.id, available: false })
        continue
      }

      let chosen: CandidateFile | undefined
      if (rule?.filename !== undefined) {
        const match = slot.pattern.exec(rule.filename)
        if (match === null) {
          this.warnManifestOnce('Download manifest filename does not match slot ' + slot.id + ': ' + rule.filename)
        } else if (fileNames.has(rule.filename)) {
          const parsed = parseFilename(slot, rule.filename, match)
          if (parsed === undefined) {
            this.warnManifestOnce('Download manifest filename does not match slot ' + slot.id + ': ' + rule.filename)
          } else {
            const file = await this.resolveRegularFile(rootReal, rule.filename)
            if (file !== undefined) {
              chosen = { filename: rule.filename, parsed, ...file }
            }
          }
        } else {
          packages.push({ id: slot.id, available: false })
          continue
        }
      }

      if (chosen === undefined) {
        const candidates: CandidateFile[] = []
        const ignored: string[] = []
        for (const filename of fileNames) {
          const match = slot.pattern.exec(filename)
          if (match === null) continue
          const parsed = parseFilename(slot, filename, match)
          if (parsed === undefined) continue
          const file = await this.resolveRegularFile(rootReal, filename)
          if (file === undefined) {
            ignored.push(filename)
            continue
          }
          candidates.push({ filename, parsed, ...file })
        }
        candidates.sort(compareCandidates)
        const selectedCandidate = candidates[0]
        chosen = selectedCandidate
        if (selectedCandidate !== undefined && candidates.length > 1) {
          const dropped = candidates.slice(1).map(candidate => candidate.filename)
          this.logger?.debug?.('Download slot ' + slot.id + ' selected ' + selectedCandidate.filename + ', ignored ' + dropped.join(', '))
        }
        if (ignored.length > 0) {
          this.logger?.warn?.('Download slot ' + slot.id + ' rejected files outside the downloads directory: ' + ignored.join(', '))
        }
      }

      if (chosen === undefined) {
        packages.push({ id: slot.id, available: false })
        continue
      }

      const versionOrder = compareSemver(chosen.parsed.versionParts, latestParts)
      if (latestVersion === undefined || versionOrder > 0) {
        latestVersion = chosen.parsed.version
        latestParts = chosen.parsed.versionParts
      }

      const publicFilename = publicFilenameFor(slot.id, chosen.filename, chosen.parsed.version)
      const key = chosen.realPath + '|' + String(chosen.size) + '|' + String(chosen.mtimeMs)
      const digest = this.hashes.get(key)
      if (digest === undefined) this.ensureHash(key, chosen.realPath)
      const updatedAt = new Date(chosen.mtimeMs).toISOString()
      const expected = rule?.sha256

      if (digest !== undefined && expected !== undefined && digest !== expected) {
        const mismatchKey = key + '|' + expected
        if (!this.loggedMismatches.has(mismatchKey)) {
          this.loggedMismatches.add(mismatchKey)
          this.logger?.error?.(
            'Download SHA-256 mismatch for ' + chosen.filename + ': expected ' + expected + ', computed ' + digest,
          )
        }
        selected.set(slot.id, {
          id: slot.id,
          physicalFilename: chosen.filename,
          publicFilename,
          available: false,
          realPath: chosen.realPath,
          size: chosen.size,
          mtimeMs: chosen.mtimeMs,
        })
        packages.push({
          id: slot.id,
          available: false,
          filename: publicFilename,
          size: chosen.size,
          sha256: null,
          sha256Status: 'mismatch',
          updatedAt,
        })
        continue
      }

      if (digest === undefined) {
        selected.set(slot.id, {
          id: slot.id,
          physicalFilename: chosen.filename,
          publicFilename,
          available: false,
          realPath: chosen.realPath,
          size: chosen.size,
          mtimeMs: chosen.mtimeMs,
        })
        packages.push({
          id: slot.id,
          available: false,
          filename: publicFilename,
          size: chosen.size,
          sha256: null,
          sha256Status: 'pending',
          updatedAt,
        })
        continue
      }

      selected.set(slot.id, {
        id: slot.id,
        physicalFilename: chosen.filename,
        publicFilename,
        available: true,
        realPath: chosen.realPath,
        size: chosen.size,
        mtimeMs: chosen.mtimeMs,
      })
      packages.push({
        id: slot.id,
        available: true,
        filename: publicFilename,
        size: chosen.size,
        sha256: digest,
        sha256Status: 'ready',
        updatedAt,
        url: '/downloads/' + encodeURIComponent(publicFilename),
      })
    }

    return {
      snapshot: {
        version: manifest?.version ?? latestVersion ?? '0.1.2',
        generatedAt,
        packages,
      },
      selected,
    }
  }

  private emptyScan(generatedAt: string): ScanResult {
    return {
      snapshot: {
        version: '0.1.2',
        generatedAt,
        packages: DOWNLOAD_SLOTS.map(slot => ({ id: slot.id, available: false })),
      },
      selected: new Map(),
    }
  }

  private async resolveRegularFile(
    rootReal: string,
    filename: string,
  ): Promise<{ realPath: string; size: number; mtimeMs: number } | undefined> {
    try {
      const realPath = await realpath(join(rootReal, filename))
      if (!isInsideRoot(rootReal, realPath)) return undefined
      const info: Stats = await stat(realPath)
      if (!info.isFile()) return undefined
      return { realPath, size: info.size, mtimeMs: info.mtimeMs }
    } catch {
      return undefined
    }
  }

  private async readManifest(rootReal: string): Promise<ParsedManifest | undefined> {
    const manifestPath = join(rootReal, this.manifestFile)
    let realPath: string
    try {
      realPath = await realpath(manifestPath)
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        this.warnManifestOnce('Download manifest cannot be resolved: ' + manifestPath)
      }
      return undefined
    }
    if (!isInsideRoot(rootReal, realPath)) {
      this.warnManifestOnce('Download manifest resolves outside the downloads directory: ' + manifestPath)
      return undefined
    }
    let text: string
    try {
      const info: Stats = await stat(realPath)
      if (!info.isFile()) {
        this.warnManifestOnce('Download manifest is not a regular file: ' + manifestPath)
      }
      text = await readFile(realPath, 'utf8')
    } catch {
      this.warnManifestOnce('Download manifest cannot be read: ' + manifestPath)
      return undefined
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      this.warnManifestOnce('Download manifest is not valid JSON: ' + manifestPath)
      return undefined
    }
    if (!isRecord(raw)) {
      this.warnManifestOnce('Download manifest root must be a JSON object: ' + manifestPath)
      return undefined
    }
    const packages = new Map<string, ManifestPackageRule>()
    const rawPackages = raw['packages']
    if (rawPackages !== undefined) {
      if (!isRecord(rawPackages)) {
        this.warnManifestOnce('Download manifest packages must be a JSON object: ' + manifestPath)
        return undefined
      }
      for (const [id, value] of Object.entries(rawPackages)) {
        if (!isRecord(value)) continue
        const rule: ManifestPackageRule = { hidden: value['hidden'] === true }
        const filename = value['filename']
        if (typeof filename === 'string' && filename !== '') rule.filename = filename
        const sha256 = value['sha256']
        if (typeof sha256 === 'string' && sha256 !== '') {
          const normalized = sha256.trim().toLowerCase()
          if (/^[0-9a-f]{64}$/u.test(normalized)) {
            rule.sha256 = normalized
          } else {
            this.warnManifestOnce('Download manifest contains an invalid sha256 for ' + id + ': ' + sha256)
          }
        }
        packages.set(id, rule)
      }
    }
    const version = typeof raw['version'] === 'string' && raw['version'] !== '' ? raw['version'] : undefined
    this.manifestWarned = false
    return version === undefined ? { packages } : { packages, version }
  }

  private warnManifestOnce(message: string): void {
    if (this.manifestWarned) return
    this.manifestWarned = true
    this.logger?.warn?.(message)
  }

  private ensureHash(key: string, path: string): void {
    if (this.closed || this.hashes.has(key) || this.pendingKeys.has(key)) return
    this.pendingKeys.add(key)
    this.queue.push({ key, path })
    this.scheduleDrain()
  }

  private scheduleDrain(): void {
    if (this.draining || this.closed) return
    this.draining = true
    this.drainPromise = (async () => {
      try {
        while (!this.closed) {
          const job = this.queue.shift()
          if (job === undefined) break
          if (this.hashes.has(job.key)) {
            this.pendingKeys.delete(job.key)
            continue
          }
          try {
            const digest = await this.hashFile(job.path)
            if (!this.isClosed()) this.hashes.set(job.key, digest)
          } catch (error) {
            if (!this.isClosed()) this.logger?.warn?.('Download SHA-256 hashing failed', job.path, error)
          } finally {
            this.pendingKeys.delete(job.key)
          }
        }
      } finally {
        this.draining = false
        this.drainPromise = undefined
      }
    })()
  }

  private isClosed(): boolean {
    return this.closed
  }

  private async hashFile(path: string): Promise<string> {
    const hash = createHash('sha256')
    const stream = createReadStream(path, { highWaterMark: 1 << 20 })
    this.activeStreams.add(stream)
    try {
      const chunks = stream as AsyncIterable<Buffer>
      for await (const chunk of chunks) hash.update(chunk)
    } finally {
      this.activeStreams.delete(stream)
    }
    return hash.digest('hex')
  }
}
