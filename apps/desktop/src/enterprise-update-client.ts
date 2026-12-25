/** Enterprise intranet update client for packaged Linux Desktop builds. */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest, type RequestOptions } from 'node:https'
import { createReadStream } from 'node:fs'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { DesktopUpdateState } from './ipc.ts'
import type { LinuxEnterpriseInstallResult, LinuxEnterpriseInstaller } from './linux-enterprise-installer.ts'

/** Linux package edition selected by the packaged launcher. */
export type LinuxEnterpriseEdition = 'deb' | 'appimage'

/** Fixed enterprise update target identifiers. */
export type LinuxEnterpriseTargetKey =
  | 'kylin-x64-deb'
  | 'kylin-x64-appimage'
  | 'kylin-arm64-deb'
  | 'kylin-arm64-appimage'

/** Validated configuration read from the embedded enterprise resource directory. */
export interface EnterpriseUpdateConfig {
  readonly gatewayBase: string
  readonly clientKey: string
  readonly caPem: string
}

/** Fully normalized installed application version including the Kylin revision. */
export interface EnterpriseVersion {
  readonly appVersion: string
  readonly revision: number
  readonly displayVersion: string
}

/** Artifact metadata returned by the enterprise update service. */
export interface EnterpriseUpdateArtifact {
  readonly artifactId: string
  readonly targetKey: string
  readonly filename: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly downloadPath: string
}

/** Release metadata returned by the enterprise update service. */
export interface EnterpriseUpdateRelease {
  readonly releaseId: string
  readonly appVersion: string
  readonly revision: number
  readonly displayVersion: string
  readonly releaseNotes: string
  readonly publishedAt: number
  readonly artifact: EnterpriseUpdateArtifact
}

/** Normalized response from `GET /updates/check`. */
export interface EnterpriseUpdateCheckResult {
  readonly updateAvailable: boolean
  readonly isRollback: boolean
  readonly targetKey: string
  readonly currentVersion: EnterpriseVersion
  readonly release: EnterpriseUpdateRelease | null
}

/** Options for resolving the embedded configuration path and content. */
export interface LoadEnterpriseUpdateConfigOptions {
  readonly configPath?: string
  readonly caPath?: string
  readonly resourcesPath?: string
  readonly environment?: NodeJS.ProcessEnv
  readonly allowInsecureLoopback?: boolean
}

/** Request options passed to the injectable transport. */
export interface EnterpriseTransportRequestOptions {
  readonly method: 'GET'
  readonly headers: Readonly<Record<string, string>>
  readonly ca?: string
  readonly rejectUnauthorized?: boolean
}

/** Transport abstraction; the default uses node:https with strict certificate verification. */
export type EnterpriseTransport = (
  url: URL,
  options: EnterpriseTransportRequestOptions,
  onResponse: (response: IncomingMessage) => void,
) => ClientRequest

/** Options for one enterprise update client. */
export interface EnterpriseUpdateClientOptions {
  readonly config: EnterpriseUpdateConfig
  readonly userData: string
  readonly targetKey: LinuxEnterpriseTargetKey
  readonly currentVersion: EnterpriseVersion
  readonly transport?: EnterpriseTransport
  /** Idle timeout for check and download requests; each data chunk resets it. */
  readonly idleTimeoutMs?: number
}

interface OpenedEnterpriseResponse {
  readonly response: IncomingMessage
  readonly touch: () => void
  readonly release: () => void
}

/** Options for the coordinator-compatible enterprise updater. */
export interface EnterpriseDesktopUpdaterOptions {
  readonly client: EnterpriseUpdateClient
  readonly installer: LinuxEnterpriseInstaller
  readonly currentVersion: EnterpriseVersion
  readonly targetKey: LinuxEnterpriseTargetKey
  readonly edition: LinuxEnterpriseEdition
  readonly appImagePath?: string
  readonly environment?: NodeJS.ProcessEnv
  readonly publish: (state: DesktopUpdateState) => DesktopUpdateState
  readonly prepareInstall: (version: string, askWhenIdle: boolean) => Promise<(() => Promise<boolean>) | undefined>
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function nonblank(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function parseVersion(value: unknown, field: string): EnterpriseVersion {
  const row = record(value)
  if (row === undefined) throw new Error(`enterprise update: invalid ${field}`)
  const appVersion = nonblank(row.appVersion)
  const revision = row.revision
  const displayVersion = nonblank(row.displayVersion)
  if (appVersion === undefined || displayVersion === undefined
    || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw new Error(`enterprise update: invalid ${field}`)
  }
  return { appVersion, revision, displayVersion }
}

/** Resolve the frozen targetKey for one Linux architecture and package edition. */
export function resolveLinuxEnterpriseTargetKey(arch: string, edition: LinuxEnterpriseEdition): LinuxEnterpriseTargetKey | undefined {
  if (arch !== 'x64' && arch !== 'arm64') return undefined
  return `kylin-${arch}-${edition}`
}

/** Resolve the embedded configuration location, honoring explicit test/development overrides. */
export function resolveEnterpriseUpdateConfigPath(options: LoadEnterpriseUpdateConfigOptions = {}): string {
  if (options.configPath !== undefined && options.configPath.trim() !== '') return resolve(options.configPath)
  const environment = options.environment ?? process.env
  const configured = environment.DSH_DESKTOP_ENTERPRISE_CONFIG
  if (configured !== undefined && configured.trim() !== '') return resolve(configured)
  return join(options.resourcesPath ?? process.resourcesPath, 'runtime', 'enterprise', 'enterprise.json')
}

function validGatewayBase(value: string, allowInsecureLoopback: boolean): boolean {
  let url: URL
  try { url = new URL(value) } catch { return false }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return false
  if (url.protocol === 'https:') return true
  return allowInsecureLoopback && url.protocol === 'http:'
    && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
}

/**
 * Read the embedded enterprise update configuration when both enterprise.json and ca.pem are valid.
 * Missing or incomplete files disable enterprise updates instead of failing startup.
 * @param options - Optional explicit path or environment injection.
 * @returns Validated configuration, or undefined when the installation has no usable update source.
 */
export function loadEnterpriseUpdateConfig(options: LoadEnterpriseUpdateConfigOptions = {}): EnterpriseUpdateConfig | undefined {
  const configPath = resolveEnterpriseUpdateConfigPath(options)
  const caPath = options.caPath ?? join(dirname(configPath), 'ca.pem')
  let configText: string
  let caPem: string
  try {
    configText = readFileSync(configPath, 'utf8')
    caPem = readFileSync(caPath, 'utf8')
  } catch { return undefined }
  if (caPem.trim() === '') return undefined
  let parsed: unknown
  try { parsed = JSON.parse(configText) } catch { return undefined }
  const row = record(parsed)
  if (row === undefined) return undefined
  const gatewayBase = nonblank(row.gatewayBase)
  const clientKey = nonblank(row.clientKey)
  if (gatewayBase === undefined || clientKey === undefined) return undefined
  if (!validGatewayBase(gatewayBase, options.allowInsecureLoopback ?? false)) return undefined
  return Object.freeze({ gatewayBase, clientKey, caPem })
}

/**
 * Parse the packaged application manifest version and optional Kylin revision.
 * @param manifest - Parsed application package.json object.
 * @returns Normalized version with displayVersion carrying `-kylin.<revision>` when present.
 */
export function parseEnterpriseApplicationVersion(manifest: unknown): EnterpriseVersion {
  const row = record(manifest)
  const rawVersion = nonblank(row?.version)?.replace(/^[vV]/u, '')
  if (rawVersion === undefined) throw new Error('enterprise update: application version is missing')
  let appVersion = rawVersion
  let embeddedRevision: number | undefined
  const compound = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)-kylin\.(\d+)$/u.exec(rawVersion)
  if (compound !== null) {
    appVersion = compound[1] as string
    embeddedRevision = Number(compound[2])
  }
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/u.test(appVersion)) {
    throw new Error('enterprise update: application version is invalid')
  }
  const rawRevision = row?.['dshKylinRevision']
  const revision = typeof rawRevision === 'number' && Number.isSafeInteger(rawRevision) && rawRevision >= 0
    ? rawRevision : embeddedRevision ?? 0
  return { appVersion, revision, displayVersion: revision > 0 ? `${appVersion}-kylin.${revision}` : appVersion }
}

/** Build explicit HTTPS request options; certificate verification is never disabled. */
export function buildEnterpriseHttpsRequestOptions(
  url: URL,
  headers: Readonly<Record<string, string>>,
  caPem: string,
): RequestOptions {
  return {
    protocol: 'https:',
    hostname: url.hostname,
    port: url.port === '' ? 443 : Number(url.port),
    path: `${url.pathname}${url.search}`,
    method: 'GET',
    headers: { ...headers },
    ca: caPem,
    rejectUnauthorized: true,
  }
}

function defaultEnterpriseTransport(
  url: URL,
  options: EnterpriseTransportRequestOptions,
  onResponse: (response: IncomingMessage) => void,
): ClientRequest {
  if (url.protocol === 'https:') {
    return httpsRequest(buildEnterpriseHttpsRequestOptions(url, options.headers, options.ca ?? ''), onResponse)
  }
  if (url.protocol === 'http:') {
    return httpRequest(url, { method: options.method, headers: { ...options.headers } }, onResponse)
  }
  throw new Error(`enterprise update: unsupported protocol ${url.protocol}`)
}

const ARTIFACT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u

function safeArtifactFilename(filename: string): string | undefined {
  const base = basename(filename)
  if (base === '' || base === '.' || base === '..' || base !== filename
    || base.includes('/') || base.includes('\\') || /[\x00-\x1f\x7f]/u.test(base)) return undefined
  return base
}

function parseArtifact(value: unknown, targetKey: string): EnterpriseUpdateArtifact {
  const row = record(value)
  if (row === undefined) throw new Error('enterprise update: invalid artifact')
  const artifactId = nonblank(row.artifactId)
  const artifactTarget = nonblank(row.targetKey)
  const filename = nonblank(row.filename)
  const safeFilename = filename === undefined ? undefined : safeArtifactFilename(filename)
  const sha256 = typeof row.sha256 === 'string' ? row.sha256.toLowerCase() : undefined
  const downloadPath = typeof row.downloadPath === 'string' ? row.downloadPath : `/updates/artifacts/${artifactId ?? ''}/download`
  if (artifactId === undefined || !ARTIFACT_ID_PATTERN.test(artifactId)
    || artifactTarget === undefined || artifactTarget !== targetKey || filename === undefined || safeFilename === undefined
    || sha256 === undefined || !/^[0-9a-f]{64}$/u.test(sha256)
    || typeof row.sizeBytes !== 'number' || !Number.isSafeInteger(row.sizeBytes) || row.sizeBytes < 1) {
    throw new Error('enterprise update: invalid artifact metadata')
  }
  return {
    artifactId, targetKey: artifactTarget, filename: safeFilename, sizeBytes: row.sizeBytes, sha256,
    downloadPath: downloadPath.startsWith('/updates/artifacts/') ? downloadPath : `/updates/artifacts/${artifactId}/download`,
  }
}

function parseCheckResult(value: unknown, expectedTarget: string, current: EnterpriseVersion): EnterpriseUpdateCheckResult {
  const row = record(value)
  if (row === undefined || typeof row.updateAvailable !== 'boolean') {
    throw new Error('enterprise update: invalid check response')
  }
  const targetKey = nonblank(row.targetKey)
  if (targetKey !== expectedTarget) throw new Error('enterprise update: check response targetKey mismatch')
  const currentVersion = row.currentVersion === undefined ? current : parseVersion(row.currentVersion, 'currentVersion')
  if (!row.updateAvailable) {
    if (row.release !== null && row.release !== undefined) throw new Error('enterprise update: unexpected release metadata')
    return { updateAvailable: false, isRollback: false, targetKey, currentVersion, release: null }
  }
  const release = record(row.release)
  if (release === undefined) throw new Error('enterprise update: missing release metadata')
  const releaseId = nonblank(release.releaseId)
  const displayVersion = nonblank(release.displayVersion)
  const appVersion = nonblank(release.appVersion)
  if (releaseId === undefined || displayVersion === undefined || appVersion === undefined
    || typeof release.revision !== 'number' || !Number.isSafeInteger(release.revision) || release.revision < 0
    || typeof release.publishedAt !== 'number' || !Number.isSafeInteger(release.publishedAt)
    || (release.releaseNotes !== undefined && typeof release.releaseNotes !== 'string')) {
    throw new Error('enterprise update: invalid release metadata')
  }
  const artifact = parseArtifact(release.artifact, targetKey)
  return {
    updateAvailable: true,
    isRollback: row.isRollback === true,
    targetKey,
    currentVersion,
    release: {
      releaseId, appVersion, revision: release.revision, displayVersion,
      releaseNotes: typeof release.releaseNotes === 'string' ? release.releaseNotes : '',
      publishedAt: release.publishedAt, artifact,
    },
  }
}

/** Enterprise HTTP client with artifact cache verification and streaming SHA-256 checks. */
export class EnterpriseUpdateClient {
  readonly cacheDirectory: string
  private readonly transport: EnterpriseTransport
  private readonly config: EnterpriseUpdateConfig
  private readonly targetKey: LinuxEnterpriseTargetKey
  private readonly currentVersion: EnterpriseVersion
  private readonly idleTimeoutMs: number

  constructor(options: EnterpriseUpdateClientOptions) {
    const idleTimeoutMs = options.idleTimeoutMs ?? 60_000
    if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1) {
      throw new Error('enterprise update: idleTimeoutMs must be a positive integer')
    }
    this.config = options.config
    this.targetKey = options.targetKey
    this.currentVersion = options.currentVersion
    this.transport = options.transport ?? defaultEnterpriseTransport
    this.idleTimeoutMs = idleTimeoutMs
    this.cacheDirectory = resolve(join(options.userData, 'enterprise-updates', options.targetKey))
  }

  /** Cache path for one immutable artifact; safe server filename is prefixed by artifactId. */
  cachePathFor(artifact: EnterpriseUpdateArtifact): string {
    if (!ARTIFACT_ID_PATTERN.test(artifact.artifactId)) throw new Error('enterprise update: invalid artifactId')
    const safeFilename = safeArtifactFilename(artifact.filename)
    if (safeFilename === undefined) throw new Error('enterprise update: invalid artifact filename')
    const directory = resolve(this.cacheDirectory)
    const path = resolve(directory, `${artifact.artifactId}-${safeFilename}`)
    if (dirname(path) !== directory || !path.startsWith(`${directory}${sep}`)) {
      throw new Error('enterprise update: invalid artifact cache path')
    }
    return path
  }

  /** Check the enterprise update service and report a verified local cache hit as ready. */
  async check(): Promise<{ result: EnterpriseUpdateCheckResult; cachedPath?: string }> {
    const url = new URL('/updates/check', this.config.gatewayBase)
    url.searchParams.set('targetKey', this.targetKey)
    url.searchParams.set('appVersion', this.currentVersion.appVersion)
    url.searchParams.set('revision', String(this.currentVersion.revision))
    const body = await this.requestJson(url)
    const result = parseCheckResult(body, this.targetKey, this.currentVersion)
    if (!result.updateAvailable || result.release === null) return { result }
    const cachedPath = await this.verifyCachedArtifact(result.release.artifact)
    if (cachedPath !== undefined) await this.writeMeta(result.release, cachedPath).catch(() => undefined)
    return cachedPath === undefined ? { result } : { result, cachedPath }
  }

  /** Verify one cached artifact against its expected size and SHA-256. */
  async verifyCachedArtifact(artifact: EnterpriseUpdateArtifact): Promise<string | undefined> {
    const path = this.cachePathFor(artifact)
    try {
      const info = await lstat(path)
      if (!info.isFile() || info.size !== artifact.sizeBytes) return undefined
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
      return hash.digest('hex') === artifact.sha256 ? path : undefined
    } catch { return undefined }
  }

  /**
   * Download one verified artifact into the target cache using a resumable `.part` file.
   * @param release - Verified release metadata from check.
   * @param onProgress - Receives 0..100 completion percentages.
   * @returns The final cached package path.
   */
  async download(release: EnterpriseUpdateRelease, onProgress: (percent: number) => void): Promise<string> {
    const artifact = release.artifact
    const cachedPath = this.cachePathFor(artifact)
    await mkdir(this.cacheDirectory, { recursive: true, mode: 0o700 })
    const partPath = `${cachedPath}.part`
    await rm(partPath, { force: true })
    const downloadUrl = new URL(artifact.downloadPath, this.config.gatewayBase)
    const base = new URL(this.config.gatewayBase)
    if (downloadUrl.origin !== base.origin || !downloadUrl.pathname.startsWith('/updates/artifacts/')) {
      throw new Error('enterprise update: invalid artifact download URL')
    }
    const opened = await this.open(downloadUrl, 'application/octet-stream')
    try {
      const { response, touch } = opened
      if (response.statusCode !== 200) {
        response.destroy()
        throw new Error(`enterprise update: download failed with HTTP ${String(response.statusCode ?? 'unknown')}`)
      }
      const hash = createHash('sha256')
      let received = 0
      const meter = new Transform({
        transform(chunk: unknown, _encoding, callback) {
          touch()
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
          received += bytes.length
          if (received > artifact.sizeBytes) {
            callback(new Error('enterprise update: downloaded artifact exceeds declared size'))
            return
          }
          hash.update(bytes)
          onProgress(Math.min(100, Math.round((received / artifact.sizeBytes) * 100)))
          callback(null, bytes)
        },
      })
      await pipeline(response, meter, createWriteStream(partPath, { flags: 'wx', mode: 0o600 }))
      if (received !== artifact.sizeBytes || hash.digest('hex') !== artifact.sha256) {
        throw new Error('更新安装包完整性校验失败（SHA-256 不匹配）')
      }
      const handle = await open(partPath, 'r+')
      try { await handle.sync() }
      finally { await handle.close() }
      await rm(cachedPath, { force: true })
      await rename(partPath, cachedPath)
      await this.writeMeta(release, cachedPath)
      await this.cleanupOldCache(artifact.artifactId, artifact.filename)
      onProgress(100)
      return cachedPath
    } catch (error) {
      await rm(partPath, { force: true })
      throw error
    } finally {
      opened.release()
    }
  }

  private async writeMeta(release: EnterpriseUpdateRelease, cachedPath: string): Promise<void> {
    await mkdir(this.cacheDirectory, { recursive: true, mode: 0o700 })
    const metaPath = `${cachedPath}.meta.json`
    const temporary = `${metaPath}.tmp`
    await writeFile(temporary, JSON.stringify({
      artifactId: release.artifact.artifactId,
      displayVersion: release.displayVersion,
      sha256: release.artifact.sha256,
      sizeBytes: release.artifact.sizeBytes,
    }), { mode: 0o600 })
    await rm(metaPath, { force: true })
    await rename(temporary, metaPath)
  }

  private async cleanupOldCache(artifactId: string, filename: string): Promise<void> {
    const keep = new Set([`${artifactId}-${filename}`, `${artifactId}-${filename}.meta.json`])
    const entries = await readdir(this.cacheDirectory).catch(() => [] as string[])
    for (const entry of entries) {
      if (!keep.has(entry)) await rm(join(this.cacheDirectory, entry), { recursive: true, force: true })
    }
  }

  private open(url: URL, accept: string): Promise<OpenedEnterpriseResponse> {
    return new Promise((resolvePromise, reject) => {
      const headers: Record<string, string> = {
        'X-DSH-Client-Key': this.config.clientKey,
        Accept: accept,
      }
      const options: EnterpriseTransportRequestOptions = url.protocol === 'https:'
        ? { method: 'GET', headers, ca: this.config.caPem, rejectUnauthorized: true }
        : { method: 'GET', headers }
      let request: ClientRequest
      let response: IncomingMessage | undefined
      let settled = false
      let released = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const clear = (): void => {
        if (timer !== undefined) { clearTimeout(timer); timer = undefined }
      }
      const fail = (error: Error): void => {
        if (released) return
        released = true
        clear()
        if (!settled) { settled = true; reject(error) }
        if (response !== undefined) {
          if (!response.destroyed) response.destroy(error)
        } else {
          request.destroy(error)
        }
      }
      const touch = (): void => {
        if (released) return
        clear()
        timer = setTimeout(() => {
          fail(new Error(`enterprise update: request timed out after ${String(this.idleTimeoutMs)}ms`))
        }, this.idleTimeoutMs)
      }
      const release = (): void => { released = true; clear() }
      touch()
      try {
        request = this.transport(url, options, (incoming) => {
          response = incoming
          if (settled || released) { incoming.destroy(); return }
          settled = true
          touch()
          resolvePromise({ response: incoming, touch, release })
        })
      } catch (error) {
        released = true
        clear()
        reject(error instanceof Error ? error : new Error(String(error)))
        return
      }
      request.on('error', (error) => {
        if (!settled) {
          settled = true
          released = true
          clear()
          reject(error)
        } else if (!released) {
          released = true
          clear()
          response?.destroy(error)
        }
      })
      request.end()
    })
  }

  private async requestJson(url: URL): Promise<unknown> {
    const opened = await this.open(url, 'application/json')
    try {
      const { response, touch } = opened
      if (response.statusCode !== 200) {
        response.destroy()
        throw new Error(`enterprise update: check failed with HTTP ${String(response.statusCode ?? 'unknown')}`)
      }
      let text = ''
      await new Promise<void>((resolveText, rejectText) => {
        let finished = false
        const finish = (error?: Error): void => {
          if (finished) return
          finished = true
          if (error === undefined) resolveText(); else rejectText(error)
        }
        response.on('data', (chunk: unknown) => {
          touch()
          text += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
          if (text.length > 1_048_576) {
            const error = new Error('enterprise update: check response is too large')
            response.destroy(error)
            finish(error)
          }
        })
        response.once('end', () => { finish() })
        response.once('error', (error) => { finish(error) })
        response.once('aborted', () => { finish(new Error('enterprise update: response aborted')) })
      })
      try {
        const parsed: unknown = JSON.parse(text)
        return parsed
      } catch { throw new Error('enterprise update: check response is not valid JSON') }
    } finally {
      opened.release()
    }
  }
}

/** DesktopUpdateState-compatible two-stage updater backed by the enterprise service. */
export class EnterpriseDesktopUpdater {
  readonly autoDownload = false
  readonly autoInstallOnAppQuit = false
  private current: DesktopUpdateState = { phase: 'idle' }
  private candidate: EnterpriseUpdateRelease | undefined
  private cachedPath: string | undefined
  private checkResult: EnterpriseUpdateCheckResult | undefined
  private lastInstallResult: LinuxEnterpriseInstallResult | undefined
  private downloaded = false
  private disposed = false
  private checkOperation: Promise<DesktopUpdateState> | undefined
  private downloadOperation: Promise<DesktopUpdateState> | undefined
  private installOperation: Promise<DesktopUpdateState> | undefined

  constructor(private readonly options: EnterpriseDesktopUpdaterOptions) {}

  /** Latest observable state for Web and native update indicators. */
  get state(): DesktopUpdateState { return this.current }

  /** Latest check result, including rollback metadata shown by the native prompt. */
  get lastCheck(): EnterpriseUpdateCheckResult | undefined { return this.checkResult }

  /** Last explicit install outcome; used by the shell to offer folder reveal and cancellation copy. */
  get lastInstall(): LinuxEnterpriseInstallResult | undefined { return this.lastInstallResult }

  /** Normalized installed version including the Kylin revision. */
  get currentVersion(): EnterpriseVersion { return this.options.currentVersion }

  /**
   * Check for an update without downloading it automatically.
   * @param manual - Whether check failures must be published to visible status UI.
   */
  async check(manual = false): Promise<DesktopUpdateState> {
    this.assertLive()
    if (this.downloadOperation !== undefined || this.installOperation !== undefined
      || (this.cachedPath !== undefined && this.current.phase === 'ready')) return this.current
    if (!manual && this.current.phase === 'error' && this.current.failedOperation === 'download') return this.current
    this.checkOperation ??= Promise.resolve().then(() => this.doCheck())
      .finally(() => { this.checkOperation = undefined })
    const result = await this.checkOperation
    if (manual && result.phase === 'error') this.setState(result)
    return result
  }

  /**
   * Download a checked release after explicit user confirmation.
   * @param version - Exact display version shown in the prompt.
   */
  async download(version: string): Promise<DesktopUpdateState> {
    this.assertLive()
    if (this.downloaded || this.installOperation !== undefined) return this.current
    this.downloadOperation ??= Promise.resolve().then(async () => {
      await this.checkOperation
      this.assertLive()
      const release = this.candidate
      if (release === undefined) throw new Error('desktop update: no checked update is available')
      if (version !== release.displayVersion) throw new Error('desktop update: download confirmation is stale')
      const existingCache = this.cachedPath ?? await this.options.client.verifyCachedArtifact(release.artifact)
      if (existingCache !== undefined) {
        this.cachedPath = existingCache
        this.downloaded = true
        return this.setState({ phase: 'ready', version })
      }
      this.setState({ phase: 'downloading', version, percent: 0 })
      try {
        const path = await this.options.client.download(release, (percent) => {
          if (this.disposed) return
          this.setState({ phase: percent >= 100 ? 'verifying' : 'downloading', version, percent })
        })
        this.cachedPath = path
        this.downloaded = true
        return this.setState({ phase: 'ready', version })
      } catch (error) {
        this.downloaded = false
        this.cachedPath = undefined
        return this.setState(this.failure(error, 'download'))
      }
    }).finally(() => { this.downloadOperation = undefined })
    return this.downloadOperation
  }

  /**
   * Install a prepared package after user confirmation; DEB and AppImage adapters own process handoff.
   * @param version - Exact display version of the ready package.
   * @param skipConfirmation - True when the ready dialog already obtained explicit user approval.
   */
  async install(version: string, skipConfirmation = false): Promise<DesktopUpdateState> {
    this.assertLive()
    const release = this.candidate
    if (!this.downloaded || this.cachedPath === undefined || this.downloadOperation !== undefined
      || release === undefined || version !== release.displayVersion) {
      throw new Error('desktop update: confirmed target is not ready')
    }
    this.installOperation ??= Promise.resolve().then(async () => {
      this.lastInstallResult = undefined
      this.setState({ phase: 'installing', version })
      try {
        const stopHost = await this.options.prepareInstall(version, !skipConfirmation)
        if (stopHost === undefined) return this.setState({ phase: 'ready', version })
        this.assertLive()
        const cachedPath = this.cachedPath as string
        const beforeRestart = async (): Promise<boolean> => {
          if (this.disposed) return false
          return stopHost()
        }
        const common = {
          cachedPath, expectedSha256: release.artifact.sha256, beforeRestart,
        }
        const result = this.options.targetKey.endsWith('-deb')
          ? await this.options.installer.installDeb(common)
          : await this.options.installer.installAppImage({
            ...common,
            edition: this.options.edition,
            appImagePath: this.options.appImagePath,
            environment: this.options.environment ?? process.env,
          })
        this.lastInstallResult = result
        if (result.status === 'installed') return this.current
        if (result.status === 'cancelled') return this.setState({ phase: 'ready', version, message: result.message })
        return this.setState(this.failure(new Error(result.message), 'install'))
      } catch (error) {
        if (this.current.phase === 'error' && this.current.failedOperation === 'install') return this.current
        return this.setState(this.failure(error, 'install'))
      }
    }).finally(() => { this.installOperation = undefined })
    return this.installOperation
  }

  /** Prevent late asynchronous results from publishing into a closed shell. */
  dispose(): void {
    this.disposed = true
  }

  private assertLive(): void {
    if (this.disposed) throw new Error('desktop update: coordinator is disposed')
  }

  private setState(state: DesktopUpdateState): DesktopUpdateState {
    if (!this.disposed) {
      this.current = state
      this.options.publish(state)
    }
    return state
  }

  private failure(error: unknown, failedOperation: 'check' | 'download' | 'install'): DesktopUpdateState {
    return {
      phase: 'error', failedOperation,
      ...this.candidate === undefined ? {} : { version: this.candidate.displayVersion },
      message: error instanceof Error ? error.message : String(error),
    }
  }

  private async doCheck(): Promise<DesktopUpdateState> {
    try {
      this.assertLive()
      const { result, cachedPath } = await this.options.client.check()
      this.assertLive()
      this.checkResult = result
      if (!result.updateAvailable || result.release === null) {
        this.candidate = undefined
        this.cachedPath = undefined
        this.downloaded = false
        return this.setState({ phase: 'idle' })
      }
      this.candidate = result.release
      this.cachedPath = cachedPath
      this.downloaded = cachedPath !== undefined
      return this.setState(cachedPath === undefined
        ? { phase: 'available', version: result.release.displayVersion }
        : { phase: 'ready', version: result.release.displayVersion })
    } catch (error) {
      return this.failure(error, 'check')
    }
  }
}
