/** Local plugin installation through the official browser form and two real Host processes. */
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { access, chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium, type Page } from 'playwright'
import { expect, it, onTestFailed, onTestFinished } from 'vitest'
import { materializeTlsFixture } from '../../../packages/host/webserver/tests/tls-fixture.ts'
import { REPO_ROOT, newEnglishPage, saveFailureShot } from './support.ts'

const FIXTURE = fileURLToPath(new URL('./fixtures/plugins/fixture-live-client', import.meta.url))
const PACKAGE = '@fixture/live-client'
const CLIENT_KEY_FIXTURE = 'k-local-plugin-fixture'

interface PluginRuntime {
  executable: string
  args: string[]
  environment: NodeJS.ProcessEnv
  nodeVersion: string
  bundledPnpm: boolean
  appImageRoot: string | undefined
}

async function pluginRuntime(): Promise<PluginRuntime> {
  const appImageRoot = process.env.DSH_WEB_TEST_APPIMAGE_ROOT
  if (appImageRoot === undefined) {
    return { executable: process.execPath, args: [join(REPO_ROOT, 'apps/cli/lib/bin.js')], environment: {},
      nodeVersion: process.versions.node, bundledPnpm: false, appImageRoot: undefined }
  }
  if (process.platform !== 'linux' || !isAbsolute(appImageRoot)) {
    throw new Error('DSH_WEB_TEST_APPIMAGE_ROOT requires Linux and an absolute path to the extracted AppImage root')
  }
  const root = join(appImageRoot, 'resources/app/dsh')
  const descriptor = JSON.parse(await readFile(join(root, 'desktop-runtime.json'), 'utf8')) as {
    platform: string
    arch: string
    release: { nodeVersion: string }
  }
  expect(descriptor.platform, 'AppImage platform must match this Linux runner').toBe(process.platform)
  expect(descriptor.arch, 'AppImage architecture must match this runner').toBe(process.arch)
  expect(descriptor.release.nodeVersion).toMatch(/^\d+\.\d+\.\d+$/u)
  const executable = join(appImageRoot, 'deepseek-harness')
  const cli = join(root, 'node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')
  await Promise.all([executable, cli, join(appImageRoot, 'resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs')]
    .map(path => access(path)))
  return { executable, args: ['--expose-internals', cli], environment: { ELECTRON_RUN_AS_NODE: '1' },
    nodeVersion: descriptor.release.nodeVersion, bundledPnpm: true, appImageRoot }
}

/** A real CLI launcher: no fixture package is preinstalled in its profile. */
class PluginServer {
  private child: ChildProcess | undefined
  private closed: Promise<void> | undefined
  private output = ''

  constructor(
    private readonly world: string,
    private readonly endpoint: string,
    private readonly enterpriseEnv: NodeJS.ProcessEnv,
    private readonly runtime: PluginRuntime,
  ) {}

  async start(): Promise<string> {
    if (this.child !== undefined) throw new Error('Plugin Host is already running')
    this.output = ''
    const ready = Promise.withResolvers<string>()
    const child = spawn(this.runtime.executable, [
      ...this.runtime.args, '--profile', 'web',
      '--patch', join(this.world, 'local-plugin.overlay.json'), '--no-open', '--port', '0',
    ], {
      cwd: this.world,
      env: {
        ...process.env, ...this.runtime.environment, ...this.enterpriseEnv, NODE_OPTIONS: '', NODE_PATH: '',
        DSH_HOME: join(this.world, 'home'), DSH_AGENTS_HOME: join(this.world, 'agents'),
        DSH_BUNDLED_SKILL_DIR: join(this.world, 'skills'), DSH_TELEMETRY_DISABLED: '1',
        DEEPSEEK_API_KEY: 'keyless-local-plugin-fixture', DEEPSEEK_BASE_URL: this.endpoint,
        npm_config_userconfig: join(this.world, 'npmrc'), npm_config_globalconfig: join(this.world, 'npmrc'),
        npm_config_store_dir: join(this.world, 'store'), npm_config_enable_global_virtual_store: 'false',
        npm_config_registry: this.endpoint + '/registry/',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.child = child
    const receive = (data: Buffer): void => {
      this.output += data.toString()
      const url = /dsh web: (http:\/\/[^\s]+)/u.exec(this.output)?.[1]
      if (url !== undefined) ready.resolve(url)
    }
    child.stdout?.on('data', receive)
    child.stderr?.on('data', receive)
    child.once('error', (error) => { ready.reject(error) })
    this.closed = new Promise((resolve) => {
      child.once('close', (code, signal) => {
        ready.reject(new Error(`Plugin Host exited before readiness (${String(code)}, ${String(signal)})\n${this.logs()}`))
        resolve()
      })
    })
    const timer = setTimeout(() => { ready.reject(new Error('Plugin Host readiness timed out\n' + this.logs())) }, 30_000)
    try { return await ready.promise }
    finally { clearTimeout(timer) }
  }

  async stop(): Promise<void> {
    const child = this.child
    if (child === undefined) return
    let forced = false
    const timer = setTimeout(() => { forced = true; child.kill('SIGKILL') }, 15_000)
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      await this.closed
    } finally {
      clearTimeout(timer)
      this.child = undefined
    }
    if (forced) throw new Error('Plugin Host did not stop after SIGTERM\n' + this.logs())
  }

  logs(): string { return this.output.replace(/([?&]token=)[A-Za-z0-9_-]+/gu, '$1<redacted>') }
}

async function assertLivePlugin(page: Page, text = 'Live plugin enabled'): Promise<void> {
  const live = page.locator('[data-live-client]')
  await live.waitFor({ timeout: 30_000 })
  expect(await live.textContent()).toBe(text)
  expect(await live.evaluate(element => getComputedStyle(element).color)).toBe('rgb(12, 34, 56)')
  const previous = await page.evaluate(() => Number(document.documentElement.dataset.liveHits ?? 0))
  await page.evaluate(() => { window.dispatchEvent(new Event('dsh-fixture-ping')) })
  expect(await page.evaluate(() => Number(document.documentElement.dataset.liveHits))).toBe(previous + 1)
}

async function assertLocalDiagnostics(page: Page, runtime: PluginRuntime, endpoint: string, authOrigin: string): Promise<void> {
  // import { en } from '@deepseek-ai/dsh-client-ui-settings-intranet/client/locales'
  // Host-face tests mirror Client-owned copy; see this directory's README.
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  await settings.getByRole('button', { name: 'Intranet diagnostics', exact: true }).click()
  const preview = settings.getByRole('button', { name: /Preview report JSON/u })
  expect(await preview.count()).toBe(0)
  expect(await settings.getByRole('link', { name: 'Export JSON', exact: true }).count()).toBe(0)
  await settings.getByRole('button', { name: 'Read local information', exact: true }).click()
  await preview.waitFor({ timeout: 30_000 })
  const json = await preview.locator('..').locator('pre').innerText()
  expect(JSON.parse(json)).toMatchObject({
    version: 1,
    environment: { platform: process.platform, architecture: process.arch, nodeVersion: runtime.nodeVersion },
    gateway: { diagnosis: 'not-tested', modelCount: null, httpStatus: null },
  })
  expect(json).not.toContain('keyless-local-plugin-fixture')
  expect(json).not.toContain(CLIENT_KEY_FIXTURE)
  expect(json).not.toContain(endpoint)
  expect(json).not.toContain(authOrigin)
  await settings.getByRole('link', { name: 'Export JSON', exact: true }).waitFor()
  await settings.getByRole('button', { name: 'Close', exact: true }).click()
  await settings.waitFor({ state: 'hidden' })
}

async function prepareEnterpriseFixtures(
  world: string,
  runtime: PluginRuntime,
): Promise<{ authOrigin: string; enterpriseEnv: NodeJS.ProcessEnv }> {
  const tls = await materializeTlsFixture(join(world, 'tls'))
  const [key, cert] = await Promise.all([readFile(tls.keyFile), readFile(tls.certFile)])
  const authServer = createHttpsServer({ key, cert }, (request, response) => {
    request.resume()
    if ((request.url === '/auth/refresh' || request.url === '/auth/login') && request.method === 'POST') {
      const now = Date.now()
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        userId: 'usr_fixture_local_plugin',
        username: 'fixture-user',
        displayName: 'Fixture User',
        company: 'Fixture Corp',
        department: 'QA',
        accessToken: 'fixture-access-token',
        accessExpiresAt: now + 3_600_000,
        refreshToken: 'fixture-refresh-token',
        refreshExpiresAt: now + 86_400_000,
        mustChangePassword: false,
      }))
      return
    }
    if (request.url === '/auth/logout' && request.method === 'POST') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{}')
      return
    }
    if (request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-chat', object: 'model', owned_by: 'fixture' }] }))
      return
    }
    response.writeHead(404).end()
  })
  onTestFinished(() => new Promise<void>((resolve, reject) => {
    authServer.close((error) => { if (error) reject(error); else resolve() })
    authServer.closeAllConnections()
  }))
  await new Promise<void>((resolve, reject) => {
    authServer.once('error', reject)
    authServer.listen(0, '127.0.0.1', resolve)
  })
  const address = authServer.address()
  if (address === null || typeof address === 'string') throw new Error('Local enterprise auth fixture did not listen')
  const authOrigin = ['https://127.0.0.1', String(address.port)].join(':')
  const config = {
    schema: 1,
    authBase: `${authOrigin}/auth`,
    gatewayBase: `${authOrigin}/v1`,
    clientKey: CLIENT_KEY_FIXTURE,
  }
  let overrides: NodeJS.ProcessEnv
  if (runtime.appImageRoot === undefined) {
    // A source-built CLI still accepts the test's enterprise configuration by path.
    const enterpriseConfigPath = join(world, 'enterprise.json')
    await writeFile(enterpriseConfigPath, JSON.stringify(config))
    overrides = {
      DSH_DESKTOP_ENTERPRISE_CONFIG: enterpriseConfigPath,
      DSH_ENTERPRISE_DEPLOY_PATH: join(world, 'absent-deploy.yml'),
    }
  } else {
    // The packaged CLI enforces its embedded enterprise configuration and strips
    // DSH_DESKTOP_ENTERPRISE_CONFIG / DSH_ENTERPRISE_DEPLOY_PATH (dsh-desktop-host cli.ts),
    // so the fixture must become the package's own embedded files — including the
    // ca.pem trust anchor the packaged CLI loads beside them. The shipped files
    // are restored afterwards; CI grants the test write access to the installed copy.
    const embeddedDir = join(runtime.appImageRoot, 'resources', 'runtime', 'enterprise')
    const embeddedPath = join(embeddedDir, 'enterprise.json')
    const shipped = await readFile(embeddedPath)
    onTestFinished(() => writeFile(embeddedPath, shipped))
    await writeFile(embeddedPath, JSON.stringify(config))
    const embeddedCaPath = join(embeddedDir, 'ca.pem')
    const shippedCa = await readFile(embeddedCaPath).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
      throw error
    })
    onTestFinished(() => shippedCa === undefined ? rm(embeddedCaPath, { force: true }) : writeFile(embeddedCaPath, shippedCa))
    await writeFile(embeddedCaPath, tls.ca)
    overrides = {}
  }
  const homeDir = join(world, 'home')
  await mkdir(homeDir, { recursive: true, mode: 0o700 })
  await chmod(homeDir, 0o700)
  const credentialsPath = join(homeDir, '.credentials.yaml')
  await writeFile(credentialsPath, [
    'version: 1',
    'records:',
    '  identity-enterprise/default:',
    '    kind: grant',
    '    payload:',
    '      version: 1',
    `      authBase: ${JSON.stringify(`${authOrigin}/auth`)}`,
    '      refreshToken: "fixture-refresh-token"',
    `      refreshExpiresAt: ${String(Date.now() + 86_400_000)}`,
    '      profile:',
    '        userId: "usr_fixture_local_plugin"',
    '        username: "fixture-user"',
    '        displayName: "Fixture User"',
    '        company: "Fixture Corp"',
    '        department: "QA"',
    '',
  ].join('\n'), { mode: 0o600 })
  await chmod(credentialsPath, 0o600)
  return {
    authOrigin,
    enterpriseEnv: {
      ...overrides,
      NODE_EXTRA_CA_CERTS: tls.caFile,
      SSL_CERT_FILE: tls.caFile,
    },
  }
}

it('installs a local directory through the official form and retains its client plugin after restart', async () => {
  const runtime = await pluginRuntime()
  const world = await mkdtemp(join(tmpdir(), 'dsh-web-local-plugin-'))
  onTestFinished(() => rm(world, { recursive: true, force: true }))
  const packageRoot = join(world, 'package')
  await cp(FIXTURE, packageRoot, { recursive: true })
  // This fixture has no runtime dependencies; offline npm settings forbid fetching packages while testing local installation.
  await writeFile(join(world, 'npmrc'), 'offline=true\nignore-scripts=true\nupdate-notifier=false\n')
  await mkdir(join(world, 'skills'))
  await writeFile(join(world, 'local-plugin.overlay.json'), JSON.stringify([
    { id: 'plugin-manager', config: { ...runtime.bundledPnpm ? {} : { pnpmCommand: process.execPath }, fallbackRegistries: [] } },
  ]))

  const registryRequests: string[] = []
  const model = createServer((request, response) => {
    request.resume()
    if (request.url?.startsWith('/registry/')) registryRequests.push(request.url)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-chat', object: 'model', owned_by: 'fixture' }] }))
  })
  onTestFinished(() => new Promise<void>((resolve, reject) => {
    model.close((error) => { if (error) reject(error); else resolve() })
    model.closeAllConnections()
  }))
  await new Promise<void>((resolve, reject) => {
    model.once('error', reject)
    model.listen(0, '127.0.0.1', resolve)
  })
  const address = model.address()
  if (address === null || typeof address === 'string') throw new Error('Local model fixture did not listen')
  const endpoint = `http://127.0.0.1:${String(address.port)}`
  const { authOrigin, enterpriseEnv } = await prepareEnterpriseFixtures(world, runtime)
  const server = new PluginServer(world, endpoint, enterpriseEnv, runtime)
  onTestFinished(() => server.stop())
  const url = await server.start()
  const profile = join(world, 'home', 'profiles', 'web')
  const readProfile = async (): Promise<{ dependencies?: Record<string, string>; dsh?: { profile?: { bundles?: string[] } } }> =>
    JSON.parse(await readFile(join(profile, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>; dsh?: { profile?: { bundles?: string[] } } }
  expect((await readProfile()).dependencies?.[PACKAGE]).toBeUndefined()
  // Source-build tests use the workspace pnpm; AppImage tests retain its bundled package manager.
  if (!runtime.bundledPnpm) {
    const pnpm = pathToFileURL(join(REPO_ROOT, 'node_modules/pnpm/bin/pnpm.mjs')).href
    for (const command of ['add', 'config']) {
      await writeFile(join(profile, command), `process.argv.splice(1, 1, ${JSON.stringify(fileURLToPath(pnpm))}, ${JSON.stringify(command)}); await import(${JSON.stringify(pnpm)})\n`)
    }
  }

  const executablePath = process.env.DSH_PLAYWRIGHT_EXECUTABLE_PATH
  const browser = await chromium.launch(executablePath === undefined ? {} : { executablePath })
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  const externalRequests: string[] = []
  await page.route('**/*', async (route) => {
    const target = new URL(route.request().url())
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) {
      externalRequests.push(target.origin)
      await route.abort()
    } else await route.continue()
  })
  const pageErrors: string[] = []
  page.on('pageerror', (error) => { pageErrors.push(String(error)) })
  onTestFailed(async () => {
    await saveFailureShot(page, 'web-local-plugin-install')
    await writeFile(join(REPO_ROOT, '.artifacts', 'web-local-plugin-install.log'), server.logs())
  })
  await page.goto(url, { waitUntil: 'load' })
  await page.locator('#root:not([inert])').waitFor({ state: 'attached', timeout: 30_000 })
  await page.getByRole('button', { name: 'Settings', exact: true }).waitFor({ state: 'visible', timeout: 30_000 })
  await assertLocalDiagnostics(page, runtime, endpoint, authOrigin)
  expect(await page.locator('[data-live-client]').count()).toBe(0)
  await page.getByRole('button', { name: 'Plugins', exact: true }).click()
  await page.getByRole('button', { name: 'Add plugin', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Add plugin', exact: true })
  await dialog.getByRole('textbox', { name: 'Package name or address', exact: true }).fill(packageRoot)
  await dialog.getByRole('button', { name: 'Install', exact: true }).click()
  const installed = page.getByRole('dialog', { name: 'Installed', exact: true })
  await installed.waitFor({ timeout: 30_000 })
  await installed.getByRole('button', { name: 'Enable now', exact: true }).click()
  await assertLivePlugin(page)
  const selected = await readProfile()
  expect(selected.dsh?.profile?.bundles).toContain(PACKAGE)
  expect(selected.dependencies?.[PACKAGE]).toMatch(/^(?:file|link):/u)
  expect(registryRequests).toEqual([])

  await server.stop()
  await page.goto(await server.start(), { waitUntil: 'load' })
  await page.locator('#root:not([inert])').waitFor({ state: 'attached', timeout: 30_000 })
  await assertLivePlugin(page)
  expect(await readProfile()).toEqual(selected)
  expect(registryRequests).toEqual([])
  expect(externalRequests).toEqual([])
  expect(pageErrors).toEqual([])
})
