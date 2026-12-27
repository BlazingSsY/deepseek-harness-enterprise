/**
 * Unstubbed real-browser Playwright E2E for the integrated enterprise plugin market:
 * - Scenario A: Admin console plugin market page (seed rendering, search/filter, chunked upload
 *   drawer with preview auto-fill & title edit, commit, one-click unpublish persistence).
 * - Scenario B: Portal homepage ecosystem section (/plugin-market/skills.json rendering, search,
 *   category filtering, SHA-256 download link & real HTTP 200 byte verification).
 * - Scenario C: Real `dsh web` client Discover tab listing and zh-CN detail view with same-origin
 *   `/api/plugin-market/detail-file` image loading (`naturalWidth > 0`).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import https from 'node:https'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { execa } from 'execa'
import { assert, describe, expect, it } from 'vitest'
import type * as PlaywrightModule from '../../../../apps/web/node_modules/playwright/index.js'
import { materializeTlsFixture, type TlsFixture } from '../../webserver/tests/tls-fixture.ts'

type Page = PlaywrightModule.Page
type Browser = PlaywrightModule.Browser
type BrowserContext = PlaywrightModule.BrowserContext

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url))
const cliSrc = fileURLToPath(new URL('../../../../apps/cli/src/bin.ts', import.meta.url))
const cliBuilt = fileURLToPath(new URL('../../../../apps/cli/lib/bin.js', import.meta.url))
const tsconfig = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))
const pinBrowsePatch = fileURLToPath(new URL('../../../../apps/web/tests/pin-browse-picker.overlay.yml', import.meta.url))
const host = '127.0.0.1'

const SEED_DEP_NAME = 'seed-helper-dep'
const SEED_PLUGIN_NAME = '@intranet/seed-alpha'
const SEED_PLUGIN_TITLE_ZH = '预置阿尔法插件'
const SEED_SKILL_NAME = 'seed-office-skill'
const SEED_SKILL_TITLE_ZH = '公文智能助手'

const UI_DEP_NAME = 'ui-upload-dep'
const UI_PLUGIN_NAME = '@intranet/ui-demo-plugin'
const UI_PLUGIN_ORIGINAL_TITLE = '默认待修改插件'
const UI_PLUGIN_EDITED_TITLE = '内网图文演示插件'
const UI_PLUGIN_ZH_HEADING = '内网图文演示插件说明'
const UI_PLUGIN_ZH_BODY = '本段落来自包内 README.zh-CN.md，用于验证企业内网离线图文详情页。'

const EMPLOYEE_USERNAME = 'alice.market'
const EMPLOYEE_DISPLAY_NAME = '林晓'
const EMPLOYEE_NO = '008811'
const EMPLOYEE_DEPT = '研发中心'
const COMPANY_NAME = '航宇测试单位'

// Minimal valid 2x2 PNG bytes for the relative README image assertion.
const DEMO_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d494844520000000200000002080600000072b60d24'
  + '0000001149444154789c63f8cfc0f01f0c0c4c40030025a30401760973100000000049454e44ae426082',
  'hex',
)

interface TarFileEntry {
  readonly name: string
  readonly content?: Buffer | string
  readonly type?: 'file' | 'directory'
}

interface MarketIndexJson {
  readonly plugins: Array<{
    readonly name: string
    readonly title?: string | { readonly zh?: string; readonly en?: string }
  }>
}

interface WebClientHandle {
  readonly url: string
  readonly logs: () => string
  readonly stop: () => Promise<void>
}

/** Resolve Playwright from the web workspace without adding a duplicate dependency. */
async function loadPlaywright(): Promise<typeof PlaywrightModule> {
  const require = createRequire(new URL('../../../../apps/web/package.json', import.meta.url))
  return await import(pathToFileURL(require.resolve('playwright')).href) as typeof PlaywrightModule
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, resolve)
  })
  const address = server.address()
  assert(address !== null && typeof address !== 'string')
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  return address.port
}

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

function buildTarGz(entries: readonly TarFileEntry[]): Buffer {
  const chunks: Buffer[] = []
  const mtimeOctal = '15000000000\0'
  for (const entry of entries) {
    const isDir = entry.type === 'directory'
    const payload = isDir
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content ?? '', 'utf8')
    const header = Buffer.alloc(512)
    Buffer.from(entry.name, 'utf8').copy(header, 0)
    header.write(isDir ? '0000755\0' : '0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(payload.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
    header.write(mtimeOctal, 136, 12, 'ascii')
    header.fill(0x20, 148, 156)
    header.write(isDir ? '5' : '0', 156, 1, 'ascii')
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i += 1) sum += header[i] as number
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
    chunks.push(header)
    if (payload.length > 0) {
      chunks.push(payload)
      const remainder = payload.length % 512
      if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder))
    }
  }
  chunks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(chunks))
}

/** Strict-CA HTTPS fetch helper that verifies against the ephemeral test CA without disabling TLS. */
function caFetch(caPem: string, url: string, init: RequestInit = {}): Promise<{
  status: number
  headers: Headers
  body: Buffer
  text: () => string
  json: () => unknown
}> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const headers: Record<string, string> = {}
    if (init.headers !== undefined) {
      for (const [k, v] of new Headers(init.headers).entries()) headers[k] = v
    }
    const req = https.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method: init.method ?? 'GET',
      headers,
      ca: caPem,
    }, (res) => {
      const parts: Buffer[] = []
      res.on('data', (chunk: Buffer) => { parts.push(chunk) })
      res.on('end', () => {
        const body = Buffer.concat(parts)
        const responseHeaders = new Headers()
        for (const [key, value] of Object.entries(res.headers)) {
          if (typeof value === 'string') responseHeaders.set(key, value)
          else if (Array.isArray(value)) responseHeaders.set(key, value.join(', '))
        }
        resolve({
          status: res.statusCode ?? 0,
          headers: responseHeaders,
          body,
          text: () => body.toString('utf8'),
          json: (): unknown => JSON.parse(body.toString('utf8')),
        })
      })
    })
    req.on('error', reject)
    if (typeof init.body === 'string' || init.body instanceof Uint8Array) req.write(init.body)
    req.end()
  })
}

async function prepareInitialSeed(seedDir: string): Promise<{
  skillArchive: Buffer
  skillSha: string
}> {
  await mkdir(join(seedDir, 'npm', SEED_DEP_NAME), { recursive: true })
  await mkdir(join(seedDir, 'npm', '@intranet', 'seed-alpha'), { recursive: true })
  await mkdir(join(seedDir, 'skills', 'packages'), { recursive: true })

  const seedDepTgz = buildTarGz([
    {
      name: 'package/package.json',
      content: JSON.stringify({ name: SEED_DEP_NAME, version: '1.0.0', main: 'index.js' }),
    },
    { name: 'package/index.js', content: 'export const seedDep = 1\n' },
  ])
  const seedPluginTgz = buildTarGz([
    {
      name: 'package/package.json',
      content: JSON.stringify({
        name: SEED_PLUGIN_NAME,
        version: '1.0.0',
        description: '预置内网插件说明',
        main: 'index.js',
        dependencies: { [SEED_DEP_NAME]: '1.0.0' },
        engines: { dsh: '>=0.2.1' },
      }),
    },
    { name: 'package/index.js', content: `export { seedDep } from '${SEED_DEP_NAME}'\n` },
    { name: 'package/README.zh-CN.md', content: '# 预置阿尔法插件\n\n初始种子插件。\n' },
  ])
  await writeFile(join(seedDir, 'npm', SEED_DEP_NAME, `${SEED_DEP_NAME}-1.0.0.tgz`), seedDepTgz)
  await writeFile(join(seedDir, 'npm', '@intranet', 'seed-alpha', 'seed-alpha-1.0.0.tgz'), seedPluginTgz)

  const skillArchive = buildTarGz([
    { name: SEED_SKILL_NAME, type: 'directory' },
    {
      name: `${SEED_SKILL_NAME}/SKILL.md`,
      content: [
        '---',
        `name: ${SEED_SKILL_NAME}`,
        `title: ${SEED_SKILL_TITLE_ZH}`,
        'version: 1.0.0',
        'category: office',
        'description: 离线公文规范与排版助手技能包',
        'tags:',
        '  - 公文',
        '  - office',
        '---',
        '',
        `# ${SEED_SKILL_TITLE_ZH}`,
        '',
        '用于企业内网办公场景的独立技能包。',
        '',
      ].join('\n'),
    },
  ])
  const skillSha = sha256Hex(skillArchive)
  await writeFile(join(seedDir, 'skills', 'packages', `${skillSha}.tar.gz`), skillArchive)

  await writeFile(
    join(seedDir, 'index.template.json'),
    JSON.stringify({
      format: 1,
      plugins: [
        {
          name: SEED_PLUGIN_NAME,
          title: { zh: SEED_PLUGIN_TITLE_ZH, en: 'Seed Alpha Plugin' },
          description: { zh: '随部署包预置的内网演示插件', en: 'Pre-seeded intranet plugin' },
          metadata: { category: 'tools', labels: ['recommended'], keywords: ['alpha', 'seed'] },
          versions: [{ version: '1.0.0', publishTimestamp: 1_763_600_000 }],
        },
      ],
    }, null, 2) + '\n',
    'utf8',
  )
  await writeFile(
    join(seedDir, 'skills.json'),
    JSON.stringify({
      schema: 1,
      skills: [
        {
          name: SEED_SKILL_NAME,
          title: { zh: SEED_SKILL_TITLE_ZH, en: 'Office Skill' },
          description: { zh: '离线公文规范与排版助手技能包', en: 'Offline office helper skill' },
          category: 'office',
          tags: ['公文', 'office'],
          recommended: true,
          versions: [
            {
              version: '1.0.0',
              sha256: skillSha,
              bytes: skillArchive.length,
              warehouse: { architectures: ['amd64', 'arm64'], runtimeCondition: 'local', requirements: '' },
            },
          ],
        },
      ],
    }, null, 2) + '\n',
    'utf8',
  )

  return { skillArchive, skillSha }
}

function buildUploadPluginArchive(version: string): Buffer {
  return buildTarGz([
    {
      name: 'package/package.json',
      content: JSON.stringify({
        name: UI_PLUGIN_NAME,
        version,
        description: '通过管理后台分片上传并附带图文详情的插件',
        main: 'index.js',
        dependencies: { [UI_DEP_NAME]: '1.0.0' },
        engines: { dsh: '>=0.2.1' },
        dsh: {
          title: UI_PLUGIN_ORIGINAL_TITLE,
          description: '通过管理后台分片上传并附带图文详情的插件',
          category: 'workflow',
          bundle: { patch: './cordis.patch.yml' },
        },
      }),
    },
    { name: 'package/cordis.patch.yml', content: '[]\n' },
    { name: 'package/index.js', content: `export { uiDepValue } from '${UI_DEP_NAME}'\nexport function apply() {}\n` },
    {
      name: 'package/README.zh-CN.md',
      content: [
        `# ${UI_PLUGIN_ZH_HEADING}`,
        '',
        UI_PLUGIN_ZH_BODY,
        '',
        '![演示截图](assets/demo.png)',
        '',
      ].join('\n'),
    },
    {
      name: 'package/README.md',
      content: '# UI Demo Plugin\n\nEnglish fallback document.\n\n![demo](assets/demo.png)\n',
    },
    { name: 'package/assets/demo.png', content: DEMO_PNG },
  ])
}

function buildUploadFixtures(): { uiDepTgz: Buffer; uiPluginTgz: Buffer; uiPluginV110Tgz: Buffer } {
  const uiDepTgz = buildTarGz([
    {
      name: 'package/package.json',
      content: JSON.stringify({ name: UI_DEP_NAME, version: '1.0.0', main: 'index.js' }),
    },
    { name: 'package/index.js', content: 'export const uiDepValue = 7\n' },
  ])
  return {
    uiDepTgz,
    uiPluginTgz: buildUploadPluginArchive('1.0.0'),
    uiPluginV110Tgz: buildUploadPluginArchive('1.1.0'),
  }
}

async function uploadAndCommitAdmin(
  caPem: string,
  origin: string,
  token: string,
  kind: 'plugin' | 'dependency',
  filename: string,
  payload: Buffer,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  const authHeaders = { authorization: 'Bearer ' + token }
  const initResp = await caFetch(caPem, origin + '/admin/api/plugin-market/uploads/init', {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ kind, filename, sizeBytes: payload.length }),
  })
  expect(initResp.status).toBe(201)
  const initBody = initResp.json()
  assert(typeof initBody === 'object' && initBody !== null && 'uploadId' in initBody && typeof initBody.uploadId === 'string')

  const chunkResp = await caFetch(caPem, `${origin}/admin/api/plugin-market/uploads/${initBody.uploadId}/chunks/0`, {
    method: 'PUT',
    headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
    body: new Uint8Array(payload),
  })
  expect(chunkResp.status).toBe(200)

  const commitResp = await caFetch(caPem, `${origin}/admin/api/plugin-market/uploads/${initBody.uploadId}/commit`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(metadata),
  })
  expect(commitResp.status).toBe(200)
}

function launchEnterpriseServer(
  root: string,
  port: number,
  bootstrapPassword: string,
  seedDir: string,
  tls: TlsFixture,
) {
  return execa(process.execPath, ['--import', import.meta.resolve('tsx/esm'), cliSrc, '--profile', 'enterprise-server'], {
    cwd: root,
    extendEnv: false,
    env: {
      SystemRoot: process.env['SystemRoot'],
      TEMP: process.env['TEMP'],
      TMP: process.env['TMP'],
      DSH_AGENTS_HOME: join(root, '.agents'),
      DSH_HOME: join(root, 'home'),
      DSH_TELEMETRY_DISABLED: '1',
      TSX_TSCONFIG_PATH: tsconfig,
      DSH_ENTERPRISE_DB_PATH: join(root, 'data', 'enterprise.sqlite'),
      DSH_ENTERPRISE_HOST: host,
      DSH_ENTERPRISE_PORT: String(port),
      DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD: bootstrapPassword,
      DSH_ENTERPRISE_TLS_CERT: tls.certFile,
      DSH_ENTERPRISE_TLS_KEY: tls.keyFile,
      DSH_PLUGIN_SEED_DIR: seedDir,
    },
    stdin: 'ignore',
    reject: false,
    forceKillAfterDelay: 2_000,
  })
}

async function waitEnterpriseHealthy(
  origin: string,
  caPem: string,
  child: ReturnType<typeof launchEnterpriseServer>,
): Promise<void> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (child.nodeChildProcess.exitCode !== null) {
      throw new Error('enterprise server exited before healthy: ' + (await child).stderr)
    }
    const resp = await caFetch(caPem, origin + '/healthz').catch(() => undefined)
    if (resp !== undefined && resp.status === 200) return
    await delay(100)
  }
  throw new Error('enterprise server did not become healthy within 60s')
}

async function startClientWebHost(options: {
  port: number
  homeDir: string
  agentsDir: string
  skillsDir: string
  enterpriseConfigPath: string
  absentDeployPath: string
  caFile: string
}): Promise<WebClientHandle> {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    'DEEPSEEK_API_KEY',
    'DEEPSEEK_BASE_URL',
    'DEEPSEEK_SEARCH_BASE_URL',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'DSH_API_KEY',
    'DSH_MODEL',
  ]) {
    Reflect.deleteProperty(env, key)
  }
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    NODE_OPTIONS: '',
    NODE_PATH: '',
    DSH_HOME: options.homeDir,
    DSH_AGENTS_HOME: options.agentsDir,
    DSH_BUNDLED_SKILL_DIR: options.skillsDir,
    DSH_TELEMETRY_DISABLED: '1',
    DSH_DESKTOP_ENTERPRISE_CONFIG: options.enterpriseConfigPath,
    DSH_ENTERPRISE_DEPLOY_PATH: options.absentDeployPath,
    NODE_EXTRA_CA_CERTS: options.caFile,
    SSL_CERT_FILE: options.caFile,
    npm_config_store_dir: join(options.homeDir, 'pnpm-store'),
    npm_config_cache_dir: join(options.homeDir, 'pnpm-cache'),
    XDG_CACHE_HOME: join(options.homeDir, 'pnpm-cache'),
    npm_config_update_notifier: 'false',
  }
  const logs: string[] = []
  let child: ChildProcess | undefined
  let exited = false
  let settled = false

  const url = await new Promise<string>((resolve, reject) => {
    const started = spawn(
      process.execPath,
      [cliBuilt, '--profile', 'web', '--patch', pinBrowsePatch, '--no-open', '--port', String(options.port)],
      { cwd: repoRoot, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    child = started

    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`dsh web did not become ready within 45s:\n${logs.join('')}`))
    }, 45_000)

    const onChunk = (chunk: Buffer): void => {
      logs.push(chunk.toString('utf8'))
      if (settled) return
      const match = /dsh web: (http:\/\/[^\s]+)/u.exec(logs.join(''))
      if (match?.[1] !== undefined) {
        settled = true
        clearTimeout(timeout)
        resolve(match[1])
      }
    }

    started.stdout?.on('data', onChunk)
    started.stderr?.on('data', onChunk)
    started.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      reject(error)
    })
    started.once('exit', (code, signal) => {
      exited = true
      if (settled) return
      settled = true
      clearTimeout(timeout)
      reject(new Error(`dsh web exited before ready (code=${String(code)}, signal=${String(signal)}):\n${logs.join('')}`))
    })
  })

  return {
    url,
    logs: () => logs.join(''),
    stop: async () => {
      if (child === undefined || exited) return
      await new Promise<void>((resolve) => {
        const running = child
        if (running === undefined) {
          resolve()
          return
        }
        const timer = setTimeout(() => {
          if (!exited) running.kill('SIGKILL')
        }, 5_000)
        running.once('exit', () => {
          exited = true
          clearTimeout(timer)
          resolve()
        })
        running.kill('SIGTERM')
      })
    },
  }
}

async function attachAirGapGuard(
  context: BrowserContext,
  allowedOrigins: readonly string[],
  external: string[],
): Promise<void> {
  const allowedHosts = new Set(allowedOrigins.map(item => new URL(item).hostname))
  allowedHosts.add(host)
  allowedHosts.add('localhost')
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.protocol === 'data:' || url.protocol === 'blob:' || allowedHosts.has(url.hostname)) {
      await route.continue()
      return
    }
    external.push(url.href)
    await route.abort()
  })
}

async function adminApi<T>(
  caPem: string,
  origin: string,
  path: string,
  init: { method?: string; token?: string; body?: object } = {},
): Promise<T> {
  const headers: Record<string, string> = {}
  if (init.token !== undefined) headers['authorization'] = 'Bearer ' + init.token
  if (init.body !== undefined) headers['content-type'] = 'application/json; charset=utf-8'
  const resp = await caFetch(caPem, origin + path, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`HTTP ${String(resp.status)} ${path}: ${resp.text()}`)
  }
  return resp.json() as T
}

function pluginTitleZh(entry: MarketIndexJson['plugins'][number] | undefined): string {
  if (entry?.title === undefined) return ''
  return typeof entry.title === 'string' ? entry.title : (entry.title.zh ?? entry.title.en ?? '')
}

describe('enterprise plugin market full UI E2E (admin + portal + client discover)', () => {
  it('completes admin chunked upload & unpublish, portal skills browsing & download, and client Discover zh-CN image detail', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-plugin-market-ui-e2e-'))
    const seedDir = join(root, 'plugin-seed')
    const tlsDir = join(root, 'tls')
    const clientWorld = join(root, 'client-web')
    const clientHome = join(clientWorld, 'home')
    const clientAgents = join(clientWorld, 'agents')
    const clientSkills = join(clientWorld, 'skills')
    const enterpriseConfigPath = join(clientWorld, 'enterprise.json')
    const absentDeployPath = join(clientWorld, 'absent-deploy.yml')

    const bootstrapPassword = randomBytes(18).toString('base64url')
    const adminPassword = 'Admin-' + randomBytes(9).toString('base64url')
    const employeeInitialPassword = 'EmpInit-' + randomBytes(8).toString('hex')
    const external: string[] = []

    let server: ReturnType<typeof launchEnterpriseServer> | undefined
    let webClient: WebClientHandle | undefined
    let browser: Browser | undefined
    let adminContext: BrowserContext | undefined
    let portalContext: BrowserContext | undefined
    let clientContext: BrowserContext | undefined

    try {
      await Promise.all([
        mkdir(clientHome, { recursive: true }),
        mkdir(clientAgents, { recursive: true }),
        mkdir(clientSkills, { recursive: true }),
      ])
      const tls = await materializeTlsFixture(tlsDir)
      const { skillArchive, skillSha } = await prepareInitialSeed(seedDir)
      const { uiDepTgz, uiPluginTgz, uiPluginV110Tgz } = buildUploadFixtures()

      const serverPort = await freePort()
      const origin = `https://${host}:${String(serverPort)}`
      server = launchEnterpriseServer(root, serverPort, bootstrapPassword, seedDir, tls)
      await waitEnterpriseHealthy(origin, tls.ca, server)

      const { chromium } = await loadPlaywright()
      browser = await chromium.launch({ headless: true })

      // =====================================================================
      // Scenario A: Admin console plugin market page full closed loop
      // =====================================================================
      adminContext = await browser.newContext({
        acceptDownloads: true,
        ignoreHTTPSErrors: true,
        locale: 'zh-CN',
        viewport: { width: 1440, height: 960 },
      })
      await attachAirGapGuard(adminContext, [origin], external)
      const adminPage: Page = await adminContext.newPage()

      await adminPage.goto(origin + '/admin/login')
      await adminPage.getByLabel('账号名').fill('admin')
      await adminPage.getByLabel('密码', { exact: true }).fill(bootstrapPassword)
      await adminPage.getByRole('button', { name: '登录', exact: true }).click()
      await adminPage.getByLabel('当前密码').fill(bootstrapPassword)
      await adminPage.getByLabel('新密码', { exact: true }).fill(adminPassword)
      await adminPage.getByLabel('确认新密码').fill(adminPassword)
      await adminPage.getByRole('button', { name: '保存并进入后台' }).click()

      await adminPage.getByRole('link', { name: '插件市场' }).click()
      await expect.poll(() => adminPage.getByRole('heading', { name: '插件市场' }).isVisible()).toBe(true)

      // Verify all three tabs render real seeded data.
      await expect.poll(() => adminPage.locator('.ant-table-row').filter({ hasText: SEED_PLUGIN_NAME }).count()).toBe(1)
      expect(await adminPage.locator('.ant-table-row').filter({ hasText: SEED_PLUGIN_NAME }).innerText()).toContain(SEED_PLUGIN_TITLE_ZH)

      // Search & filter checks on the plugins tab.
      const pluginSearch = adminPage.getByPlaceholder('搜索包名、标题或关键词')
      await pluginSearch.fill('no-such-plugin-xyz')
      await expect.poll(() => adminPage.getByText('暂无符合条件的 Harness 插件').isVisible()).toBe(true)
      await adminPage.getByRole('button', { name: '重置筛选' }).click()
      await expect.poll(() => adminPage.locator('.ant-table-row').filter({ hasText: SEED_PLUGIN_NAME }).count()).toBe(1)

      await adminPage.getByRole('tab', { name: /^独立 Skills \(/u }).click()
      await expect.poll(() => adminPage.locator('.ant-table-row').filter({ hasText: SEED_SKILL_NAME }).count()).toBe(1)
      expect(await adminPage.locator('.ant-table-row').filter({ hasText: SEED_SKILL_NAME }).innerText()).toContain(SEED_SKILL_TITLE_ZH)

      await adminPage.getByRole('tab', { name: /^npm 依赖包 \(/u }).click()
      await expect.poll(() => adminPage.locator('.ant-table-row').filter({ hasText: SEED_DEP_NAME }).count()).toBe(1)

      // Chunked upload drawer: dependency .tgz first, then plugin .tgz with preview auto-fill & title edit.
      await adminPage.getByRole('button', { name: /上传插件 \/ 依赖 \/ Skill/u }).click()
      const drawer = adminPage.locator('.ant-drawer-content')
      await drawer.getByText('npm 运行依赖 (多文件队列)', { exact: true }).click()
      await drawer.locator('input[type="file"]').setInputFiles({
        name: `${UI_DEP_NAME}-1.0.0.tgz`,
        mimeType: 'application/gzip',
        buffer: uiDepTgz,
      })
      await drawer.getByRole('button', { name: /开始顺序上传（1）/u }).click()
      await expect.poll(() => drawer.locator('.market-queue-item').filter({ hasText: UI_DEP_NAME }).innerText(), { timeout: 20_000 })
        .toContain('已入库')

      await drawer.getByText('Harness 插件 (.tgz)', { exact: true }).click()
      await drawer.locator('input[type="file"]').setInputFiles({
        name: 'ui-demo-plugin-1.0.0.tgz',
        mimeType: 'application/gzip',
        buffer: uiPluginTgz,
      })
      await drawer.getByRole('button', { name: /开始上传并解析/u }).click()
      await expect.poll(() => drawer.locator('.market-meta-card').innerText().catch(() => ''), { timeout: 20_000 })
        .toContain(UI_PLUGIN_NAME)

      const titleInput = drawer.getByLabel('中文标题')
      expect(await titleInput.inputValue()).toBeTruthy()
      await titleInput.fill(UI_PLUGIN_EDITED_TITLE)
      await drawer.getByRole('button', { name: /确认入库/u }).click()
      await expect.poll(() => drawer.isVisible()).toBe(false)

      // New plugin appears in admin list and immediately in /plugin-market/index.json.
      await expect.poll(() => adminPage.locator('.ant-tabs-tabpane-active .ant-table-row').filter({ hasText: UI_PLUGIN_NAME }).count()).toBe(1)
      expect(await adminPage.locator('.ant-tabs-tabpane-active .ant-table-row').filter({ hasText: UI_PLUGIN_NAME }).innerText())
        .toContain(UI_PLUGIN_EDITED_TITLE)

      const indexAfterUploadResp = await caFetch(tls.ca, origin + '/plugin-market/index.json')
      expect(indexAfterUploadResp.status).toBe(200)
      const indexAfterUpload = indexAfterUploadResp.json() as MarketIndexJson
      const uploadedEntry = indexAfterUpload.plugins.find(item => item.name === UI_PLUGIN_NAME)
      expect(uploadedEntry).toBeDefined()
      expect(pluginTitleZh(uploadedEntry)).toBe(UI_PLUGIN_EDITED_TITLE)

      // One-click unpublish seeded plugin, reload page, and confirm persistence + removal from index.json.
      const seedSwitch = adminPage.getByRole('switch', { name: `切换插件 ${SEED_PLUGIN_NAME} 上架状态` })
      await expect.poll(() => seedSwitch.getAttribute('aria-checked')).toBe('true')
      await seedSwitch.click()
      await expect.poll(() => seedSwitch.getAttribute('aria-checked')).toBe('false')

      await adminPage.reload({ waitUntil: 'load' })
      await expect.poll(() => adminPage.getByRole('switch', { name: `切换插件 ${SEED_PLUGIN_NAME} 上架状态` }).getAttribute('aria-checked'))
        .toBe('false')

      const indexAfterUnpublishResp = await caFetch(tls.ca, origin + '/plugin-market/index.json')
      expect(indexAfterUnpublishResp.status).toBe(200)
      const indexAfterUnpublish = indexAfterUnpublishResp.json() as MarketIndexJson
      expect(indexAfterUnpublish.plugins.some(item => item.name === SEED_PLUGIN_NAME)).toBe(false)
      expect(indexAfterUnpublish.plugins.some(item => item.name === UI_PLUGIN_NAME)).toBe(true)

      await adminContext.close()
      adminContext = undefined

      // =====================================================================
      // Scenario B: Portal homepage redesign & standalone /ecosystem page
      // =====================================================================
      portalContext = await browser.newContext({
        acceptDownloads: true,
        ignoreHTTPSErrors: true,
        locale: 'zh-CN',
        viewport: { width: 1440, height: 960 },
      })
      await attachAirGapGuard(portalContext, [origin], external)
      const portalPage: Page = await portalContext.newPage()
      const portalRequests: string[] = []
      const portalPageErrors: string[] = []
      const portalConsoleErrors: string[] = []
      portalPage.on('request', (request) => { portalRequests.push(request.url()) })
      portalPage.on('pageerror', (error) => { portalPageErrors.push(String(error)) })
      portalPage.on('console', (message) => {
        if (message.type() === 'error') portalConsoleErrors.push(message.text())
      })

      await portalPage.goto(origin + '/', { waitUntil: 'load' })
      await portalPage.getByRole('heading', { name: '机载Harness办公助手' }).waitFor({ state: 'visible', timeout: 15_000 })

      // Verify all 6 homepage redesign updates.
      expect(await portalPage.locator('#ecosystem').count()).toBe(0)
      const floatChipText = await portalPage.locator('.float-chip.fc-b').innerText()
      expect(floatChipText).toContain('数据不出本机')
      expect(floatChipText).toContain('全程本地闭环')
      const homeText = await portalPage.locator('body').innerText()
      expect(homeText).not.toContain('数据不出内网')

      expect((await portalPage.locator('.ws-label').innerText()).trim()).toBe('工作区')
      const wsListText = await portalPage.locator('.ws-list').innerText()
      for (const workspace of [
        '环境试验规范核查',
        '机载软件代码审查',
        '接口协议与联调文档',
        '部门周报与会议纪要',
        '技术方案评审材料',
      ]) {
        expect(wsListText).toContain(workspace)
      }

      expect(await portalPage.locator('#overview').innerText()).not.toContain('内网办公与研发辅助系统')
      expect(await portalPage.locator('.hero-sub').innerText()).toContain('业务数据不出本机、全程本地闭环运行')
      expect(await portalPage.locator('.hero-points').innerText()).toContain('数据本机闭环')
      expect(await portalPage.locator('#environment').innerText()).not.toContain('硬件建议')
      expect(await portalPage.locator('footer').count()).toBe(0)
      expect(portalRequests.some(url => (
        url.includes('/plugin-market/skills.json') || url.includes('/plugin-market/index.json')
      ))).toBe(false)

      // Navigate via header link to the standalone /ecosystem page.
      await portalPage.locator('header a[href="/ecosystem"]').click()
      await portalPage.waitForURL(url => url.pathname === '/ecosystem', { timeout: 15_000 })
      expect(new URL(portalPage.url()).pathname).toBe('/ecosystem')

      expect(await portalPage.locator('header a[href="/"]').count()).toBeGreaterThan(0)
      expect(await portalPage.locator('#overview').count()).toBe(0)
      expect(await portalPage.locator('#manual').count()).toBe(0)
      expect(await portalPage.locator('footer').count()).toBe(0)

      const ecoSection = portalPage.locator('#ecosystem')
      await ecoSection.waitFor({ state: 'visible', timeout: 15_000 })
      await expect.poll(() => ecoSection.locator('.skill-card').count(), { timeout: 15_000 }).toBe(1)
      expect(await ecoSection.locator('.skill-card').first().innerText()).toContain(SEED_SKILL_TITLE_ZH)
      expect(await ecoSection.locator('.skill-card').first().innerText()).toContain(SEED_SKILL_NAME)

      // Search & category filter assertions.
      const ecoSearch = ecoSection.getByLabel('搜索独立技能包')
      await ecoSearch.fill('公文')
      await expect.poll(() => ecoSection.locator('.skill-card').count()).toBe(1)
      await ecoSearch.fill('不存在的技能关键字xyz')
      await expect.poll(() => ecoSection.getByText('未找到匹配的技能包').isVisible()).toBe(true)
      await ecoSection.getByRole('button', { name: '查看全部技能' }).click()
      await expect.poll(() => ecoSection.locator('.skill-card').count()).toBe(1)

      const categoryTabs = ecoSection.getByRole('tablist', { name: '技能分类筛选' })
      await categoryTabs.getByRole('tab', { name: /文档与表格/u }).click()
      await expect.poll(() => ecoSection.locator('.skill-card').count()).toBe(1)
      await categoryTabs.getByRole('tab', { name: /全部/u }).click()
      await expect.poll(() => ecoSection.locator('.skill-card').count()).toBe(1)

      // Verify download link points to /plugin-market/skills/<sha256>.tar.gz and returns exact bytes with HTTP 200.
      const downloadLink = ecoSection.locator('a.skill-dl').first()
      const expectedPath = `/plugin-market/skills/${skillSha}.tar.gz`
      const href = await downloadLink.getAttribute('href')
      expect(href).toBe(expectedPath)

      const directDownload = await caFetch(tls.ca, origin + expectedPath)
      expect(directDownload.status).toBe(200)
      expect(directDownload.body.equals(skillArchive)).toBe(true)

      const [browserDownload] = await Promise.all([
        portalPage.waitForEvent('download'),
        downloadLink.click(),
      ])
      const downloadedPath = await browserDownload.path()
      assert(downloadedPath !== null)
      const downloadedBytes = await readFile(downloadedPath)
      expect(downloadedBytes.equals(skillArchive)).toBe(true)

      expect(external).toEqual([])
      expect(portalPageErrors).toEqual([])
      expect(portalConsoleErrors).toEqual([])

      await portalContext.close()
      portalContext = undefined

      // =====================================================================
      // Scenario C: Real `dsh web` client Discover tab + zh-CN image detail
      // =====================================================================
      const adminLogin = await adminApi<{ accessToken: string }>(tls.ca, origin, '/admin/api/login', {
        method: 'POST',
        body: { username: 'admin', password: adminPassword },
      })
      const company = await adminApi<{ id: string }>(tls.ca, origin, '/admin/api/companies', {
        method: 'POST',
        token: adminLogin.accessToken,
        body: { name: COMPANY_NAME },
      })
      await adminApi<{ id: string }>(tls.ca, origin, '/admin/api/users', {
        method: 'POST',
        token: adminLogin.accessToken,
        body: {
          username: EMPLOYEE_USERNAME,
          displayName: EMPLOYEE_DISPLAY_NAME,
          employeeNo: EMPLOYEE_NO,
          companyId: company.id,
          departmentName: EMPLOYEE_DEPT,
          password: employeeInitialPassword,
          mustChangePassword: false,
        },
      })
      const effectiveEmployeePassword = employeeInitialPassword
      const createdKey = await adminApi<{ key: string }>(tls.ca, origin, '/admin/api/client-keys', {
        method: 'POST',
        token: adminLogin.accessToken,
        body: { name: 'plugin-market-ui-e2e' },
      })

      await writeFile(
        enterpriseConfigPath,
        JSON.stringify({
          schema: 1,
          authBase: `${origin}/auth`,
          gatewayBase: `${origin}/v1`,
          clientKey: createdKey.key,
        }) + '\n',
        'utf8',
      )

      const webPort = await freePort()
      webClient = await startClientWebHost({
        port: webPort,
        homeDir: clientHome,
        agentsDir: clientAgents,
        skillsDir: clientSkills,
        enterpriseConfigPath,
        absentDeployPath,
        caFile: tls.caFile,
      })

      clientContext = await browser.newContext({
        ignoreHTTPSErrors: true,
        locale: 'zh-CN',
        viewport: { width: 1440, height: 960 },
      })
      await attachAirGapGuard(clientContext, [origin, webClient.url], external)
      const clientPage: Page = await clientContext.newPage()
      const pageErrors: string[] = []
      const consoleErrors: string[] = []
      clientPage.on('pageerror', (error) => { pageErrors.push(String(error)) })
      clientPage.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push(message.text())
      })
      const webOrigin = new URL(webClient.url).origin

      await clientPage.goto(webClient.url, { waitUntil: 'domcontentloaded' })
      const loginDialog = clientPage.getByRole('dialog', { name: '账号登录' })
      await loginDialog.waitFor({ state: 'visible', timeout: 25_000 })
      await loginDialog.getByLabel('账号名').fill(EMPLOYEE_USERNAME)
      await loginDialog.getByLabel('密码', { exact: true }).fill(effectiveEmployeePassword)
      const companyBox = loginDialog.getByRole('combobox', { name: '单位' })
      await companyBox.click()
      await clientPage.getByRole('option', { name: COMPANY_NAME, exact: true }).click()
      await loginDialog.getByRole('button', { name: '登录', exact: true }).click()
      await loginDialog.waitFor({ state: 'hidden', timeout: 20_000 })

      const pluginsBtn = clientPage.getByRole('button', { name: '插件', exact: true })
      if (!(await pluginsBtn.isVisible().catch(() => false))) {
        await clientPage.getByRole('button', { name: '设置', exact: true }).click()
      }
      await pluginsBtn.click()
      await clientPage.getByRole('tab', { name: '发现', exact: true }).click()

      const entryCard = clientPage.locator(`[data-market-entry="${UI_PLUGIN_NAME}"]`)
      await entryCard.waitFor({ state: 'visible', timeout: 20_000 })
      expect(await entryCard.innerText()).toContain(UI_PLUGIN_EDITED_TITLE)

      await entryCard.getByRole('button', { name: `查看 ${UI_PLUGIN_EDITED_TITLE}`, exact: true }).click()
      const detailView = clientPage.locator(`[data-market-detail="${UI_PLUGIN_NAME}"]`)
      await detailView.waitFor({ state: 'visible', timeout: 20_000 })

      await expect.poll(() => detailView.innerText(), { timeout: 20_000 }).toContain(UI_PLUGIN_ZH_HEADING)
      expect(await detailView.innerText()).toContain(UI_PLUGIN_ZH_BODY)

      const detailImg = detailView.locator('img[src*="/api/plugin-market/detail-file"]').first()
      await detailImg.waitFor({ state: 'visible', timeout: 20_000 })
      await expect.poll(() => detailImg.evaluate((el) => {
        const img = el as HTMLImageElement
        return img.complete && img.naturalWidth > 0
      }), { timeout: 20_000 }).toBe(true)

      const imgSrc = await detailImg.getAttribute('src')
      assert(imgSrc !== null)
      const resolvedImgUrl = new URL(imgSrc, webOrigin)
      expect(resolvedImgUrl.origin).toBe(webOrigin)
      expect(resolvedImgUrl.pathname).toBe('/api/plugin-market/detail-file')
      expect(resolvedImgUrl.searchParams.get('document')).toBeTruthy()
      expect(resolvedImgUrl.searchParams.get('path')).toBe('assets/demo.png')

      expect(external).toEqual([])

      // =====================================================================
      // Scenario D: Default vendor/enterprise-style offline update closed loop
      // =====================================================================
      // 1. Install v1.0.0 into the real `dsh web` profile via the Discover UI.
      await detailView.getByRole('button', { name: '发现' }).click()
      await entryCard.waitFor({ state: 'visible', timeout: 20_000 })
      await entryCard.getByRole('button', { name: `安装 ${UI_PLUGIN_EDITED_TITLE}`, exact: true }).click()

      const discoverConfirmDialog = clientPage.getByRole('dialog', { name: `安装「${UI_PLUGIN_EDITED_TITLE}」？` })
      await discoverConfirmDialog.waitFor({ state: 'visible', timeout: 15_000 })
      await discoverConfirmDialog.getByRole('button', { name: '安装', exact: true }).click()

      // `installFrom` enters `checking` immediately and advances into `starting`/`running`/`done`
      // without pausing at an idle confirmation footer unless inspection refuses or awaits confirmation.
      const installPhase = clientPage.locator('[data-install-phase]').first()
      await installPhase.waitFor({ state: 'visible', timeout: 20_000 })
      const installDialog = clientPage.getByRole('dialog').filter({ has: clientPage.locator('[data-install-phase]') }).first()
      let confirmedClickSent = false
      const deadline = Date.now() + 60_000
      while (Date.now() < deadline) {
        const phase = await installPhase.getAttribute('data-install-phase').catch(() => null)
        if (phase === 'done') break
        const dialogText = await installDialog.innerText().catch(() => '')
        if (phase === 'failed' || phase === 'unknown' || dialogText.includes('无法安装此插件')) {
          throw new Error(`Plugin install dialog reported an error (phase=${String(phase)}):\n${dialogText}`)
        }
        if (phase === 'idle' && !confirmedClickSent) {
          const confirmBtn = installDialog.getByRole('button', { name: '安装', exact: true })
          if (await confirmBtn.isVisible().catch(() => false)) {
            await confirmBtn.click()
            confirmedClickSent = true
            continue
          }
        }
        await clientPage.waitForTimeout(250)
      }
      const finalPhase = await installPhase.getAttribute('data-install-phase').catch(() => null)
      if (finalPhase !== 'done') {
        const dialogText = await installDialog.innerText().catch(() => '<dialog unavailable>')
        throw new Error(`Plugin install did not reach phase="done" (last phase=${String(finalPhase)}):\n${dialogText}`)
      }
      await installDialog.getByRole('button', { name: '关闭', exact: true }).click()
      await clientPage.locator('[data-install-phase="done"]').waitFor({ state: 'hidden', timeout: 15_000 })

      const clientPluginManifestPath = join(clientHome, 'profiles', 'web', 'node_modules', '@intranet', 'ui-demo-plugin', 'package.json')
      const readClientPluginVersion = async (): Promise<string> => {
        const parsed: unknown = JSON.parse(await readFile(clientPluginManifestPath, 'utf8'))
        assert(typeof parsed === 'object' && parsed !== null && 'version' in parsed && typeof parsed.version === 'string')
        return parsed.version
      }
      expect(await readClientPluginVersion()).toBe('1.0.0')

      // 2. Upload and publish v1.1.0 through the HTTPS admin API (strict CA verification).
      await uploadAndCommitAdmin(tls.ca, origin, adminLogin.accessToken, 'plugin', 'ui-demo-plugin-1.1.0.tgz', uiPluginV110Tgz, {
        titleZh: UI_PLUGIN_EDITED_TITLE,
        descriptionZh: '通过管理后台分片上传并附带图文详情的插件',
      })

      // 3. Reload the client to trigger silent update checking and assert sidebar badge visibility under default enterprise-style.
      await clientPage.reload({ waitUntil: 'domcontentloaded' })
      const updateBadge = clientPage.locator('[data-testid="plugins-update-badge"]')
      await updateBadge.waitFor({ state: 'visible', timeout: 30_000 })
      expect(await updateBadge.isVisible()).toBe(true)
      expect((await updateBadge.textContent())?.trim()).toBe('1')
      const badgeStyles = await updateBadge.evaluate((el) => {
        const styles = getComputedStyle(el)
        return {
          display: styles.display,
          visibility: styles.visibility,
          backgroundColor: styles.backgroundColor,
        }
      })
      expect(badgeStyles.display).not.toBe('none')
      expect(badgeStyles.visibility).toBe('visible')
      expect(badgeStyles.backgroundColor).toBe('rgb(0, 129, 204)')
      const badgeBox = await updateBadge.boundingBox()
      assert(badgeBox !== null)
      expect(badgeBox.width).toBeGreaterThan(0)
      expect(badgeBox.height).toBeGreaterThan(0)

      // 4. Open Plugins page, assert banner copy and direct "更新" button on the Discover card.
      const sidebarPluginsBtn = clientPage.locator('button', { has: updateBadge }).first()
      if (!(await sidebarPluginsBtn.isVisible().catch(() => false))) {
        await clientPage.getByRole('button', { name: '设置', exact: true }).click()
      }
      await sidebarPluginsBtn.click()

      const updateBanner = clientPage.locator('[data-testid="plugins-update-banner"]')
      await updateBanner.waitFor({ state: 'visible', timeout: 20_000 })
      expect(await updateBanner.innerText()).toContain('检测到 1 个已安装插件有新版本可用')

      await clientPage.getByRole('tab', { name: '发现', exact: true }).click()
      const updatedEntryCard = clientPage.locator(`[data-market-entry="${UI_PLUGIN_NAME}"]`)
      await updatedEntryCard.waitFor({ state: 'visible', timeout: 20_000 })
      const directUpdateBtn = updatedEntryCard.getByRole('button', { name: `将 ${UI_PLUGIN_EDITED_TITLE} 更新到 1.1.0`, exact: true })
      await directUpdateBtn.waitFor({ state: 'visible', timeout: 20_000 })
      expect((await directUpdateBtn.innerText()).trim()).toBe('更新')
      expect(await updatedEntryCard.innerText()).not.toContain('有新版本')

      // Click the Discover card's direct "更新" button to verify UpdateDialog confirmation opens, then cancel without updating.
      await directUpdateBtn.click()
      const updateConfirmDialog = clientPage.getByRole('dialog')
      await updateConfirmDialog.waitFor({ state: 'visible', timeout: 15_000 })
      const updateConfirmText = await updateConfirmDialog.innerText()
      expect(updateConfirmText).toContain(UI_PLUGIN_NAME)
      expect(updateConfirmText).toContain('1.1.0')
      await updateConfirmDialog.getByRole('button', { name: '取消', exact: true }).click()
      await updateConfirmDialog.waitFor({ state: 'hidden', timeout: 15_000 })
      expect(await readClientPluginVersion()).toBe('1.0.0')

      // 5. Trigger one-click update all, then verify badge/banner zero out and version advances to 1.1.0.
      const updateAllBtn = clientPage.locator('[data-testid="plugins-update-all-button"]')
      await updateAllBtn.waitFor({ state: 'visible', timeout: 15_000 })
      await updateAllBtn.click()

      await expect.poll(() => updateBadge.count(), { timeout: 90_000 }).toBe(0)
      await expect.poll(async () => {
        if ((await updateBanner.count()) === 0) return true
        if (!(await updateBanner.isVisible().catch(() => false))) return true
        const text = await updateBanner.innerText()
        return !text.includes('检测到 1 个已安装插件有新版本可用') && !text.includes('有新版本可用')
      }, { timeout: 30_000 }).toBe(true)

      await clientPage.getByRole('tab', { name: '已安装', exact: true }).click()
      await expect.poll(async () => {
        const pageText = await clientPage.locator('body').innerText()
        return pageText.includes(UI_PLUGIN_NAME) || pageText.includes(UI_PLUGIN_EDITED_TITLE)
      }, { timeout: 20_000 }).toBe(true)
      const installedCard = clientPage.locator(`[data-plugin-package="${UI_PLUGIN_NAME}"]`)
      await installedCard.waitFor({ state: 'visible', timeout: 20_000 })
      await installedCard.getByRole('button', { name: /^查看 /u }).click()
      const installedDetail = clientPage.locator(`[data-plugin-detail="${UI_PLUGIN_NAME}"]`)
      await installedDetail.waitFor({ state: 'visible', timeout: 20_000 })
      await expect.poll(() => installedDetail.innerText(), { timeout: 20_000 }).toContain('1.1.0')
      expect(await readClientPluginVersion()).toBe('1.1.0')

      expect(external).toEqual([])
      expect(pageErrors).toEqual([])
      expect(consoleErrors).toEqual([])
    } catch (error) {
      const activePage = browser?.contexts().flatMap(ctx => ctx.pages()).at(-1)
      await activePage?.screenshot({
        path: join(tmpdir(), 'dsh-plugin-market-ui-e2e-failure.png'),
        fullPage: true,
      }).catch(() => undefined)
      throw error
    } finally {
      await clientContext?.close().catch(() => undefined)
      await portalContext?.close().catch(() => undefined)
      await adminContext?.close().catch(() => undefined)
      await browser?.close().catch(() => undefined)
      await webClient?.stop().catch(() => undefined)
      if (server !== undefined) {
        server.kill('SIGTERM')
        await server.catch(() => undefined)
      }
      await rm(root, { recursive: true, force: true }).catch(() => undefined)
    }
  }, 420_000)
})
