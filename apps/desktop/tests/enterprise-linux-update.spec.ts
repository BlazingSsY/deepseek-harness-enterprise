import { ChildProcess, spawn as nodeSpawn, type SpawnOptions } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer as createHttpServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { DesktopUpdateState } from '../src/ipc.ts'
import {
  EnterpriseDesktopUpdater,
  EnterpriseUpdateClient,
  buildEnterpriseHttpsRequestOptions,
  loadEnterpriseUpdateConfig,
  parseEnterpriseApplicationVersion,
  resolveLinuxEnterpriseTargetKey,
  type EnterpriseUpdateRelease,
} from '../src/enterprise-update-client.ts'
import {
  LinuxEnterpriseInstaller, ROOT_DEB_INSTALL_SCRIPT, appImageUpdateTempPath, stripAppImageEnvironment,
  type LinuxSpawnProcess,
} from '../src/linux-enterprise-installer.ts'

const TEMP_PREFIX = 'dsh-enterprise-update-'
const CERT = readFileSync(fileURLToPath(new URL('../../../packages/llm/llm-pi-ai/tests/fixtures/self-signed-cert.pem', import.meta.url)))
const KEY = readFileSync(fileURLToPath(new URL('../../../packages/llm/llm-pi-ai/tests/fixtures/self-signed-key.pem', import.meta.url)))
const REVISION_FIELD = 'dshKylinRevision'

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), TEMP_PREFIX))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

interface ServerRequest {
  readonly url: string
  readonly headers: IncomingHttpHeaders
}

interface TestServer {
  readonly origin: string
  readonly requests: ServerRequest[]
}

async function startServer(handler: (request: IncomingMessage, response: ServerResponse) => void, secure = false): Promise<TestServer> {
  const requests: ServerRequest[] = []
  const listener = (request: IncomingMessage, response: ServerResponse): void => {
    requests.push({ url: request.url ?? '', headers: request.headers })
    handler(request, response)
  }
  const server = secure ? createHttpsServer({ cert: CERT, key: KEY }, listener) : createHttpServer(listener)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { resolve() })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('test server has no TCP address')
  onTestFinished(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => { if (error === undefined) resolve(); else reject(error) })
    })
  })
  return { origin: `${secure ? 'https' : 'http'}://127.0.0.1:${String(address.port)}`, requests }
}

function makeRelease(targetKey: string, bytes: Buffer, overrides: Partial<EnterpriseUpdateRelease> = {}): EnterpriseUpdateRelease {
  const filename = overrides.artifact?.filename ?? 'pkg-0.1.1-kylin.19.deb'
  const artifactId = overrides.artifact?.artifactId ?? `art_${'a'.repeat(32)}`
  return {
    releaseId: `rel_${'b'.repeat(32)}`,
    appVersion: '0.1.1',
    revision: 19,
    displayVersion: '0.1.1-kylin.19',
    releaseNotes: '修复内网更新问题',
    publishedAt: 1_766_000_000_000,
    ...overrides,
    artifact: {
      artifactId,
      targetKey,
      filename,
      sizeBytes: bytes.length,
      sha256: sha256(bytes),
      downloadPath: `/updates/artifacts/${artifactId}/download`,
      ...overrides.artifact,
    },
  }
}

function jsonResponse(response: ServerResponse, body: unknown): void {
  response.writeHead(200, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}

function currentVersion(revision = 18): { appVersion: string; revision: number; displayVersion: string } {
  return {
    appVersion: '0.1.1', revision,
    displayVersion: revision > 0 ? `0.1.1-kylin.${String(revision)}` : '0.1.1',
  }
}

function testClientConfig(origin: string, overrides: Partial<{ gatewayBase: string; clientKey: string; caPem: string }> = {}) {
  return {
    gatewayBase: overrides.gatewayBase ?? origin,
    clientKey: overrides.clientKey ?? 'k-config-fixture',
    caPem: overrides.caPem ?? CERT.toString('utf8'),
  }
}

function publishStates(): { states: DesktopUpdateState[]; publish: (state: DesktopUpdateState) => DesktopUpdateState } {
  const states: DesktopUpdateState[] = []
  return { states, publish: (state) => { states.push(state); return state } }
}

interface SpawnRecord {
  readonly command: string
  readonly args: readonly string[]
  readonly options: SpawnOptions
  readonly child: ChildProcess & { unref: ReturnType<typeof vi.fn> }
}

type SpawnOutcome = { code?: number | null; signal?: NodeJS.Signals | null; error?: Error } | undefined

function spawnMock(
  handler: (command: string, args: readonly string[], options: SpawnOptions) => SpawnOutcome,
) {
  const calls: SpawnRecord[] = []
  const spawnProcess: LinuxSpawnProcess = (command, args, options) => {
    const child = Object.assign(new ChildProcess(), { unref: vi.fn() })
    calls.push({ command, args, options, child })
    const outcome = handler(command, args, options)
    if (outcome !== undefined) {
      queueMicrotask(() => {
        if (outcome.error !== undefined) child.emit('error', outcome.error)
        else child.emit('exit', outcome.code === undefined ? 0 : outcome.code, outcome.signal ?? null)
      })
    }
    return child
  }
  return { spawnProcess, calls }
}

async function cachedPackage(directory: string, bytes: Buffer, name = 'update.deb'): Promise<{ path: string; digest: string }> {
  const path = join(directory, name)
  await writeFile(path, bytes)
  return { path, digest: sha256(bytes) }
}

describe('enterprise update configuration and version parsing', () => {
  it('loads enterprise.json and sibling ca.pem, and requires explicit loopback permission for HTTP', async () => {
    const root = await tempDirectory()
    const directory = join(root, 'runtime', 'enterprise')
    await mkdir(directory, { recursive: true })
    const configPath = join(directory, 'enterprise.json')
    const caPath = join(directory, 'ca.pem')
    const base = { schema: 1, authBase: 'https://auth.intra.test', gatewayBase: 'https://gw.intra.test/v1', clientKey: 'k-config-fixture' }
    await writeFile(configPath, JSON.stringify(base))
    await writeFile(caPath, CERT)
    expect(loadEnterpriseUpdateConfig({ resourcesPath: root })).toEqual({
      gatewayBase: 'https://gw.intra.test/v1', clientKey: 'k-config-fixture', caPem: CERT.toString('utf8'),
    })
    const loopbackGateway = ['http://', '127.0.0.1:8080'].join('')
    const privateGateway = ['http://', '10.0.0.1:8080'].join('')
    await writeFile(configPath, JSON.stringify({ ...base, gatewayBase: loopbackGateway }))
    expect(loadEnterpriseUpdateConfig({ resourcesPath: root })).toBeUndefined()
    expect(loadEnterpriseUpdateConfig({ resourcesPath: root, allowInsecureLoopback: true })).toMatchObject({
      gatewayBase: loopbackGateway, clientKey: 'k-config-fixture',
    })
    await writeFile(configPath, JSON.stringify({ ...base, gatewayBase: privateGateway }))
    expect(loadEnterpriseUpdateConfig({ resourcesPath: root, allowInsecureLoopback: true })).toBeUndefined()
    await writeFile(configPath, JSON.stringify(base))
    await rm(caPath)
    expect(loadEnterpriseUpdateConfig({ resourcesPath: root })).toBeUndefined()
    const override = join(root, 'override.json')
    await writeFile(override, JSON.stringify(base))
    await writeFile(join(root, 'ca.pem'), CERT)
    expect(loadEnterpriseUpdateConfig({ resourcesPath: join(root, 'missing'), environment: { DSH_DESKTOP_ENTERPRISE_CONFIG: override } }))
      .toMatchObject({ gatewayBase: 'https://gw.intra.test/v1' })
  })

  it('parses base, revision, and frozen target keys', () => {
    expect(parseEnterpriseApplicationVersion({ version: '0.1.1', [REVISION_FIELD]: 18 })).toEqual({
      appVersion: '0.1.1', revision: 18, displayVersion: '0.1.1-kylin.18',
    })
    expect(parseEnterpriseApplicationVersion({ version: 'v0.1.1' })).toEqual({
      appVersion: '0.1.1', revision: 0, displayVersion: '0.1.1',
    })
    expect(parseEnterpriseApplicationVersion({ version: '0.1.1-kylin.19' })).toEqual({
      appVersion: '0.1.1', revision: 19, displayVersion: '0.1.1-kylin.19',
    })
    expect(parseEnterpriseApplicationVersion({ version: '0.1.2', dshKylinVersion: '0.1.2-kylin' })).toEqual({
      appVersion: '0.1.2', revision: 0, displayVersion: '0.1.2',
    })
    expect(resolveLinuxEnterpriseTargetKey('x64', 'deb')).toBe('kylin-x64-deb')
    expect(resolveLinuxEnterpriseTargetKey('x64', 'appimage')).toBe('kylin-x64-appimage')
    expect(resolveLinuxEnterpriseTargetKey('arm64', 'deb')).toBe('kylin-arm64-deb')
    expect(resolveLinuxEnterpriseTargetKey('arm64', 'appimage')).toBe('kylin-arm64-appimage')
    expect(resolveLinuxEnterpriseTargetKey('ia32', 'deb')).toBeUndefined()
  })

  it('checks for updates cleanly from fixed -kylin 0.1.2 (revision 0) manifest metadata', async () => {
    const fixedCurrent = parseEnterpriseApplicationVersion({ version: '0.1.2', dshKylinVersion: '0.1.2-kylin' })
    expect(fixedCurrent).toEqual({ appVersion: '0.1.2', revision: 0, displayVersion: '0.1.2' })
    const targetKey = 'kylin-x64-appimage'
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      expect(url.pathname).toBe('/updates/check')
      expect(url.searchParams.get('targetKey')).toBe(targetKey)
      expect(url.searchParams.get('appVersion')).toBe('0.1.2')
      expect(url.searchParams.get('revision')).toBe('0')
      jsonResponse(response, {
        updateAvailable: false,
        isRollback: false,
        targetKey,
        currentVersion: fixedCurrent,
        release: null,
      })
    })
    const root = await tempDirectory()
    const client = new EnterpriseUpdateClient({
      config: testClientConfig(server.origin), userData: root, targetKey, currentVersion: fixedCurrent,
    })
    const checked = await client.check()
    expect(checked.result.updateAvailable).toBe(false)
    expect(checked.result.release).toBeNull()
  })
})

describe('enterprise update client', () => {
  it('uses strict HTTPS with the CA certificate, sends X-DSH-Client-Key, and handles upgrade and rollback metadata', async () => {
    const bytes = Buffer.from('enterprise deb bytes')
    const targetKey = 'kylin-x64-deb'
    let mode: 'upgrade' | 'rollback' = 'upgrade'
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? '/', 'https://127.0.0.1')
      expect(url.pathname).toBe('/updates/check')
      expect(url.searchParams.get('targetKey')).toBe(targetKey)
      expect(url.searchParams.get('appVersion')).toBe('0.1.1')
      expect(url.searchParams.get('revision')).toBe(mode === 'upgrade' ? '18' : '19')
      const revision = mode === 'upgrade' ? 19 : 17
      const release = makeRelease(targetKey, bytes, {
        revision,
        displayVersion: `0.1.1-kylin.${String(revision)}`,
        artifact: {
          artifactId: `art_${'c'.repeat(32)}`, targetKey, filename: `installer-${String(revision)}.deb`,
          sizeBytes: bytes.length, sha256: sha256(bytes), downloadPath: `/updates/artifacts/art_${'c'.repeat(32)}/download`,
        },
      })
      jsonResponse(response, {
        updateAvailable: true,
        isRollback: mode === 'rollback',
        targetKey,
        currentVersion: currentVersion(mode === 'upgrade' ? 18 : 19),
        release,
      })
    }, true)
    const root = await tempDirectory()
    const headers = { 'X-DSH-Client-Key': 'k-config-fixture', Accept: 'application/json' }
    expect(buildEnterpriseHttpsRequestOptions(new URL(`${server.origin}/updates/check?x=1`), headers, CERT.toString('utf8'))).toMatchObject({
      protocol: 'https:', hostname: '127.0.0.1', path: '/updates/check?x=1', method: 'GET',
      headers, ca: CERT.toString('utf8'), rejectUnauthorized: true,
    })
    const client = new EnterpriseUpdateClient({
      config: testClientConfig(server.origin), userData: root, targetKey, currentVersion: currentVersion(18),
    })
    const upgrade = await client.check()
    expect(upgrade.result.updateAvailable).toBe(true)
    expect(upgrade.result.isRollback).toBe(false)
    expect(upgrade.result.release?.displayVersion).toBe('0.1.1-kylin.19')
    expect(server.requests[0]?.headers['x-dsh-client-key']).toBe('k-config-fixture')

    mode = 'rollback'
    const rollbackClient = new EnterpriseUpdateClient({
      config: testClientConfig(server.origin), userData: root, targetKey, currentVersion: currentVersion(19),
    })
    const rollback = await rollbackClient.check()
    expect(rollback.result.updateAvailable).toBe(true)
    expect(rollback.result.isRollback).toBe(true)
    expect(rollback.result.release?.displayVersion).toBe('0.1.1-kylin.17')
  })

  it('streams a download to cache, verifies SHA-256, reuses the cache, and removes older target files', async () => {
    const bytes = Buffer.from('appimage-binary-content')
    const targetKey = 'kylin-x64-appimage'
    const release = makeRelease(targetKey, bytes, {
      artifact: {
        artifactId: `art_${'d'.repeat(32)}`, targetKey, filename: 'jz-harness-0.1.1-kylin.19-x86_64.AppImage',
        sizeBytes: bytes.length, sha256: sha256(bytes), downloadPath: `/updates/artifacts/art_${'d'.repeat(32)}/download`,
      },
    })
    const server = await startServer((request, response) => {
      if ((request.url ?? '').startsWith('/updates/check')) {
        jsonResponse(response, {
          updateAvailable: true, isRollback: false, targetKey, currentVersion: currentVersion(18), release,
        })
        return
      }
      expect(request.url).toBe(release.artifact.downloadPath)
      expect(request.headers['x-dsh-client-key']).toBe('k-config-fixture')
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      response.end(bytes)
    })
    const root = await tempDirectory()
    const client = new EnterpriseUpdateClient({
      config: testClientConfig(server.origin), userData: root, targetKey, currentVersion: currentVersion(18),
    })
    const cacheDir = join(root, 'enterprise-updates', targetKey)
    await mkdir(cacheDir, { recursive: true })
    await writeFile(join(cacheDir, `art_${'e'.repeat(32)}-old.AppImage`), 'old-cache')
    const checked = await client.check()
    expect(checked.cachedPath).toBeUndefined()
    expect(checked.result.release).toEqual(release)
    const progress: number[] = []
    const cachedPath = await client.download(release, percent => progress.push(percent))
    expect(cachedPath).toBe(join(cacheDir, `${release.artifact.artifactId}-${release.artifact.filename}`))
    expect(await readFile(cachedPath)).toEqual(bytes)
    expect(JSON.parse(await readFile(`${cachedPath}.meta.json`, 'utf8'))).toEqual({
      artifactId: release.artifact.artifactId,
      displayVersion: release.displayVersion,
      sha256: release.artifact.sha256,
      sizeBytes: release.artifact.sizeBytes,
    })
    expect(progress.at(-1)).toBe(100)
    expect((await readdir(cacheDir)).sort()).toEqual([
      `${release.artifact.artifactId}-${release.artifact.filename}`,
      `${release.artifact.artifactId}-${release.artifact.filename}.meta.json`,
    ])

    const downloadRequests = server.requests.filter(entry => !entry.url.startsWith('/updates/check')).length
    const updates = publishStates()
    const installer = new LinuxEnterpriseInstaller({
      spawnProcess: spawnMock(() => undefined).spawnProcess, exitProcess: vi.fn(),
    })
    const updater = new EnterpriseDesktopUpdater({
      client: new EnterpriseUpdateClient({
        config: testClientConfig(server.origin), userData: root, targetKey, currentVersion: currentVersion(18),
      }),
      installer, currentVersion: currentVersion(18), targetKey, edition: 'appimage',
      appImagePath: '/tmp/jz-harness.AppImage', environment: { APPIMAGE: '/tmp/jz-harness.AppImage' },
      publish: updates.publish, prepareInstall: async () => undefined,
    })
    const state = await updater.check(true)
    expect(state).toEqual({ phase: 'ready', version: '0.1.1-kylin.19' })
    expect(await updater.download('0.1.1-kylin.19')).toEqual({ phase: 'ready', version: '0.1.1-kylin.19' })
    expect(server.requests.filter(entry => !entry.url.startsWith('/updates/check'))).toHaveLength(downloadRequests)
    updater.dispose()
  })

  it('rejects a SHA-256 mismatch, deletes the partial file, and publishes a download error without auto-install', async () => {
    const bytes = Buffer.from('corrupted-package')
    const targetKey = 'kylin-x64-deb'
    const release = makeRelease(targetKey, bytes, {
      artifact: {
        artifactId: `art_${'f'.repeat(32)}`, targetKey, filename: 'bad.deb', sizeBytes: bytes.length,
        sha256: '0'.repeat(64), downloadPath: `/updates/artifacts/art_${'f'.repeat(32)}/download`,
      },
    })
    const server = await startServer((request, response) => {
      if ((request.url ?? '').startsWith('/updates/check')) {
        jsonResponse(response, {
          updateAvailable: true, isRollback: false, targetKey, currentVersion: currentVersion(18), release,
        })
        return
      }
      response.writeHead(200)
      response.end(bytes)
    })
    const root = await tempDirectory()
    const updates = publishStates()
    const spawn = spawnMock(() => undefined)
    const updater = new EnterpriseDesktopUpdater({
      client: new EnterpriseUpdateClient({
        config: testClientConfig(server.origin), userData: root, targetKey, currentVersion: currentVersion(18),
      }),
      installer: new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess: vi.fn() }),
      currentVersion: currentVersion(18), targetKey, edition: 'deb',
      publish: updates.publish, prepareInstall: async () => { throw new Error('must not confirm installation') },
    })
    expect(await updater.check(true)).toEqual({ phase: 'available', version: '0.1.1-kylin.19' })
    const state = await updater.download('0.1.1-kylin.19')
    expect(state).toMatchObject({ phase: 'error', failedOperation: 'download', version: '0.1.1-kylin.19' })
    expect(state.message).toContain('SHA-256')
    const cacheDir = join(root, 'enterprise-updates', targetKey)
    expect(await readdir(cacheDir)).toEqual([])
    expect(spawn.calls).toHaveLength(0)
    expect(updates.states.some(entry => entry.phase === 'installing')).toBe(false)
    updater.dispose()
  })

  it('rejects artifactId traversal and filename escapes before writing cache files', async () => {
    const bytes = Buffer.from('payload')
    const targetKey = 'kylin-x64-deb'
    const server = await startServer((request, response) => {
      if ((request.url ?? '').startsWith('/updates/check')) {
        jsonResponse(response, {
          updateAvailable: true, isRollback: false, targetKey, currentVersion: currentVersion(18),
          release: makeRelease(targetKey, bytes, {
            artifact: {
              artifactId: '../../evil', targetKey, filename: 'evil.deb', sizeBytes: bytes.length,
              sha256: sha256(bytes), downloadPath: '/updates/artifacts/../../evil/download',
            },
          }),
        })
        return
      }
      response.writeHead(200)
      response.end(bytes)
    })
    const root = await tempDirectory()
    const client = new EnterpriseUpdateClient({
      config: testClientConfig(server.origin), userData: root, targetKey, currentVersion: currentVersion(18),
    })
    await expect(client.check()).rejects.toThrow(/invalid artifact metadata/u)
    const forged: EnterpriseUpdateRelease = {
      releaseId: `rel_${'a'.repeat(32)}`, appVersion: '0.1.1', revision: 19,
      displayVersion: '0.1.1-kylin.19', releaseNotes: '', publishedAt: 1,
      artifact: {
        artifactId: '../../evil', targetKey, filename: 'evil.deb', sizeBytes: bytes.length,
        sha256: sha256(bytes), downloadPath: '/updates/artifacts/x/download',
      },
    }
    expect(() => client.cachePathFor(forged.artifact)).toThrow(/invalid artifactId/u)
    await expect(client.download(forged, () => undefined)).rejects.toThrow(/invalid artifactId/u)
    expect(await lstat(join(root, 'enterprise-updates')).catch(() => undefined)).toBeUndefined()
    expect(await lstat(join(root, 'evil-evil.deb')).catch(() => undefined)).toBeUndefined()
  })

  it('aborts an idle download after idleTimeoutMs, cleans the partial file, and allows retry', async () => {
    const bytes = Buffer.from('recoverable-update-bytes')
    const targetKey = 'kylin-x64-deb'
    const artifactId = `art_${'9'.repeat(32)}`
    let stall = true
    const server = await startServer((request, response) => {
      if ((request.url ?? '').startsWith('/updates/check')) {
        jsonResponse(response, {
          updateAvailable: true, isRollback: false, targetKey, currentVersion: currentVersion(18),
          release: makeRelease(targetKey, bytes, {
            artifact: {
              artifactId, targetKey, filename: 'update.deb', sizeBytes: bytes.length, sha256: sha256(bytes),
              downloadPath: `/updates/artifacts/${artifactId}/download`,
            },
          }),
        })
        return
      }
      response.writeHead(200)
      if (stall) {
        request.socket.once('close', () => { response.destroy() })
        response.write(bytes.subarray(0, 4))
        return
      }
      response.end(bytes)
    })
    const root = await tempDirectory()
    const updates = publishStates()
    const updater = new EnterpriseDesktopUpdater({
      client: new EnterpriseUpdateClient({
        config: testClientConfig(server.origin), userData: root, targetKey,
        currentVersion: currentVersion(18), idleTimeoutMs: 50,
      }),
      installer: new LinuxEnterpriseInstaller({
        spawnProcess: spawnMock(() => undefined).spawnProcess, exitProcess: vi.fn(),
      }),
      currentVersion: currentVersion(18), targetKey, edition: 'deb',
      publish: updates.publish, prepareInstall: async () => undefined,
    })
    expect(await updater.check(true)).toEqual({ phase: 'available', version: '0.1.1-kylin.19' })
    const timedOut = await updater.download('0.1.1-kylin.19')
    expect(timedOut).toMatchObject({ phase: 'error', failedOperation: 'download', version: '0.1.1-kylin.19' })
    expect(timedOut.message).toContain('timed out')
    const cacheDir = join(root, 'enterprise-updates', targetKey)
    expect(await readdir(cacheDir)).toEqual([])
    stall = false
    expect(await updater.check(true)).toEqual({ phase: 'available', version: '0.1.1-kylin.19' })
    expect(await updater.download('0.1.1-kylin.19')).toEqual({ phase: 'ready', version: '0.1.1-kylin.19' })
    expect(await readFile(join(cacheDir, `${artifactId}-update.deb`))).toEqual(bytes)
    updater.dispose()
  })
})

interface FakeDpkgStub {
  readonly binDir: string
  readonly argsPath: string
  readonly stagedPathFile: string
  readonly copiedPath: string
  readonly dirListingPath: string
  readonly fileListingPath: string
}

async function fakeDpkgStub(directory: string): Promise<FakeDpkgStub> {
  const binDir = join(directory, 'fake-bin')
  await mkdir(binDir)
  const argsPath = join(directory, 'dpkg-args.txt')
  const stagedPathFile = join(directory, 'dpkg-staged-path.txt')
  const copiedPath = join(directory, 'dpkg-copied-package.deb')
  const dirListingPath = join(directory, 'dpkg-dir-listing.txt')
  const fileListingPath = join(directory, 'dpkg-file-listing.txt')
  const dpkg = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" > '${argsPath}'`,
    `printf '%s\\n' "$3" > '${stagedPathFile}'`,
    `cp -- "$3" '${copiedPath}'`,
    `ls -ld "$(dirname "$3")" > '${dirListingPath}'`,
    `ls -ld "$3" > '${fileListingPath}'`,
    'exit "${FAKE_DPKG_EXIT:-0}"',
  ].join('\n') + '\n'
  const dpkgPath = join(binDir, 'dpkg')
  await writeFile(dpkgPath, dpkg)
  await chmod(dpkgPath, 0o755)
  return { binDir, argsPath, stagedPathFile, copiedPath, dirListingPath, fileListingPath }
}

function realRootScriptSpawn(environment: NodeJS.ProcessEnv, cwd: string): LinuxSpawnProcess {
  return (command, args, options) => {
    if (command !== 'pkexec') return nodeSpawn(command, [...args], options)
    const [shell, ...shellArgs] = args
    return nodeSpawn(shell ?? '/bin/sh', [...shellArgs], {
      ...options,
      cwd,
      env: { ...process.env, ...environment },
    })
  }
}

async function runRootScriptDirectly(
  environment: NodeJS.ProcessEnv,
  source: string,
  expected: string,
  cwd: string,
): Promise<{ status: number | null; signal: NodeJS.Signals | null }> {
  const child = nodeSpawn('/bin/sh', ['-eu', '-c', ROOT_DEB_INSTALL_SCRIPT, '_', source, expected], {
    cwd,
    env: { ...process.env, ...environment },
    stdio: 'ignore',
  })
  return await new Promise((resolve) => {
    child.once('error', () => { resolve({ status: null, signal: null }) })
    child.once('close', (status, signal) => { resolve({ status, signal }) })
  })
}

async function stagingDirectories(): Promise<string[]> {
  const entries = await readdir('/tmp').catch(() => [] as string[])
  return entries.filter(name => name.startsWith('dsh-deb-install.')).sort()
}

function expectRootInstallInvocation(cached: { path: string; digest: string }, args: readonly string[]): void {
  expect(args.slice(0, 4)).toEqual(['/bin/sh', '-eu', '-c', ROOT_DEB_INSTALL_SCRIPT])
  expect(args[4]).toBe('_')
  expect(args[5]).toBe(cached.path)
  expect(args[6]).toBe(cached.digest)
  expect(args).toHaveLength(7)
  expect(args[3]).not.toContain(cached.path)
  expect(args[3]).not.toContain(cached.digest)
}

function expectManualDigestGuidance(
  result: Awaited<ReturnType<LinuxEnterpriseInstaller['installDeb']>>,
  cached: { path: string; digest: string },
  reason: 'pkexec-failed' | 'stage-failed' | 'missing-tools',
): void {
  expect('reason' in result ? result.reason : '').toBe(reason)
  const message = 'message' in result ? result.message : ''
  expect(message).toContain(`sha256sum "${cached.path}"`)
  expect(message).toContain(cached.digest)
  expect(message).toContain(`sudo dpkg -i "${cached.path}"`)
  expect(message.indexOf(`sha256sum "${cached.path}"`)).toBeLessThan(message.indexOf(`sudo dpkg -i "${cached.path}"`))
}

describe('linux enterprise installer: DEB', () => {
  it.each([126, 127] as const)('keeps the cache and running session when pkexec is cancelled with code %s', async (code) => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('deb-bytes'))
    const spawn = spawnMock(() => ({ code }))
    const beforeRestart = vi.fn(async () => true)
    const exitProcess = vi.fn()
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart })
    expect(result).toEqual({
      status: 'cancelled', cachedPath: cached.path, message: '已取消授权，更新未安装，当前应用可继续正常使用',
    })
    expect(beforeRestart).not.toHaveBeenCalled()
    expect(exitProcess).not.toHaveBeenCalled()
    expect(await readFile(cached.path)).toEqual(Buffer.from('deb-bytes'))
    expect(spawn.calls).toHaveLength(1)
    expect(spawn.calls[0]).toMatchObject({ command: 'pkexec', options: { stdio: 'ignore' } })
    expectRootInstallInvocation(cached, spawn.calls[0]!.args)
  })

  it('installs first, then stops the Host, relaunches, and exits on pkexec success', async () => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('deb-bytes'))
    const events: string[] = []
    const spawn = spawnMock((command) => {
      events.push(`spawn:${command}`)
      return command === 'pkexec' ? { code: 0 } : undefined
    })
    const beforeRestart = vi.fn(async () => { events.push('beforeRestart'); return true })
    const exitProcess = vi.fn((code: number) => { events.push(`exit:${String(code)}`) })
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart })
    expect(result).toEqual({ status: 'installed' })
    expect(events).toEqual(['spawn:pkexec', 'beforeRestart', 'spawn:/opt/jz-harness/jz-harness', 'exit:0'])
    expect(spawn.calls[0]).toMatchObject({ command: 'pkexec', options: { stdio: 'ignore' } })
    expectRootInstallInvocation(cached, spawn.calls[0]!.args)
    expect(spawn.calls[1]).toMatchObject({
      command: '/opt/jz-harness/jz-harness', args: [], options: { detached: true, stdio: 'ignore' },
    })
    expect(spawn.calls[1]?.child.unref).toHaveBeenCalledOnce()
    expect(await readFile(cached.path)).toEqual(Buffer.from('deb-bytes'))
  })

  it('passes hostile package paths and digests as isolated argv entries without shell interpolation', async () => {
    const directory = await tempDirectory()
    const digest = sha256('deb-bytes')
    const hostileName = 'update $(touch PWNED) `touch PWNED2` ; echo .deb'
    const cached = await cachedPackage(directory, Buffer.from('deb-bytes'), hostileName)
    const spawn = spawnMock(() => ({ code: 0 }))
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess: vi.fn() })
    const result = await installer.installDeb({
      cachedPath: cached.path, expectedSha256: digest, beforeRestart: async () => true,
    })
    expect(result).toEqual({ status: 'installed' })
    expect(spawn.calls).toHaveLength(2)
    expectRootInstallInvocation({ path: cached.path, digest }, spawn.calls[0]!.args)
  })

  it('rejects a root-side checksum mismatch exit code 65 without stopping the Host or relaunching', async () => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('deb-bytes'))
    const spawn = spawnMock(() => ({ code: 65 }))
    const beforeRestart = vi.fn(async () => true)
    const exitProcess = vi.fn()
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart })
    expect(result).toEqual({
      status: 'failed', reason: 'verify', cachedPath: cached.path,
      message: '授权后安装包完整性二次校验失败（SHA-256 不匹配），已中止安装。请重新下载更新。',
    })
    expect(beforeRestart).not.toHaveBeenCalled()
    expect(exitProcess).not.toHaveBeenCalled()
    expect(await readFile(cached.path)).toEqual(Buffer.from('deb-bytes'))
    expect(spawn.calls).toHaveLength(1)
  })

  it('maps root-side staging failure exit code 64 to an explicit stage-failed result', async () => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('deb-bytes'))
    const spawn = spawnMock(() => ({ code: 64 }))
    const beforeRestart = vi.fn(async () => true)
    const exitProcess = vi.fn()
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart })
    expect(result).toEqual({
      status: 'failed', reason: 'stage-failed', cachedPath: cached.path,
      message: `授权后准备临时安装目录或文件失败，更新未安装。请先执行 sha256sum "${cached.path}" 核对摘要是否为 ${cached.digest}，再打开安装包目录并手动执行：sudo dpkg -i "${cached.path}"`,
    })
    expectManualDigestGuidance(result, cached, 'stage-failed')
    expect(beforeRestart).not.toHaveBeenCalled()
    expect(exitProcess).not.toHaveBeenCalled()
    expect(await readFile(cached.path)).toEqual(Buffer.from('deb-bytes'))
    expect(spawn.calls).toHaveLength(1)
  })

  it('maps missing base tool exit code 66 to missing-tools instead of cancellation', async () => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('deb-bytes'))
    const spawn = spawnMock(() => ({ code: 66 }))
    const beforeRestart = vi.fn(async () => true)
    const exitProcess = vi.fn()
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart })
    expect(result.status).toBe('failed')
    expect('reason' in result ? result.reason : '').toBe('missing-tools')
    expectManualDigestGuidance(result, cached, 'missing-tools')
    expect(result.status === 'installed' ? '' : result.message).toContain('缺少安装基础工具')
    expect(result.status === 'installed' ? '' : result.message).toContain(`sudo dpkg -i "${cached.path}"`)
    expect(result.status === 'installed' ? '' : result.cachedPath).toBe(cached.path)
    expect(beforeRestart).not.toHaveBeenCalled()
    expect(exitProcess).not.toHaveBeenCalled()
    expect(await readFile(cached.path)).toEqual(Buffer.from('deb-bytes'))
  })

  it('maps root-side dpkg 126/127 remap exit code 67 to dpkg-failed with sha256sum and sudo guidance', async () => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('deb-bytes'))
    const spawn = spawnMock(() => ({ code: 67 }))
    const beforeRestart = vi.fn(async () => true)
    const exitProcess = vi.fn()
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart })
    expect(result.status).toBe('failed')
    expect('reason' in result ? result.reason : '').toBe('dpkg-failed')
    expect(result.status === 'installed' ? '' : result.message).toContain('dpkg 退出码 67')
    expect(result.status === 'installed' ? '' : result.message).toContain(`sha256sum "${cached.path}"`)
    expect(result.status === 'installed' ? '' : result.message).toContain(cached.digest)
    expect(result.status === 'installed' ? '' : result.message).toContain(`sudo dpkg -i "${cached.path}"`)
    expect(beforeRestart).not.toHaveBeenCalled()
    expect(exitProcess).not.toHaveBeenCalled()
  })

  it('reports a signal-terminated root install with sha256sum and sudo guidance', async () => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('deb-bytes'))
    const spawn = spawnMock(() => ({ code: null, signal: 'SIGKILL' }))
    const beforeRestart = vi.fn(async () => true)
    const exitProcess = vi.fn()
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart })
    expect(result.status).toBe('failed')
    expect('reason' in result ? result.reason : '').toBe('dpkg-failed')
    expect(result.status === 'installed' ? '' : result.message).toContain('安装进程被信号 SIGKILL 中止')
    expect(result.status === 'installed' ? '' : result.message).toContain(`sha256sum "${cached.path}"`)
    expect(result.status === 'installed' ? '' : result.message).toContain(`sudo dpkg -i "${cached.path}"`)
    expect(result.status === 'installed' ? '' : result.cachedPath).toBe(cached.path)
    expect(beforeRestart).not.toHaveBeenCalled()
    expect(exitProcess).not.toHaveBeenCalled()
  })

  it('tells users to verify sha256sum before manual sudo dpkg when pkexec is missing', async () => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('deb-bytes'))
    const spawn = spawnMock(() => ({ error: Object.assign(new Error('spawn pkexec ENOENT'), { code: 'ENOENT' }) }))
    const beforeRestart = vi.fn(async () => true)
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess: vi.fn() })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart })
    expect(result.status).toBe('manual')
    expect('reason' in result ? result.reason : '').toBe('pkexec-missing')
    const message = result.status === 'installed' ? '' : result.message
    expect(message).toContain(`sha256sum "${cached.path}"`)
    expect(message).toContain(cached.digest)
    expect(message.indexOf(`sha256sum "${cached.path}"`)).toBeLessThan(message.indexOf(`sudo dpkg -i "${cached.path}"`))
    expect(beforeRestart).not.toHaveBeenCalled()
    expect(await readFile(cached.path)).toEqual(Buffer.from('deb-bytes'))
  })

  it('tells users to verify sha256sum before manual sudo dpkg when pkexec fails to launch', async () => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('deb-bytes'))
    const spawn = spawnMock(() => ({ error: Object.assign(new Error('spawn pkexec EACCES'), { code: 'EACCES' }) }))
    const beforeRestart = vi.fn(async () => true)
    const exitProcess = vi.fn()
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart })
    expectManualDigestGuidance(result, cached, 'pkexec-failed')
    expect(result.status === 'installed' ? '' : result.message).toContain('无法启动授权安装：spawn pkexec EACCES')
    expect(beforeRestart).not.toHaveBeenCalled()
    expect(exitProcess).not.toHaveBeenCalled()
    expect(await readFile(cached.path)).toEqual(Buffer.from('deb-bytes'))
  })

  it.each([
    ['uppercase digest', 'A'.repeat(64)],
    ['short digest', 'a'.repeat(63)],
    ['non-hex digest', 'g'.repeat(64)],
    ['empty digest', ''],
    ['whitespace digest', ` ${'a'.repeat(64)}`],
  ] as const)('refuses %s before spawning pkexec', async (_label, expectedSha256) => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('deb-bytes'))
    const spawn = spawnMock(() => ({ code: 0 }))
    const beforeRestart = vi.fn(async () => true)
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess: vi.fn() })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256, beforeRestart })
    expect(result).toEqual({
      status: 'failed', reason: 'verify', cachedPath: cached.path,
      message: '安装包校验摘要格式无效。请重新下载更新。',
    })
    expect(spawn.calls).toHaveLength(0)
    expect(beforeRestart).not.toHaveBeenCalled()
  })

  it.each([
    ['relative path', 'relative/update.deb'],
    ['NUL path', '/tmp/update\0.deb'],
  ] as const)('refuses %s before spawning pkexec', async (_label, cachedPath) => {
    const spawn = spawnMock(() => ({ code: 0 }))
    const beforeRestart = vi.fn(async () => true)
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess: vi.fn() })
    const result = await installer.installDeb({ cachedPath, expectedSha256: 'a'.repeat(64), beforeRestart })
    expect(result).toEqual({
      status: 'failed', reason: 'verify', cachedPath,
      message: '更新安装包缓存路径无效。请重新下载更新。',
    })
    expect(spawn.calls).toHaveLength(0)
    expect(beforeRestart).not.toHaveBeenCalled()
  })

  it.each([
    ['missing pkexec', { error: Object.assign(new Error('spawn pkexec ENOENT'), { code: 'ENOENT' }) }, 'manual', '未找到 pkexec'],
    ['failed dpkg', { code: 1 }, 'failed', 'dpkg 退出码 1'],
  ] as const)('keeps the cache and reports sudo guidance when %s', async (_label, outcome, status, message) => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('deb-bytes'))
    const spawn = spawnMock(() => outcome)
    const beforeRestart = vi.fn(async () => true)
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess: vi.fn() })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart })
    expect(result.status).toBe(status)
    expect(result.status === 'installed' ? '' : result.message).toContain(message)
    expect(result.status === 'installed' ? '' : result.message).toContain(`sudo dpkg -i "${cached.path}"`)
    expect(result.status === 'installed' ? '' : result.cachedPath).toBe(cached.path)
    expect(beforeRestart).not.toHaveBeenCalled()
    expect(await readFile(cached.path)).toEqual(Buffer.from('deb-bytes'))
  })

  it.runIf(process.platform !== 'win32')('copies into a root-private 0700 stage, verifies, installs and cleans through the real POSIX script', async () => {
    const directory = await tempDirectory()
    const bytes = Buffer.from('real-deb-bytes')
    const hostileName = 'update $(touch PWNED) `touch PWNED2` ; echo .deb'
    const cached = await cachedPackage(directory, bytes, hostileName)
    await chmod(cached.path, 0o600)
    const stub = await fakeDpkgStub(directory)
    const before = await stagingDirectories()
    const beforeRestart = vi.fn(async () => true)
    const exitProcess = vi.fn()
    const installer = new LinuxEnterpriseInstaller({
      spawnProcess: realRootScriptSpawn({ PATH: `${stub.binDir}${delimiter}${process.env.PATH ?? ''}` }, directory),
      exitProcess,
    })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart })
    expect(result).toEqual({ status: 'installed' })
    expect(beforeRestart).toHaveBeenCalledOnce()
    expect(exitProcess).toHaveBeenCalledWith(0)
    expect(await readFile(stub.copiedPath)).toEqual(bytes)
    expect(await readFile(stub.argsPath, 'utf8')).toContain('-i -- ')
    const staged = (await readFile(stub.stagedPathFile, 'utf8')).trim()
    expect(staged).toMatch(/^\/tmp\/dsh-deb-install\.[^/]+\/package\.deb$/u)
    expect(await readFile(stub.dirListingPath, 'utf8')).toMatch(/^drwx------\s/u)
    expect(await readFile(stub.fileListingPath, 'utf8')).toMatch(/^-rw-------\s/u)
    const stageDir = staged.slice(0, staged.lastIndexOf('/'))
    expect(await lstat(stageDir).catch(() => undefined)).toBeUndefined()
    expect(await stagingDirectories()).toEqual(before)
    expect(((await stat(cached.path)).mode & 0o777)).toBe(0o600)
    expect(await readdir(directory)).not.toContain('PWNED')
    expect(await readdir(directory)).not.toContain('PWNED2')
  })

  it.runIf(process.platform !== 'win32')('aborts with exit 65 when the cache is swapped after pre-check and still cleans the stage', async () => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('verified-bytes'))
    const stub = await fakeDpkgStub(directory)
    const before = await stagingDirectories()
    const beforeRestart = vi.fn(async () => true)
    const exitProcess = vi.fn()
    const shellSpawn = realRootScriptSpawn({ PATH: `${stub.binDir}${delimiter}${process.env.PATH ?? ''}` }, directory)
    const tamperingSpawn: LinuxSpawnProcess = (command, args, options) => {
      if (command === 'pkexec') writeFileSync(cached.path, Buffer.from('swapped-by-attacker'))
      return shellSpawn(command, args, options)
    }
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: tamperingSpawn, exitProcess })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart })
    expect(result).toEqual({
      status: 'failed', reason: 'verify', cachedPath: cached.path,
      message: '授权后安装包完整性二次校验失败（SHA-256 不匹配），已中止安装。请重新下载更新。',
    })
    expect(beforeRestart).not.toHaveBeenCalled()
    expect(exitProcess).not.toHaveBeenCalled()
    expect(await lstat(stub.argsPath).catch(() => undefined)).toBeUndefined()
    expect(await lstat(stub.copiedPath).catch(() => undefined)).toBeUndefined()
    expect(await stagingDirectories()).toEqual(before)
  })

  it.runIf(process.platform !== 'win32')('cleans the root stage when dpkg fails inside the real script', async () => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('dpkg-failure-bytes'))
    const stub = await fakeDpkgStub(directory)
    const before = await stagingDirectories()
    const installer = new LinuxEnterpriseInstaller({
      spawnProcess: realRootScriptSpawn({
        PATH: `${stub.binDir}${delimiter}${process.env.PATH ?? ''}`, FAKE_DPKG_EXIT: '7',
      }, directory),
      exitProcess: vi.fn(),
    })
    const result = await installer.installDeb({
      cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart: async () => true,
    })
    expect(result).toEqual({
      status: 'failed', reason: 'dpkg-failed', cachedPath: cached.path,
      message: `安装更新失败（dpkg 退出码 7）。请先执行 sha256sum "${cached.path}" 核对摘要是否为 ${cached.digest}，再打开安装包目录并手动执行：sudo dpkg -i "${cached.path}"`,
    })
    const staged = (await readFile(stub.stagedPathFile, 'utf8')).trim()
    const stageDir = staged.slice(0, staged.lastIndexOf('/'))
    expect(await lstat(stageDir).catch(() => undefined)).toBeUndefined()
    expect(await stagingDirectories()).toEqual(before)
  })

  it.runIf(process.platform !== 'win32')('maps root-side staging failure to exit 64, cleans the stage, and never calls dpkg', async () => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('staging-failure-bytes'))
    const stub = await fakeDpkgStub(directory)
    const before = await stagingDirectories()
    const beforeRestart = vi.fn(async () => true)
    const exitProcess = vi.fn()
    const shellSpawn = realRootScriptSpawn({ PATH: `${stub.binDir}${delimiter}${process.env.PATH ?? ''}` }, directory)
    const deletingSpawn: LinuxSpawnProcess = (command, args, options) => {
      if (command === 'pkexec') unlinkSync(cached.path)
      return shellSpawn(command, args, options)
    }
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: deletingSpawn, exitProcess })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart })
    expect(result).toEqual({
      status: 'failed', reason: 'stage-failed', cachedPath: cached.path,
      message: `授权后准备临时安装目录或文件失败，更新未安装。请先执行 sha256sum "${cached.path}" 核对摘要是否为 ${cached.digest}，再打开安装包目录并手动执行：sudo dpkg -i "${cached.path}"`,
    })
    expectManualDigestGuidance(result, cached, 'stage-failed')
    expect(beforeRestart).not.toHaveBeenCalled()
    expect(exitProcess).not.toHaveBeenCalled()
    expect(await lstat(stub.argsPath).catch(() => undefined)).toBeUndefined()
    expect(await stagingDirectories()).toEqual(before)
  })

  it.runIf(process.platform !== 'win32')('maps missing base tools to exit 66 instead of bubbling shell 127', async () => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('missing-tools-bytes'))
    const emptyBin = join(directory, 'empty-bin')
    await mkdir(emptyBin)
    const before = await stagingDirectories()
    const beforeRestart = vi.fn(async () => true)
    const exitProcess = vi.fn()
    const installer = new LinuxEnterpriseInstaller({
      spawnProcess: realRootScriptSpawn({ PATH: emptyBin }, directory),
      exitProcess,
    })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart })
    expect(result.status).toBe('failed')
    expect('reason' in result ? result.reason : '').toBe('missing-tools')
    expectManualDigestGuidance(result, cached, 'missing-tools')
    expect(result.status === 'installed' ? '' : result.message).toContain('缺少安装基础工具')
    expect(result.status === 'installed' ? '' : result.message).toContain('sha256sum')
    expect(result.status === 'installed' ? '' : result.message).toContain('dpkg')
    expect(beforeRestart).not.toHaveBeenCalled()
    expect(exitProcess).not.toHaveBeenCalled()
    expect(await stagingDirectories()).toEqual(before)
  })

  it.runIf(process.platform !== 'win32')('maps dpkg exiting 127 inside the real script to a non-cancel dpkg failure', async () => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('dpkg-127-bytes'))
    const stub = await fakeDpkgStub(directory)
    const before = await stagingDirectories()
    const beforeRestart = vi.fn(async () => true)
    const exitProcess = vi.fn()
    const installer = new LinuxEnterpriseInstaller({
      spawnProcess: realRootScriptSpawn({
        PATH: `${stub.binDir}${delimiter}${process.env.PATH ?? ''}`, FAKE_DPKG_EXIT: '127',
      }, directory),
      exitProcess,
    })
    const result = await installer.installDeb({ cachedPath: cached.path, expectedSha256: cached.digest, beforeRestart })
    expect(result.status).toBe('failed')
    expect('reason' in result ? result.reason : '').toBe('dpkg-failed')
    expect(result.status === 'installed' ? '' : result.message).toContain('dpkg 退出码 67')
    expect(result.status === 'installed' ? '' : result.message).not.toContain('取消授权')
    expect(result.status === 'installed' ? '' : result.message).toContain(`sha256sum "${cached.path}"`)
    expect(result.status === 'installed' ? '' : result.message).toContain(`sudo dpkg -i "${cached.path}"`)
    expect(beforeRestart).not.toHaveBeenCalled()
    expect(exitProcess).not.toHaveBeenCalled()
    const staged = (await readFile(stub.stagedPathFile, 'utf8')).trim()
    const stageDir = staged.slice(0, staged.lastIndexOf('/'))
    expect(await lstat(stageDir).catch(() => undefined)).toBeUndefined()
    expect(await stagingDirectories()).toEqual(before)
  })

  it.runIf(process.platform !== 'win32')('returns exact raw POSIX exit codes 64, 65, 66 and 67 with trap cleanup', async () => {
    const directory = await tempDirectory()
    const bytes = Buffer.from('raw-posix-bytes')
    const cached = await cachedPackage(directory, bytes)
    const stub = await fakeDpkgStub(directory)
    const normalEnv = { PATH: `${stub.binDir}${delimiter}${process.env.PATH ?? ''}` }
    const before = await stagingDirectories()

    const missingSource = await runRootScriptDirectly(normalEnv, join(directory, 'missing.deb'), cached.digest, directory)
    expect(missingSource).toEqual({ status: 64, signal: null })
    expect(await lstat(stub.argsPath).catch(() => undefined)).toBeUndefined()
    expect(await stagingDirectories()).toEqual(before)

    const mismatch = await runRootScriptDirectly(normalEnv, cached.path, '0'.repeat(64), directory)
    expect(mismatch).toEqual({ status: 65, signal: null })
    expect(await lstat(stub.argsPath).catch(() => undefined)).toBeUndefined()
    expect(await stagingDirectories()).toEqual(before)

    const emptyBin = join(directory, 'raw-empty-bin')
    await mkdir(emptyBin)
    const missingTools = await runRootScriptDirectly({ PATH: emptyBin }, cached.path, cached.digest, directory)
    expect(missingTools).toEqual({ status: 66, signal: null })
    expect(await lstat(stub.argsPath).catch(() => undefined)).toBeUndefined()
    expect(await stagingDirectories()).toEqual(before)

    const dpkg127 = await runRootScriptDirectly({ ...normalEnv, FAKE_DPKG_EXIT: '127' }, cached.path, cached.digest, directory)
    expect(dpkg127).toEqual({ status: 67, signal: null })
    expect(await readFile(stub.argsPath, 'utf8')).toContain('-i -- ')
    const staged = (await readFile(stub.stagedPathFile, 'utf8')).trim()
    expect(await lstat(staged.slice(0, staged.lastIndexOf('/'))).catch(() => undefined)).toBeUndefined()
    expect(await stagingDirectories()).toEqual(before)
  })

  it.runIf(process.platform !== 'win32')('returns exit 66 when only sha256sum or only dpkg is missing', async () => {
    const directory = await tempDirectory()
    const cached = await cachedPackage(directory, Buffer.from('partial-tools-bytes'))
    const before = await stagingDirectories()
    const makeDummyBin = async (name: string, tools: readonly string[]): Promise<string> => {
      const bin = join(directory, name)
      await mkdir(bin)
      for (const tool of tools) {
        const toolPath = join(bin, tool)
        await writeFile(toolPath, '#!/bin/sh\nexit 0\n')
        await chmod(toolPath, 0o755)
      }
      return bin
    }
    const withoutSha = await makeDummyBin('without-sha-bin', ['mktemp', 'cp', 'chmod', 'awk', 'dpkg'])
    expect(await runRootScriptDirectly({ PATH: withoutSha }, cached.path, cached.digest, directory))
      .toEqual({ status: 66, signal: null })
    const withoutDpkg = await makeDummyBin('without-dpkg-bin', ['mktemp', 'cp', 'chmod', 'sha256sum', 'awk'])
    expect(await runRootScriptDirectly({ PATH: withoutDpkg }, cached.path, cached.digest, directory))
      .toEqual({ status: 66, signal: null })
    expect(await stagingDirectories()).toEqual(before)
  })

  it.runIf(process.platform !== 'win32')('keeps hostile filenames isolated as argv with zero injection artifacts in the real script', async () => {
    const directory = await tempDirectory()
    const bytes = Buffer.from('hostile-real-bytes')
    const hostileName = 'update $(touch PWNED_A) `touch PWNED_B` ; touch PWNED_C ; echo .deb'
    const cached = await cachedPackage(directory, bytes, hostileName)
    const stub = await fakeDpkgStub(directory)
    const before = await stagingDirectories()
    const result = await runRootScriptDirectly({
      PATH: `${stub.binDir}${delimiter}${process.env.PATH ?? ''}`,
    }, cached.path, cached.digest, directory)
    expect(result).toEqual({ status: 0, signal: null })
    expect(await readFile(stub.copiedPath)).toEqual(bytes)
    const staged = (await readFile(stub.stagedPathFile, 'utf8')).trim()
    expect(staged).toMatch(/^\/tmp\/dsh-deb-install\.[^/]+\/package\.deb$/u)
    expect(await lstat(staged.slice(0, staged.lastIndexOf('/'))).catch(() => undefined)).toBeUndefined()
    expect(await stagingDirectories()).toEqual(before)
    const listing = await readdir(directory)
    expect(listing).not.toContain('PWNED_A')
    expect(listing).not.toContain('PWNED_B')
    expect(listing).not.toContain('PWNED_C')
  })
})

describe('linux enterprise installer: AppImage', () => {
  it('performs a same-name atomic replacement, keeps the backup, strips FUSE variables, and relaunches the original path', async () => {
    const directory = await tempDirectory()
    const appImagePath = join(directory, 'JZ Harness.AppImage')
    const oldBytes = Buffer.from('old-appimage')
    const newBytes = Buffer.from('new-appimage-bytes')
    await writeFile(appImagePath, oldBytes)
    const cached = await cachedPackage(directory, newBytes, 'cached.AppImage')
    const environment: NodeJS.ProcessEnv = {
      APPIMAGE: appImagePath, APPDIR: '/tmp/.mount_old', ARGV0: 'AppRun', OWD: '/tmp', KEEP_ME: 'yes',
    }
    let filesDuringStop: string[] = []
    const events: string[] = []
    const spawn = spawnMock((command) => { events.push(`spawn:${command}`); return undefined })
    const beforeRestart = vi.fn(async () => {
      events.push('beforeRestart')
      filesDuringStop = await readdir(directory)
      expect(await readFile(appImagePath)).toEqual(oldBytes)
      return true
    })
    const exitProcess = vi.fn((code: number) => { events.push(`exit:${String(code)}`) })
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess, pid: 4242 })
    const result = await installer.installAppImage({
      cachedPath: cached.path, expectedSha256: cached.digest,
      beforeRestart, edition: 'appimage', appImagePath, environment,
    })
    expect(result).toEqual({ status: 'installed' })
    const tempName = '.JZ Harness.AppImage.update-4242.tmp'
    expect(tempName.endsWith('.AppImage')).toBe(false)
    expect(appImageUpdateTempPath(appImagePath, 4242)).toBe(join(directory, tempName))
    expect(filesDuringStop).toContain(tempName)
    expect(filesDuringStop).not.toContain('JZ Harness.AppImage.bak')
    expect(await readFile(appImagePath)).toEqual(newBytes)
    expect(await readFile(`${appImagePath}.bak`)).toEqual(oldBytes)
    expect(await readdir(directory)).not.toContain(tempName)
    if (process.platform !== 'win32') expect((await stat(appImagePath)).mode & 0o111).not.toBe(0)
    expect(events).toEqual(['beforeRestart', `spawn:${appImagePath}`, 'exit:0'])
    expect(spawn.calls).toHaveLength(1)
    const relaunch = spawn.calls[0]!
    expect(relaunch.args).toEqual([])
    expect(relaunch.options).toMatchObject({ detached: true, stdio: 'ignore' })
    expect(relaunch.options.env).toMatchObject({ KEEP_ME: 'yes' })
    expect(relaunch.options.env).not.toHaveProperty('APPIMAGE')
    expect(relaunch.options.env).not.toHaveProperty('APPDIR')
    expect(relaunch.options.env).not.toHaveProperty('ARGV0')
    expect(relaunch.options.env).not.toHaveProperty('OWD')
    expect(relaunch.child.unref).toHaveBeenCalledOnce()
    expect(stripAppImageEnvironment(environment)).not.toHaveProperty('APPIMAGE')
  })

  it('automatically restores the .bak file when the second rename fails', async () => {
    const directory = await tempDirectory()
    const appImagePath = join(directory, 'Harness.AppImage')
    const oldBytes = Buffer.from('stable-old')
    await writeFile(appImagePath, oldBytes)
    const cached = await cachedPackage(directory, Buffer.from('broken-new'), 'cached.AppImage')
    const renameCalls: Array<[string, string]> = []
    const spawn = spawnMock(() => undefined)
    const exitProcess = vi.fn()
    const installer = new LinuxEnterpriseInstaller({
      spawnProcess: spawn.spawnProcess, exitProcess, pid: 99,
      renameFile: async (from, to) => {
        renameCalls.push([from, to])
        if (from.endsWith('.tmp')) throw new Error('simulated rename failure')
        await rename(from, to)
      },
    })
    const result = await installer.installAppImage({
      cachedPath: cached.path, expectedSha256: cached.digest,
      beforeRestart: async () => true, edition: 'appimage', appImagePath,
      environment: { APPIMAGE: appImagePath },
    })
    expect(result.status).toBe('failed')
    expect(result.status === 'installed' ? '' : result.message).toContain('已自动恢复原版本')
    expect(renameCalls).toHaveLength(3)
    expect(renameCalls[0]).toEqual([appImagePath, `${appImagePath}.bak`])
    expect(renameCalls[1]?.[0].endsWith('.tmp')).toBe(true)
    expect(renameCalls[2]).toEqual([`${appImagePath}.bak`, appImagePath])
    expect(await readFile(appImagePath)).toEqual(oldBytes)
    expect(await readdir(directory)).not.toContain('Harness.AppImage.bak')
    expect(await readdir(directory)).not.toContain('.Harness.AppImage.update-99.tmp')
    expect(spawn.calls).toHaveLength(0)
    expect(exitProcess).not.toHaveBeenCalled()
  })

  it.each([
    ['AppRun', (directory: string) => join(directory, 'AppRun'), { APPIMAGE: 'present' }],
    ['mount path', (directory: string) => join(directory, '.mount_abc', 'Harness.AppImage').replaceAll('\\', '/'), { APPIMAGE: 'present' }],
    ['missing APPIMAGE', (directory: string) => join(directory, 'Harness.AppImage'), {}],
  ] as const)('refuses overwrite for %s and returns the cached package path for folder reveal', async (_label, pathFor, environment) => {
    const directory = await tempDirectory()
    const appImagePath = pathFor(directory)
    const cached = await cachedPackage(directory, Buffer.from('new-bytes'), 'cached.AppImage')
    const beforeRestart = vi.fn(async () => true)
    const spawn = spawnMock(() => undefined)
    const installer = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess: vi.fn() })
    const result = await installer.installAppImage({
      cachedPath: cached.path, expectedSha256: cached.digest,
      beforeRestart, edition: 'appimage', appImagePath, environment: { ...environment },
    })
    expect(result.status).toBe('manual')
    expect(result.status === 'installed' ? '' : result.cachedPath).toBe(cached.path)
    expect(result.status === 'installed' ? '' : result.message).toContain('无法自动替换当前 AppImage')
    expect(beforeRestart).not.toHaveBeenCalled()
    expect(spawn.calls).toHaveLength(0)
  })

  it('falls back safely when the AppImage directory is not writable or the cache checksum mismatches', async () => {
    const directory = await tempDirectory()
    const appImagePath = join(directory, 'Harness.AppImage')
    await writeFile(appImagePath, 'old-bytes')
    const cached = await cachedPackage(directory, Buffer.from('new-bytes'), 'cached.AppImage')
    const beforeRestart = vi.fn(async () => true)
    const spawn = spawnMock(() => undefined)
    const readOnly = new LinuxEnterpriseInstaller({
      spawnProcess: spawn.spawnProcess, exitProcess: vi.fn(), isDirectoryWritable: () => false,
    })
    const blocked = await readOnly.installAppImage({
      cachedPath: cached.path, expectedSha256: cached.digest,
      beforeRestart, edition: 'appimage', appImagePath, environment: { APPIMAGE: appImagePath },
    })
    expect(blocked.status).toBe('manual')
    expect(blocked.status === 'installed' ? '' : blocked.message).toContain('不可写')
    expect(blocked.status === 'installed' ? '' : blocked.cachedPath).toBe(cached.path)
    expect(await readFile(appImagePath, 'utf8')).toBe('old-bytes')
    expect(beforeRestart).not.toHaveBeenCalled()

    const corrupt = new LinuxEnterpriseInstaller({ spawnProcess: spawn.spawnProcess, exitProcess: vi.fn() })
    const mismatch = await corrupt.installAppImage({
      cachedPath: cached.path, expectedSha256: 'f'.repeat(64),
      beforeRestart, edition: 'appimage', appImagePath, environment: { APPIMAGE: appImagePath },
    })
    expect(mismatch.status).toBe('failed')
    expect(mismatch.status === 'installed' ? '' : mismatch.message).toContain('SHA-256')
    expect(await readFile(appImagePath, 'utf8')).toBe('old-bytes')
    expect(beforeRestart).not.toHaveBeenCalled()
    expect(spawn.calls).toHaveLength(0)
    expect((await lstat(appImagePath)).isFile()).toBe(true)
  })

})
