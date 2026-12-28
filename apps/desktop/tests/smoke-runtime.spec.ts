/** Packaged runtime HTTP authentication and Office skill probe results. */

import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { readEnterpriseConfig, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import PluginManager from '@deepseek-ai/dsh-plugin-manager'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as DesktopAuthentication from '@deepseek-ai/dsh-host-authentication-desktop'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { DesktopHostProcessOptions } from '../src/host-process.ts'
import { assertOfficeSkillsLoadable, smokeDesktopRuntime } from '../scripts/smoke-runtime.ts'
import { runtimeFixture } from './runtime-fixture.ts'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const PNPM_BIN = join(REPO_ROOT, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')
const CLI_INSTALL_ANCHOR = join(REPO_ROOT, 'apps', 'cli', 'package.json')
const DEFAULT_POLICY_PATH = join(REPO_ROOT, 'packages', 'boot', 'app-boot', 'resources', 'default-policy.yml')

interface HostConstructorCall {
  readonly node: string
  readonly runtimeDir: string
  readonly projectDir: string
  readonly options: DesktopHostProcessOptions
}

const boundary = vi.hoisted(() => ({
  constructed: [] as HostConstructorCall[],
  start: vi.fn<() => Promise<{ url: string; injections: []; authenticationCookie: string }>>(),
  stop: vi.fn(async () => {}),
  run: vi.fn<(_executable: string, _args: string[], _options: { cwd?: string }) => Promise<{ stdout: string; stderr: string }>>(),
}))
vi.mock('../src/host-process.ts', () => ({
  DesktopHostProcess: class {
    constructor(node: string, runtimeDir: string, projectDir: string, options: DesktopHostProcessOptions = {}) {
      boundary.constructed.push({ node, runtimeDir, projectDir, options })
    }
    start = boundary.start
    stop = boundary.stop
  },
}))
vi.mock('node:child_process', async (importOriginal) => {
  const { promisify } = await import('node:util')
  return { ...await importOriginal<typeof import('node:child_process')>(),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: boundary.run }) }
})
afterEach(() => {
  boundary.constructed.length = 0
  boundary.start.mockReset()
  boundary.stop.mockClear()
  boundary.run.mockReset()
  vi.restoreAllMocks()
})

const loadedSkills = [
  { name: 'office', bytes: 1317 },
]

it('uses the private readiness Cookie for every packaged runtime HTTP probe', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-smoke-auth-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    if (!isAbsolute(root) || dirname(root) !== resolve(tmpdir()) || !basename(root).startsWith('dsh-smoke-auth-')) {
      throw new Error(`refusing unexpected fixture cleanup path: ${root}`)
    }
    await rm(root, { recursive: true, force: true })
  })
  const runtime = runtimeFixture(join(root, 'payload'))
  const resources = join(root, 'runtime')
  const primary = join(resources, 'primary-runtime')
  mkdirSync(primary, { recursive: true })
  writeFileSync(join(primary, 'runtime.json'), JSON.stringify({
    desktopVersion: '1.0.0', platform: process.platform, arch: process.arch,
    python: '3.12.0', pythonPackages: {},
  }))
  const secret = Buffer.alloc(32, 7).toString('base64url')
  const cookie = `dsh-desktop-session=${secret}`
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 }).await()
  await ctx.plugin(Connection).await()
  await ctx.plugin(DesktopAuthentication, { readSecret: () => secret }).await()
  const requests: { path: string | undefined; cookie: string | undefined }[] = []
  ctx.on('webserver/request', async (request, _response, next) => {
    requests.push({ path: request.url, cookie: request.headers.cookie })
    await next()
  })
  ctx.effect(() => ctx.webServer.registerFallback({
    handler(request, response) {
      const path = request.url
      if (path === '/') response.end('<html>packaged fixture</html>')
      else if (path === '/desktop-smoke') response.end('plugin route ready')
      else if (path === '/desktop-smoke-install') response.end('{}')
      else if (path === '/desktop-smoke-installed') response.end('installed plugin ready')
      else if (path === '/desktop-smoke-skills') response.end(JSON.stringify(loadedSkills))
      else if (path?.startsWith('/desktop-smoke-office/')) response.end('%PDF-1.7\nfixture\n%%EOF')
      else if (path?.startsWith('/desktop-smoke-office-operations/')) response.end(JSON.stringify({
        images: ['89504e470d0a1a0a'], converted: '504b0304', recalculated: path.endsWith('/xlsx') ? '504b0304' : null,
      }))
      else response.writeHead(404).end()
    },
  }))
  boundary.start.mockResolvedValue({ url: ctx.webServer.getOrigin(), injections: [], authenticationCookie: cookie })
  let smokeHome: string | undefined
  // Only package-manager and Office subprocess work is substituted; HTTP admission is real.
  boundary.run.mockImplementation(async (_executable, args, options) => {
    if (options.cwd === undefined) {
      const home = args.at(-1)!
      for (const extension of ['docx', 'xlsx', 'pptx']) writeFileSync(join(home, `input.${extension}`), 'fixture')
    } else {
      const home = options.cwd
      smokeHome = home
      const installed = join(home, 'profiles', 'desktop', 'node_modules', 'desktop-installed-smoke-plugin')
      if (args.includes('add')) cpSync(join(home, 'desktop-installed-smoke-plugin'), installed, { recursive: true })
      else {
        if (!args.includes('remove') || !isAbsolute(home) || dirname(home) !== resolve(tmpdir())
          || !basename(home).startsWith('dsh-desktop-smoke-')) throw new Error('unexpected package-manager fixture operation')
        expect(readFileSync(join(installed, 'index.js'), 'utf8')).toContain('installed plugin ready')
        rmSync(installed, { recursive: true })
      }
    }
    return { stdout: '', stderr: '' }
  })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  await smokeDesktopRuntime(join(root, 'payload'), process.execPath, runtime, {}, resources)
  expect(requests.map(request => request.path)).toEqual([
    '/', '/desktop-smoke', '/desktop-smoke-install', '/desktop-smoke-installed', '/desktop-smoke-skills',
    '/desktop-smoke-office/docx', '/desktop-smoke-office/xlsx', '/desktop-smoke-office/pptx',
    '/desktop-smoke-office-operations/docx', '/desktop-smoke-office-operations/xlsx', '/desktop-smoke-office-operations/pptx',
  ])
  expect(requests.every(request => request.cookie === cookie)).toBe(true)
  expect(boundary.stop).toHaveBeenCalledOnce()
  expect(smokeHome).toBeDefined()
  expect(existsSync(smokeHome!)).toBe(false)
})

describe('assertOfficeSkillsLoadable', () => {
  it('accepts the office skill with a nonempty body and no path', () => {
    expect(() => { assertOfficeSkillsLoadable(loadedSkills) }).not.toThrow()
  })

  it('rejects an empty office skill and reports every result', () => {
    const results = [...loadedSkills.map(skill => ({ ...skill, bytes: 0 })), { name: 'other', bytes: 10 }]
    expect(() => { assertOfficeSkillsLoadable(results) }).toThrow(
      `desktop runtime: packaged Office skills are not loadable: ${JSON.stringify(results)}`,
    )
  })

  it('rejects results missing the office skill', () => {
    const results = [{ name: 'office-docx', bytes: 4543 }]
    expect(() => { assertOfficeSkillsLoadable(results) }).toThrow(
      `desktop runtime: packaged Office skills are not loadable: ${JSON.stringify(results)}`,
    )
  })

  it('ignores empty results for skills other than office', () => {
    expect(() => { assertOfficeSkillsLoadable([...loadedSkills, { name: 'other', bytes: 0 }]) }).not.toThrow()
  })
})

function sha256(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function createFixtureResources(root: string): { payload: string; resources: string; runtime: ReturnType<typeof runtimeFixture> } {
  const payload = join(root, 'payload')
  const runtime = runtimeFixture(payload)
  const resources = join(root, 'runtime')
  const primary = join(resources, 'primary-runtime')
  mkdirSync(primary, { recursive: true })
  writeFileSync(join(primary, 'runtime.json'), JSON.stringify({
    desktopVersion: '1.0.0', platform: process.platform, arch: process.arch,
    python: '3.12.0', pythonPackages: {},
  }))
  return { payload, resources, runtime }
}

function mockSubprocessFixture(onSmokeHome?: (home: string) => void): void {
  boundary.run.mockImplementation(async (_executable, args, options) => {
    if (options.cwd === undefined) {
      const home = args.at(-1)!
      for (const extension of ['docx', 'xlsx', 'pptx']) writeFileSync(join(home, `input.${extension}`), 'fixture')
    } else {
      const home = options.cwd
      onSmokeHome?.(home)
      const installed = join(home, 'profiles', 'desktop', 'node_modules', 'desktop-installed-smoke-plugin')
      if (args.includes('add')) {
        const workspaceYaml = readFileSync(join(home, 'profiles', 'desktop', 'pnpm-workspace.yaml'), 'utf8')
        expect(workspaceYaml).toContain('offline: true')
        cpSync(join(home, 'desktop-installed-smoke-plugin'), installed, { recursive: true })
      } else {
        if (!args.includes('remove') || !isAbsolute(home) || dirname(home) !== resolve(tmpdir())
          || !basename(home).startsWith('dsh-desktop-smoke-')) throw new Error('unexpected package-manager fixture operation')
        expect(readFileSync(join(installed, 'index.js'), 'utf8')).toContain('installed plugin ready')
        rmSync(installed, { recursive: true })
      }
    }
    return { stdout: '', stderr: '' }
  })
}

describe('enterprise embedded mode', () => {
  it('refuses local paths with invalid-spec, installs via real pnpm from local HTTPS /npm/ registry, and leaves enterprise.json untouched', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-smoke-enterprise-'))
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      if (!isAbsolute(root) || dirname(root) !== resolve(tmpdir()) || !basename(root).startsWith('dsh-smoke-enterprise-')) {
        throw new Error(`refusing unexpected fixture cleanup path: ${root}`)
      }
      await rm(root, { recursive: true, force: true })
    })
    const { payload, resources, runtime } = createFixtureResources(root)
    const enterpriseDir = join(resources, 'enterprise')
    mkdirSync(enterpriseDir, { recursive: true })
    const enterpriseConfigPath = join(enterpriseDir, 'enterprise.json')
    const enterpriseConfigContent = `${JSON.stringify({
      schema: 1,
      authBase: 'https://prod-auth.intra.test/auth',
      gatewayBase: 'https://prod-gw.intra.test/v1',
      clientKey: 'k-enterprise-smoke-prod-secret',
    }, undefined, 2)}\n`
    writeFileSync(enterpriseConfigPath, enterpriseConfigContent)
    writeFileSync(join(enterpriseDir, 'policy.yml'), readFileSync(DEFAULT_POLICY_PATH, 'utf8'))
    const initialEnterpriseHash = sha256(enterpriseConfigPath)

    const secret = Buffer.alloc(32, 9).toString('base64url')
    const cookie = `dsh-desktop-session=${secret}`
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 }).await()
    await ctx.plugin(Connection).await()
    await ctx.plugin(DesktopAuthentication, { readSecret: () => secret }).await()

    const requests: string[] = []
    ctx.on('webserver/request', async (request, _response, next) => {
      if (request.url !== undefined) requests.push(request.url)
      await next()
    })

    let smokeHome: string | undefined
    let observedMockAuthBase: string | undefined
    let observedRefusal: { application?: string; changed?: boolean; error?: { code?: string } } | undefined
    let observedInstall: { application?: string; bundle?: string } | undefined
    mockSubprocessFixture((home) => { smokeHome = home })

    boundary.start.mockImplementation(async () => {
      const call = boundary.constructed.at(-1)
      expect(call).toBeDefined()
      const env = call!.options.environment!
      const profile = call!.projectDir
      const home = env.DSH_HOME!
      expect(env.DSH_DESKTOP_ENTERPRISE_CONFIG).toBe(enterpriseConfigPath)
      expect(env.DSH_ENTERPRISE_DEPLOY_PATH).toBe(join(home, 'deploy.yml'))
      expect(env.NODE_EXTRA_CA_CERTS).toBe(join(home, 'smoke-enterprise-ca.pem'))
      expect(env.npm_config_cafile).toBe(join(home, 'smoke-enterprise-ca.pem'))
      expect(existsSync(env.NODE_EXTRA_CA_CERTS!)).toBe(true)

      // Pre-start workspace YAML must have cleared `offline: true` while keeping `updateNotifier: false`.
      const workspaceYaml = readFileSync(join(profile, 'pnpm-workspace.yaml'), 'utf8')
      expect(workspaceYaml).not.toMatch(/^\s*offline:\s*true\b/mu)
      expect(workspaceYaml).toContain('updateNotifier: false')

      // Verify generated smoke plugin contains both enterprise refusal and registry install calls.
      const smokePluginSource = readFileSync(join(home, 'desktop-runtime-smoke-plugin', 'index.js'), 'utf8')
      expect(smokePluginSource).toContain('/desktop-smoke-install-refuse')
      expect(smokePluginSource).toContain('installBundle("desktop-installed-smoke-plugin", { enabled: true })')

      // Parse production enterprise.json + temporary deploy.yml through the real enterprise config reader.
      const resolvedEnterprise = readEnterpriseConfig({
        embeddedPath: env.DSH_DESKTOP_ENTERPRISE_CONFIG!,
        deployPath: env.DSH_ENTERPRISE_DEPLOY_PATH!,
      })
      observedMockAuthBase = resolvedEnterprise.authBase
      expect(resolvedEnterprise.authBase).toMatch(/^https:\/\/127\.0\.0\.1:\d+\/auth$/u)
      expect(resolvedEnterprise.gatewayBase).toMatch(/^https:\/\/127\.0\.0\.1:\d+\/v1$/u)
      expect(resolvedEnterprise.clientKey).toBe('k-enterprise-smoke-prod-secret')
      expect(sha256(enterpriseConfigPath)).toBe(initialEnterpriseHash)

      // Mount a real PluginManager backed by real workspace pnpm and the smoke CA.
      const pnpmEnv: Record<string, string> = {}
      for (const key of [
        'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
        'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
        'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'npm_config_cafile',
        'npm_config_store_dir', 'npm_config_enable_global_virtual_store',
        'npm_config_userconfig', 'npm_config_globalconfig',
      ] as const) {
        const value = env[key]
        if (value !== undefined) pnpmEnv[key] = value
      }
      const profileContext: ProfileContext = {
        name: 'desktop',
        startedBundles: ['desktop-runtime-smoke-plugin'],
        dir: profile,
        patchPath: join(profile, 'cordis.patch.yml'),
        installAnchor: CLI_INSTALL_ANCHOR,
        cwd: home,
        home,
        overlayPaths: [],
        telemetryDisabledEnv: '1',
        packageManager: {
          command: process.execPath,
          args: [PNPM_BIN],
          env: pnpmEnv,
        },
      }
      ctx.provide('enterpriseConfig', resolvedEnterprise)
      ctx.provide('profileContext', profileContext)
      const loaderMock: Pick<Context['loader'], 'entries'> = { *entries() {} }
      ctx.provide('loader', loaderMock as Context['loader'])
      await ctx.plugin(PluginManager, {}).await()

      ctx.effect(() => ctx.webServer.register({
        kind: 'exact',
        path: '/desktop-smoke-install-refuse',
        async handler(_request, response) {
          const result = await ctx.pluginManager.installBundle(join(home, 'desktop-installed-smoke-plugin'), { enabled: true })
          observedRefusal = result
          response.end(JSON.stringify(result))
        },
      }))
      ctx.effect(() => ctx.webServer.register({
        kind: 'exact',
        path: '/desktop-smoke-install',
        async handler(_request, response) {
          const result = await ctx.pluginManager.installBundle('desktop-installed-smoke-plugin', { enabled: true })
          observedInstall = result
          if (result.application !== 'failed') {
            const entry = join(profile, 'node_modules', 'desktop-installed-smoke-plugin', 'index.js')
            const installedModule = await import(`${pathToFileURL(entry).href}?t=${String(Date.now())}`) as {
              apply(hostCtx: Context): void
            }
            installedModule.apply(ctx)
          }
          response.end(JSON.stringify(result))
        },
      }))
      ctx.effect(() => ctx.webServer.registerFallback({
        handler(request, response) {
          const path = request.url
          if (path === '/') response.end('<html>enterprise fixture</html>')
          else if (path === '/desktop-smoke') response.end('plugin route ready')
          else if (path === '/desktop-smoke-skills') response.end(JSON.stringify(loadedSkills))
          else if (path?.startsWith('/desktop-smoke-office/')) response.end('%PDF-1.7\nfixture\n%%EOF')
          else if (path?.startsWith('/desktop-smoke-office-operations/')) response.end(JSON.stringify({
            images: ['89504e470d0a1a0a'], converted: '504b0304', recalculated: path.endsWith('/xlsx') ? '504b0304' : null,
          }))
          else response.writeHead(404).end()
        },
      }))

      return { url: ctx.webServer.getOrigin(), injections: [], authenticationCookie: cookie }
    })

    vi.spyOn(console, 'log').mockImplementation(() => {})
    await smokeDesktopRuntime(payload, process.execPath, runtime, {}, resources)

    expect(requests).toEqual([
      '/', '/desktop-smoke', '/desktop-smoke-install-refuse', '/desktop-smoke-install', '/desktop-smoke-installed',
      '/desktop-smoke-skills',
      '/desktop-smoke-office/docx', '/desktop-smoke-office/xlsx', '/desktop-smoke-office/pptx',
      '/desktop-smoke-office-operations/docx', '/desktop-smoke-office-operations/xlsx', '/desktop-smoke-office-operations/pptx',
    ])
    expect(observedRefusal).toMatchObject({ application: 'failed', changed: false, error: { code: 'invalid-spec' } })
    expect(observedInstall).toMatchObject({ bundle: 'desktop-installed-smoke-plugin' })
    expect(observedInstall?.application).not.toBe('failed')
    expect(sha256(enterpriseConfigPath)).toBe(initialEnterpriseHash)
    expect(readFileSync(enterpriseConfigPath, 'utf8')).toBe(enterpriseConfigContent)
    expect(boundary.stop).toHaveBeenCalledOnce()
    expect(smokeHome).toBeDefined()
    expect(existsSync(smokeHome!)).toBe(false)
    expect(observedMockAuthBase).toBeDefined()
    await expect(fetch(`${observedMockAuthBase!}/companies`)).rejects.toThrow()
  }, 60_000)

  it('rejects damaged embedded enterprise.json without leaking clientKey before starting Host', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-smoke-enterprise-bad-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const { payload, resources, runtime } = createFixtureResources(root)
    const enterpriseDir = join(resources, 'enterprise')
    mkdirSync(enterpriseDir, { recursive: true })
    const enterpriseConfigPath = join(enterpriseDir, 'enterprise.json')
    writeFileSync(enterpriseConfigPath, JSON.stringify({
      schema: 1,
      authBase: 'http://insecure.intra.test/auth',
      gatewayBase: 'https://prod-gw.intra.test/v1',
      clientKey: 'k-super-secret-value',
    }))
    const error = await smokeDesktopRuntime(payload, process.execPath, runtime, {}, resources).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(/invalid authBase/u)
    expect((error as Error).message).not.toContain('k-super-secret-value')
    expect(boundary.start).not.toHaveBeenCalled()
  })

  it('fails enterprise smoke when local path refusal does not return invalid-spec and still closes registry server', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-smoke-enterprise-refuse-'))
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })
    const { payload, resources, runtime } = createFixtureResources(root)
    const enterpriseDir = join(resources, 'enterprise')
    mkdirSync(enterpriseDir, { recursive: true })
    const enterpriseConfigPath = join(enterpriseDir, 'enterprise.json')
    writeFileSync(enterpriseConfigPath, JSON.stringify({
      schema: 1,
      authBase: 'https://prod-auth.intra.test/auth',
      gatewayBase: 'https://prod-gw.intra.test/v1',
      clientKey: 'k-enterprise-smoke-refuse-check',
    }))
    const initialHash = sha256(enterpriseConfigPath)
    const secret = Buffer.alloc(32, 11).toString('base64url')
    const cookie = `dsh-desktop-session=${secret}`
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 }).await()
    await ctx.plugin(Connection).await()
    await ctx.plugin(DesktopAuthentication, { readSecret: () => secret }).await()
    ctx.effect(() => ctx.webServer.registerFallback({
      handler(request, response) {
        if (request.url === '/') response.end('<html>enterprise fixture</html>')
        else if (request.url === '/desktop-smoke') response.end('plugin route ready')
        else if (request.url === '/desktop-smoke-install-refuse') response.end(JSON.stringify({ application: 'applied', changed: true }))
        else response.writeHead(404).end()
      },
    }))
    let smokeHome: string | undefined
    mockSubprocessFixture((home) => { smokeHome = home })
    boundary.start.mockResolvedValue({ url: ctx.webServer.getOrigin(), injections: [], authenticationCookie: cookie })
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await expect(smokeDesktopRuntime(payload, process.execPath, runtime, {}, resources))
      .rejects.toThrow(/did not refuse local plugin path with invalid-spec/u)
    expect(sha256(enterpriseConfigPath)).toBe(initialHash)
    expect(boundary.stop).toHaveBeenCalledOnce()
    expect(smokeHome).toBeDefined()
    expect(existsSync(smokeHome!)).toBe(false)
  })
})
