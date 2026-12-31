import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type BrowserContext, type ConsoleMessage, type Page } from 'playwright'
import { describe, expect, test } from 'vitest'
import { materializeTlsFixture } from '../../../packages/host/webserver/tests/tls-fixture.ts'
import {
  REPO_ROOT,
  ZH_BROWSER_LOCALE,
  connectFreshWorkspaceZh,
  probeFreePort,
  requireDist,
  saveFailureShot,
  writeComposerDraft,
} from './support.ts'

const CLIENT_KEY_FIXTURE = 'k-enterprise-login-fixture'
const DEMO_USERNAME = 'alice.dev'
const DEMO_USER_ID = 'usr_e2e_alice'
const DEMO_DISPLAY_NAME = '张敏'
const DEMO_COMPANY = '测试企业'
const DEMO_EMPLOYEE_NO = '009527'
const DEMO_DEPARTMENT = '研发部'
const DEMO_INITIAL_PASS = 'InitDemoPass#2026a'
const DEMO_NEW_PASS = 'NewDemoPass#2026b'
const DEMO_COMPANY_ID = 'co-e2e-test'
const OTHER_COMPANY_ID = 'co-e2e-avionics'
const OTHER_COMPANY = '航电系统公司'
const LOGIN_COMPANIES = [
  { id: OTHER_COMPANY_ID, name: OTHER_COMPANY },
  { id: DEMO_COMPANY_ID, name: DEMO_COMPANY },
] as const
const ADMIN_USERNAME = 'admin'
const ADMIN_USER_ID = 'usr_e2e_admin'
const ADMIN_PASS = '{{SECRET_4rgflqdi}}'
const BRAND_NAME_ZH = '机载Harness办公助手'

const PIN_BROWSE_PATCH_PATH = fileURLToPath(new URL('./pin-browse-picker.overlay.yml', import.meta.url))

type StubPhase = 'must-change' | 'active-1' | 'restarted' | 'disabled'

interface GatewayModelFixture {
  id: string
  displayName: string
  contextLength: number
  maxOutputTokens: number
  capabilities: {
    tools: boolean
    image: boolean
    reasoning: boolean
  }
}

interface CapturedRequest {
  path: string
  authorization: string | undefined
  clientKey: string | undefined
  body: Record<string, unknown> | undefined
}

interface EnterpriseStubHandle {
  origin: string
  setPhase: (phase: StubPhase) => void
  getLatestAccessToken: () => string
  getLoginRequests: () => readonly CapturedRequest[]
  getChangePasswordRequests: () => readonly CapturedRequest[]
  getRefreshRequests: () => readonly CapturedRequest[]
  getModelRequests: () => readonly CapturedRequest[]
  getChatRequests: () => readonly CapturedRequest[]
  close: () => Promise<void>
}

interface WebServerHandle {
  url: string
  logs: () => string
  stop: () => Promise<void>
}

const AUTHORIZED_MODELS: readonly GatewayModelFixture[] = [
  {
    id: 'intranet-alpha',
    displayName: 'Intranet Alpha',
    contextLength: 131072,
    maxOutputTokens: 8192,
    capabilities: { tools: true, image: false, reasoning: false },
  },
  {
    id: 'intranet-beta',
    displayName: 'Intranet Beta',
    contextLength: 131072,
    maxOutputTokens: 8192,
    capabilities: { tools: true, image: false, reasoning: true },
  },
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string))
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  const parsed: unknown = JSON.parse(raw)
  return isRecord(parsed) ? parsed : {}
}

function sendJson(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
  })
  res.end(body)
}

function sendSseCompletion(res: ServerResponse, model: string, content: string): void {
  const chunk1 = JSON.stringify({
    id: 'chatcmpl-e2e-1',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
  })
  const chunk2 = JSON.stringify({
    id: 'chatcmpl-e2e-1',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
  })
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'close',
  })
  res.end(`data: ${chunk1}\n\ndata: ${chunk2}\n\ndata: [DONE]\n\n`)
}

function expiresAtMsAfterSeconds(seconds: number): number {
  return Date.now() + seconds * 1000
}

function headerString(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined
}

async function startEnterpriseAuthAndGatewayStub(
  certFile: string,
  keyFile: string,
): Promise<EnterpriseStubHandle> {
  const [cert, key] = await Promise.all([readFile(certFile), readFile(keyFile)])
  let phase: StubPhase = 'must-change'
  let activeAccessToken = ''
  let activeRefreshToken = ''
  let refreshSequence = 1

  const loginRequests: CapturedRequest[] = []
  const changePasswordRequests: CapturedRequest[] = []
  const refreshRequests: CapturedRequest[] = []
  const modelRequests: CapturedRequest[] = []
  const chatRequests: CapturedRequest[] = []

  const server = createHttpsServer({ cert, key }, (req, res) => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0] ?? '/'
      const authorization = headerString(req.headers.authorization)
      const clientKey = headerString(req.headers['x-dsh-client-key'])

      if (req.method === 'GET' && path === '/auth/companies') {
        sendJson(res, 200, { companies: [...LOGIN_COMPANIES] })
        return
      }

      if (req.method === 'POST' && path === '/auth/login') {
        const body = await readJsonBody(req)
        loginRequests.push({ path, authorization, clientKey, body })
        // LGN-02: administrators are exempt from the company check.
        if (body.username === ADMIN_USERNAME && body.password === ADMIN_PASS) {
          phase = 'active-1'
          refreshSequence += 1
          activeAccessToken = `at-admin-${String(refreshSequence)}`
          activeRefreshToken = `rt-admin-${String(refreshSequence)}`
          sendJson(res, 200, {
            userId: ADMIN_USER_ID,
            username: ADMIN_USERNAME,
            displayName: '系统管理员',
            company: '',
            department: '',
            employeeNo: '',
            accessToken: activeAccessToken,
            accessExpiresAt: expiresAtMsAfterSeconds(3600),
            refreshToken: activeRefreshToken,
            refreshExpiresAt: expiresAtMsAfterSeconds(7 * 24 * 3600),
            mustChangePassword: false,
          })
          return
        }
        if (phase === 'disabled') {
          sendJson(res, 403, { error: { code: 'account_disabled' } })
          return
        }
        if (body.username !== DEMO_USERNAME || body.password !== DEMO_INITIAL_PASS) {
          sendJson(res, 401, { error: { code: 'invalid_credentials' } })
          return
        }
        // Regular users must pick their own company; mismatches never count as password failures.
        if (typeof body.companyId !== 'string' || body.companyId === '') {
          sendJson(res, 400, { error: { code: 'company_required' } })
          return
        }
        if (body.companyId !== DEMO_COMPANY_ID) {
          sendJson(res, 403, { error: { code: 'company_mismatch' } })
          return
        }
        activeAccessToken = 'at-limited-1'
        sendJson(res, 200, {
          userId: DEMO_USER_ID,
          username: DEMO_USERNAME,
          displayName: DEMO_DISPLAY_NAME,
          company: DEMO_COMPANY,
          department: DEMO_DEPARTMENT,
          employeeNo: DEMO_EMPLOYEE_NO,
          accessToken: activeAccessToken,
          accessExpiresAt: expiresAtMsAfterSeconds(1800),
          mustChangePassword: true,
        })
        return
      }

      if (req.method === 'POST' && path === '/auth/change-password') {
        const body = await readJsonBody(req)
        changePasswordRequests.push({ path, authorization, clientKey, body })
        if (authorization !== 'Bearer at-limited-1' || body.oldPassword !== DEMO_INITIAL_PASS) {
          sendJson(res, 401, { error: { code: 'invalid_credentials' } })
          return
        }
        if (body.newPassword !== DEMO_NEW_PASS) {
          sendJson(res, 400, { error: { code: 'weak_password' } })
          return
        }
        phase = 'active-1'
        activeAccessToken = 'at-1'
        activeRefreshToken = 'rt-1'
        sendJson(res, 200, {
          userId: DEMO_USER_ID,
          username: DEMO_USERNAME,
          displayName: DEMO_DISPLAY_NAME,
          company: DEMO_COMPANY,
          department: DEMO_DEPARTMENT,
          employeeNo: DEMO_EMPLOYEE_NO,
          accessToken: activeAccessToken,
          accessExpiresAt: expiresAtMsAfterSeconds(3600),
          refreshToken: activeRefreshToken,
          refreshExpiresAt: expiresAtMsAfterSeconds(7 * 24 * 3600),
          mustChangePassword: false,
        })
        return
      }

      if (req.method === 'POST' && path === '/auth/refresh') {
        const body = await readJsonBody(req)
        refreshRequests.push({ path, authorization, clientKey, body })
        if (phase === 'disabled') {
          sendJson(res, 403, { error: { code: 'account_disabled' } })
          return
        }
        if (!activeRefreshToken || body.refreshToken !== activeRefreshToken) {
          sendJson(res, 401, { error: { code: 'refresh_token_invalid' } })
          return
        }
        refreshSequence += 1
        activeAccessToken = `at-${String(refreshSequence)}`
        activeRefreshToken = `rt-${String(refreshSequence)}`
        sendJson(res, 200, {
          userId: DEMO_USER_ID,
          username: DEMO_USERNAME,
          displayName: DEMO_DISPLAY_NAME,
          company: DEMO_COMPANY,
          department: DEMO_DEPARTMENT,
          employeeNo: DEMO_EMPLOYEE_NO,
          accessToken: activeAccessToken,
          accessExpiresAt: expiresAtMsAfterSeconds(3600),
          refreshToken: activeRefreshToken,
          refreshExpiresAt: expiresAtMsAfterSeconds(7 * 24 * 3600),
          mustChangePassword: false,
        })
        return
      }

      if (req.method === 'POST' && path === '/auth/logout') {
        await readJsonBody(req)
        res.writeHead(204)
        res.end()
        return
      }

      if (req.method === 'GET' && path === '/v1/models') {
        modelRequests.push({ path, authorization, clientKey, body: undefined })
        if (phase === 'disabled') {
          sendJson(res, 403, { error: { code: 'account_disabled' } })
          return
        }
        if (
          phase === 'must-change'
          || !activeAccessToken
          || authorization !== `Bearer ${activeAccessToken}`
          || clientKey !== CLIENT_KEY_FIXTURE
        ) {
          sendJson(res, 401, { error: { code: 'unauthorized' } })
          return
        }
        sendJson(res, 200, {
          object: 'list',
          data: [...AUTHORIZED_MODELS],
        })
        return
      }

      if (req.method === 'POST' && path === '/v1/chat/completions') {
        const body = await readJsonBody(req)
        chatRequests.push({ path, authorization, clientKey, body })
        if (phase === 'disabled') {
          sendJson(res, 403, { error: { code: 'account_disabled', message: 'Account disabled' } })
          return
        }
        if (
          !activeAccessToken
          || authorization !== `Bearer ${activeAccessToken}`
          || clientKey !== CLIENT_KEY_FIXTURE
        ) {
          sendJson(res, 401, { error: { code: 'token_expired', message: 'Token expired' } })
          return
        }
        const model = typeof body.model === 'string' && body.model ? body.model : 'intranet-alpha'
        const replyText = phase === 'restarted' ? 'E2E_GATEWAY_REPLY_TWO' : 'E2E_GATEWAY_REPLY_ONE'
        sendSseCompletion(res, model, replyText)
        return
      }

      sendJson(res, 404, { error: { code: 'not_found' } })
    })()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('enterprise stub did not bind an IPv4 port')
  }
  const origin = ['https://127.0.0.1', String(address.port)].join(':')

  return {
    origin,
    setPhase: (nextPhase) => {
      phase = nextPhase
      if (nextPhase === 'restarted') {
        // 新重启的 Web Host 内存中不应保留 at-1，同时令网关不再接受 at-1，
        // 迫使通过 /auth/refresh 使用持久化 refreshToken 换取新访问令牌。
        activeAccessToken = ''
      }
    },
    getLatestAccessToken: () => activeAccessToken,
    getLoginRequests: () => [...loginRequests],
    getChangePasswordRequests: () => [...changePasswordRequests],
    getRefreshRequests: () => [...refreshRequests],
    getModelRequests: () => [...modelRequests],
    getChatRequests: () => [...chatRequests],
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => { resolve() })
      })
    },
  }
}

function buildIsolatedChildEnv(options: {
  homeDir: string
  agentsDir: string
  skillsDir: string
  enterpriseConfigPath: string
  absentDeployPath: string
  caFile: string
}): NodeJS.ProcessEnv {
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
  return {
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
  }
}

async function startEnterpriseWebServer(options: {
  port: number
  env: NodeJS.ProcessEnv
  patchPath?: string
}): Promise<WebServerHandle> {
  const cliEntry = join(REPO_ROOT, 'apps/cli/lib/bin.js')
  const logs: string[] = []
  let child: ChildProcess | undefined
  let exited = false
  let settled = false

  const url = await new Promise<string>((resolve, reject) => {
    const started = spawn(
      process.execPath,
      [
        cliEntry,
        '--profile',
        'web',
        '--patch',
        options.patchPath ?? PIN_BROWSE_PATCH_PATH,
        '--no-open',
        '--port',
        String(options.port),
      ],
      {
        cwd: REPO_ROOT,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    child = started

    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`enterprise dsh web did not become ready within 45s:\n${logs.join('')}`))
    }, 45_000)

    const handleChunk = (chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      logs.push(text)
      if (settled) return
      const match = /dsh web: (http:\/\/[^\s]+)/u.exec(logs.join(''))
      if (match?.[1]) {
        settled = true
        clearTimeout(timeout)
        resolve(match[1])
      }
    }

    started.stdout?.on('data', handleChunk)
    started.stderr?.on('data', handleChunk)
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
      reject(new Error(`enterprise dsh web exited before ready (code=${String(code)}, signal=${String(signal)}):\n${logs.join('')}`))
    })
  })

  return {
    url,
    logs: () => logs.join(''),
    stop: async () => {
      if (!child || exited) return
      await new Promise<void>((resolve) => {
        const running = child
        if (!running) {
          resolve()
          return
        }
        const forceTimer = setTimeout(() => {
          if (!exited) running.kill('SIGKILL')
        }, 5_000)
        running.once('exit', () => {
          exited = true
          clearTimeout(forceTimer)
          resolve()
        })
        running.kill('SIGTERM')
      })
    },
  }
}

async function attachPageObservers(
  page: Page,
  stubOrigin: string,
  consoleErrors: string[],
  pageErrors: string[],
  externalRequests: string[],
): Promise<void> {
  const onConsole = (message: ConsoleMessage): void => {
    if (message.type() === 'error') {
      consoleErrors.push(message.text())
    }
  }
  page.on('console', onConsole)
  page.on('pageerror', (error) => {
    pageErrors.push(error.message)
  })
  await page.route('**/*', async (route) => {
    const reqUrl = route.request().url()
    if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl.startsWith(stubOrigin)) {
      await route.continue()
      return
    }
    const parsedUrl = new URL(reqUrl)
    if (parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost') {
      await route.continue()
      return
    }
    externalRequests.push(`${route.request().method()} ${reqUrl}`)
    await route.abort()
  })
}

const CLASSIFIED_WARNING_ZH = '禁止处理、存储、传输涉密文件'
const FORBIDDEN_REFERENCE_TEXT = /航空RAG工作助手|演示公司|孙经理|一级单位|二级单位|三级单位/u

/**
 * PRD v3.2 §3.6.2: the login overlay renders no top warning bar, only the aviation canvas and card.
 */
async function expectNoLoginBanner(page: Page): Promise<void> {
  const overlay = page.locator('[data-variant="enterprise-login"]')
  await overlay.waitFor({ state: 'visible', timeout: 15_000 })
  expect(await overlay.locator('[data-classified-banner]').count()).toBe(0)
  expect(await overlay.locator('[role="note"]').count()).toBe(0)
  expect(await overlay.innerText()).not.toContain(CLASSIFIED_WARNING_ZH)
}

const CLASSIFIED_BANNER_RED_LIGHT = 'rgb(236, 19, 19)'
const CLASSIFIED_BANNER_RED_DARK = 'rgb(242, 90, 90)'

/**
 * SEC-01: exactly one non-dismissible red banner carrying the exact Chinese copy on the main app,
 * rendered as bold 16px red text on a transparent background with no border, icon, or truncation (PRD v3.2 §3.6.2).
 */
async function expectClassifiedBanner(page: Page, expectedTheme?: 'light' | 'dark'): Promise<{ color: string }> {
  const banner = page.locator('#root [data-classified-banner]')
  await banner.waitFor({ state: 'visible', timeout: 15_000 })
  expect(await banner.count()).toBe(1)
  expect((await banner.innerText()).trim()).toBe(CLASSIFIED_WARNING_ZH)
  expect(await banner.locator('button').count()).toBe(0)
  expect(await banner.locator('svg').count()).toBe(0)
  const box = await banner.boundingBox()
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(36)
  const style = await banner.evaluate((el) => {
    const computed = getComputedStyle(el)
    const span = el.querySelector('span')
    const dark = document.body.hasAttribute('data-ds-dark-theme')
    return {
      dark,
      color: computed.color,
      background: computed.backgroundColor,
      backgroundImage: computed.backgroundImage,
      borderBottomWidth: computed.borderBottomWidth,
      fontSize: computed.fontSize,
      fontWeight: computed.fontWeight,
      scrollWidth: span ? span.scrollWidth : el.scrollWidth,
      clientWidth: span ? span.clientWidth : el.clientWidth,
    }
  })
  expect(style.background).toBe('rgba(0, 0, 0, 0)')
  expect(style.backgroundImage).toBe('none')
  expect(style.borderBottomWidth).toBe('0px')
  expect(style.fontSize).toBe('16px')
  expect(Number(style.fontWeight)).toBeGreaterThanOrEqual(600)
  expect(style.scrollWidth).toBeLessThanOrEqual(style.clientWidth + 1)
  const isDark = expectedTheme === undefined ? style.dark : expectedTheme === 'dark'
  expect(style.color).toBe(isDark ? CLASSIFIED_BANNER_RED_DARK : CLASSIFIED_BANNER_RED_LIGHT)
  return { color: style.color }
}

/** LGN-01: offline aviation canvas, light card, brand header and controlled badge in the given theme. */
async function expectAviationLoginCard(page: Page, dialogName: string): Promise<void> {
  const dialog = page.getByRole('dialog', { name: dialogName })
  await dialog.waitFor({ state: 'visible', timeout: 20_000 })
  expect(await dialog.innerText()).toContain('机载Harness办公助手')
  expect(await dialog.getByText('受控', { exact: true }).isVisible()).toBe(true)
  expect(await dialog.getByText('智能研发与办公辅助平台', { exact: true }).isVisible()).toBe(true)
  expect(await dialog.innerText()).not.toContain('企业内网')
  expect(await dialog.getByText('如有疑问请联系系统管理员', { exact: true }).isVisible()).toBe(true)
  expect(await dialog.evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgb(255, 255, 255)')
  const logoLoaded = await dialog.locator('img').first().evaluate(async (img) => {
    const image = img as HTMLImageElement
    if (!image.complete) await new Promise((resolve) => { image.addEventListener('load', resolve, { once: true }) })
    return image.naturalWidth > 0 && new URL(image.currentSrc).origin === location.origin
  })
  expect(logoLoaded).toBe(true)
  const canvas = page.locator('[data-variant="enterprise-login"]')
  const backgroundUrl = await canvas.evaluate(el => /url\("?([^")]+)"?\)/u.exec(getComputedStyle(el).backgroundImage)?.[1] ?? '')
  expect(backgroundUrl).toMatch(/enterprise-login-bg[^/]*\.webp$/u)
  expect(new URL(backgroundUrl).origin).toBe(new URL(page.url()).origin)
  const backgroundLoaded = await page.evaluate(async (src) => {
    const image = new Image()
    image.src = src
    await image.decode()
    return image.naturalWidth
  }, backgroundUrl)
  expect(backgroundLoaded).toBeGreaterThan(1000)
  expect(await page.locator('body').innerText()).not.toMatch(FORBIDDEN_REFERENCE_TEXT)
}

/** LGN-02: pick a company through the searchable combobox by typing part of its name. */
async function chooseLoginCompany(page: Page, keyword: string, name: string): Promise<void> {
  const dialog = page.getByRole('dialog', { name: '账号登录' })
  const company = dialog.getByRole('combobox', { name: '单位' })
  await company.click()
  await company.fill(keyword)
  const option = page.getByRole('option', { name, exact: true })
  await option.waitFor({ state: 'visible', timeout: 10_000 })
  expect(await page.getByRole('option').allInnerTexts()).toEqual([name])
  await option.click()
  await expect.poll(() => company.inputValue()).toBe(name)
  expect(await company.getAttribute('aria-expanded')).toBe('false')
}

interface BrandFit {
  text: string
  textAlign: string
  textOverflow: string
  fontSize: number
  nameScroll: number
  nameClient: number
  nameRight: number
  brandScroll: number
  brandClient: number
  brandRight: number
  markCount: number
  markWidth: string | null
  markHeight: string | null
  markAlt: string | null
  markSrc: string
  sidebarWidth: number
}

/** LGO-06: measure the top-left product title and its clipping container in the live sidebar. */
async function measureSidebarBrand(page: Page): Promise<BrandFit> {
  const name = page.locator('#root [class*="brandName"]').filter({ hasText: new RegExp(`^${BRAND_NAME_ZH}$`, 'u') }).first()
  await name.waitFor({ state: 'visible', timeout: 15_000 })
  return await name.evaluate((el) => {
    const brand = el.closest<HTMLElement>('[class*="brandIdentity"]') ?? el.parentElement
    if (!brand) throw new Error('sidebar brand container not found')
    const sidebar = el.closest<HTMLElement>('[class*="sidebarCol"]')
    const nameBox = el.getBoundingClientRect()
    const brandBox = brand.getBoundingClientRect()
    const computed = getComputedStyle(el)
    const marks = Array.from(brand.querySelectorAll<HTMLImageElement>('img'))
    const mark = marks[0]
    return {
      text: (el.textContent ?? '').trim(),
      textAlign: computed.textAlign,
      textOverflow: computed.textOverflow,
      fontSize: Number.parseFloat(computed.fontSize),
      nameScroll: el.scrollWidth,
      nameClient: el.clientWidth,
      nameRight: nameBox.right,
      brandScroll: brand.scrollWidth,
      brandClient: brand.clientWidth,
      brandRight: brandBox.right,
      markCount: marks.length,
      markWidth: mark?.getAttribute('width') ?? null,
      markHeight: mark?.getAttribute('height') ?? null,
      markAlt: mark?.getAttribute('alt') ?? null,
      markSrc: mark?.getAttribute('src') ?? '',
      sidebarWidth: Math.round(sidebar?.getBoundingClientRect().width ?? 0),
    }
  })
}

/**
 * LGO-06: the pure square emblem and default title render unclipped
 * (scrollWidth <= clientWidth) while keeping ellipsis fallback for long locales.
 */
function expectBrandFits(fit: BrandFit, label: string): void {
  expect(fit.markCount, label).toBe(1)
  expect(fit.markWidth, label).toBe('24')
  expect(fit.markHeight, label).toBe('24')
  expect(fit.markAlt, label).toBe('')
  expect(fit.markSrc, label).toContain('avic-logo')
  expect(fit.markSrc, label).not.toContain('avic-airborne')
  expect(fit.text, label).toBe(BRAND_NAME_ZH)
  expect(fit.textOverflow, label).toBe('ellipsis')
  expect(fit.nameScroll, label).toBeLessThanOrEqual(fit.nameClient)
  expect(fit.brandScroll, label).toBeLessThanOrEqual(fit.brandClient)
  expect(fit.nameRight, label).toBeLessThanOrEqual(fit.brandRight + 0.5)
  expect(fit.fontSize, label).toBeGreaterThanOrEqual(11)
  expect(fit.fontSize, label).toBeLessThanOrEqual(18)
}

/** Drag the sidebar resize handle so the expanded sidebar settles at the requested width. */
async function dragSidebarTo(page: Page, from: number, to: number): Promise<void> {
  const y = Math.round((page.viewportSize()?.height ?? 720) / 2)
  await page.mouse.move(from, y)
  await page.mouse.down()
  await page.mouse.move(Math.round((from + to) / 2), y, { steps: 4 })
  await page.mouse.move(to, y, { steps: 4 })
  await page.mouse.up()
}

async function verifySidebarBrandAcrossWidthsAndScales(page: Page): Promise<void> {
  // Default 280px sidebar.
  const initial = await measureSidebarBrand(page)
  expect(initial.sidebarWidth).toBe(280)
  expectBrandFits(initial, 'default 280px sidebar')

  // Minimum 264px sidebar: drag well past the clamp floor.
  await dragSidebarTo(page, initial.sidebarWidth, 120)
  await expect.poll(async () => (await measureSidebarBrand(page)).sidebarWidth, { timeout: 5_000 }).toBe(264)
  expectBrandFits(await measureSidebarBrand(page), 'minimum 264px sidebar')

  // Root font-size scaling (client font tiers) must not inflate the px-bounded title.
  await page.evaluate(() => { document.documentElement.style.fontSize = '24px' })
  expectBrandFits(await measureSidebarBrand(page), 'root font-size 24px at 264px')
  await page.evaluate(() => { document.documentElement.style.removeProperty('font-size') })

  // System/browser DPI scaling 125%–200% at the minimum width.
  const viewport = page.viewportSize() ?? { width: 1280, height: 720 }
  const cdp = await page.context().newCDPSession(page)
  try {
    for (const deviceScaleFactor of [1.25, 1.5, 2]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width, height: viewport.height, deviceScaleFactor, mobile: false,
      })
      await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBe(deviceScaleFactor)
      expectBrandFits(await measureSidebarBrand(page), `DPR ${String(deviceScaleFactor)} at 264px`)
    }
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {})
    await cdp.detach().catch(() => {})
  }

  // CSS zoom 200% on a wide window keeps the 264px sidebar expanded and the title whole.
  await page.setViewportSize({ width: viewport.width * 2, height: viewport.height * 2 })
  await page.evaluate(() => { document.documentElement.style.setProperty('zoom', '2') })
  try {
    expectBrandFits(await measureSidebarBrand(page), 'CSS zoom 200% at 264px')
  } finally {
    await page.evaluate(() => { document.documentElement.style.removeProperty('zoom') })
    await page.setViewportSize(viewport)
  }

  // Restore the default width for the rest of the flow.
  const current = await measureSidebarBrand(page)
  await dragSidebarTo(page, current.sidebarWidth, 280)
  await expect.poll(async () => (await measureSidebarBrand(page)).sidebarWidth, { timeout: 5_000 }).toBe(280)
  expectBrandFits(await measureSidebarBrand(page), 'restored 280px sidebar')
}

async function readCredentialsFileIfPresent(credentialsPath: string): Promise<string | undefined> {
  try {
    return await readFile(credentialsPath, 'utf8')
  } catch {
    return undefined
  }
}

describe('enterprise web login, force password change, model discovery & session lifecycle', () => {
  test('S71 closed loop: T18 -> T47 -> T1/model-access-T1/T6 -> T8 -> T13', async () => {
    requireDist()

    const world = await mkdtemp(join(tmpdir(), 'dsh-enterprise-login-e2e-'))
    const homeDir = join(world, 'dsh-home')
    const agentsDir = join(world, 'agents')
    const skillsDir = join(world, 'skills')
    const workspaceDir = join(world, 'workspace')
    const tlsDir = join(world, 'tls')
    const enterpriseConfigPath = join(world, 'enterprise.json')
    const absentDeployPath = join(world, 'absent-deploy.yml')
    const credentialsPath = join(homeDir, '.credentials.yaml')
    const selectionsPath = join(homeDir, 'user-state', 'model-selections.json')

    await Promise.all([
      mkdir(homeDir, { recursive: true }),
      mkdir(agentsDir, { recursive: true }),
      mkdir(skillsDir, { recursive: true }),
      mkdir(workspaceDir, { recursive: true }),
    ])

    const tls = await materializeTlsFixture(tlsDir)
    const stub = await startEnterpriseAuthAndGatewayStub(tls.certFile, tls.keyFile)
    await writeFile(
      enterpriseConfigPath,
      JSON.stringify({
        schema: 1,
        authBase: `${stub.origin}/auth`,
        gatewayBase: `${stub.origin}/v1`,
        clientKey: CLIENT_KEY_FIXTURE,
      }),
      'utf8',
    )

    const childEnv = buildIsolatedChildEnv({
      homeDir,
      agentsDir,
      skillsDir,
      enterpriseConfigPath,
      absentDeployPath,
      caFile: tls.caFile,
    })

    const consoleErrors: string[] = []
    const pageErrors: string[] = []
    const externalRequests: string[] = []

    let webServer: WebServerHandle | undefined
    let browser: Browser | undefined
    let context: BrowserContext | undefined
    let activePage: Page | undefined

    const persistOverlayPath = join(world, 'persist-session.overlay.yml')
    const baseOverlay = await readFile(PIN_BROWSE_PATCH_PATH, 'utf8')
    await writeFile(
      persistOverlayPath,
      `${baseOverlay.trimEnd()}\n- id: identity-enterprise\n  config:\n    persistSession: true\n`,
      'utf8',
    )

    try {
      const webPort = await probeFreePort()
      webServer = await startEnterpriseWebServer({ port: webPort, env: childEnv, patchPath: persistOverlayPath })
      browser = await chromium.launch({ headless: true })
      context = await browser.newContext({ locale: ZH_BROWSER_LOCALE })

      const page = await context.newPage()
      activePage = page
      await attachPageObservers(page, stub.origin, consoleErrors, pageErrors, externalRequests)

      // 1. account-T18: 未登录前拦截所有业务操作，#root 为 inert，无 DeepSeek / API Key 向导
      await page.goto(webServer.url, { waitUntil: 'domcontentloaded' })
      const loginDialog = page.getByRole('dialog', { name: '账号登录' })
      await loginDialog.waitFor({ state: 'visible', timeout: 20_000 })
      await expect
        .poll(() => page.locator('#root').evaluate(el => (el as HTMLElement).inert))
        .toBe(true)

      // LGN-01: aviation controlled card with no top warning bar, light and dark themes.
      await page.emulateMedia({ colorScheme: 'light' })
      await expectAviationLoginCard(page, '账号登录')
      await expectNoLoginBanner(page)
      await page.emulateMedia({ colorScheme: 'dark' })
      await expect.poll(() => page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(true)
      await expectAviationLoginCard(page, '账号登录')
      await expectNoLoginBanner(page)
      await page.emulateMedia({ colorScheme: 'light' })
      expect(await loginDialog.getByPlaceholder('请输入账号名').isVisible()).toBe(true)
      expect(await loginDialog.getByRole('button', { name: '显示密码' }).isVisible()).toBe(true)

      expect(await page.getByRole('button', { name: /DeepSeek|API Key|API 密钥/i }).count()).toBe(0)
      expect(stub.getChatRequests()).toHaveLength(0)

      // LGN-02: the company selector sits between the password and the submit button and starts empty.
      const companyBox = loginDialog.getByRole('combobox', { name: '单位' })
      await companyBox.waitFor({ state: 'visible', timeout: 10_000 })
      expect(await companyBox.inputValue()).toBe('')
      expect(await companyBox.getAttribute('placeholder')).toBe('请选择单位')
      expect(await companyBox.isEnabled()).toBe(true)
      const companyBoxStyle = await companyBox.evaluate((el) => {
        const computed = getComputedStyle(el)
        return { height: computed.height, radius: computed.borderTopLeftRadius }
      })
      expect(companyBoxStyle).toEqual({ height: '36px', radius: '6px' })
      const passwordBox = await loginDialog.getByLabel('密码', { exact: true }).boundingBox()
      const companyBounds = await companyBox.boundingBox()
      const submitBounds = await loginDialog.getByRole('button', { name: '登录', exact: true }).boundingBox()
      expect(passwordBox).not.toBeNull()
      expect(companyBounds).not.toBeNull()
      expect(submitBounds).not.toBeNull()
      expect(companyBounds?.y ?? 0).toBeGreaterThan(passwordBox?.y ?? 0)
      expect(submitBounds?.y ?? 0).toBeGreaterThan(companyBounds?.y ?? 0)
      await companyBox.click()
      await expect.poll(() => page.getByRole('option').allInnerTexts()).toEqual(LOGIN_COMPANIES.map(item => item.name))
      expect(await page.getByRole('listbox').innerText()).not.toMatch(FORBIDDEN_REFERENCE_TEXT)
      await companyBox.fill('不存在的单位')
      await page.getByText('未找到匹配单位', { exact: true }).waitFor({ state: 'visible', timeout: 5_000 })
      await companyBox.press('Escape')
      await loginDialog.getByLabel('账号名').click()
      expect(await companyBox.inputValue()).toBe('')

      // 2a. A regular user submitting without a company is told to choose one.
      await loginDialog.getByLabel('账号名').fill(DEMO_USERNAME)
      await loginDialog.getByLabel('密码', { exact: true }).fill(DEMO_INITIAL_PASS)
      await loginDialog.getByRole('button', { name: '登录', exact: true }).click()
      await expect
        .poll(async () => (await loginDialog.getByRole('alert').textContent()) ?? '', { timeout: 10_000 })
        .toBe('请选择单位')
      expect(stub.getLoginRequests()).toHaveLength(1)
      expect(stub.getLoginRequests()[0]?.body?.companyId).toBeUndefined()

      // 2b. The wrong company is rejected with the mismatch message.
      await loginDialog.getByLabel('密码', { exact: true }).fill(DEMO_INITIAL_PASS)
      await chooseLoginCompany(page, '航电', OTHER_COMPANY)
      await loginDialog.getByRole('button', { name: '登录', exact: true }).click()
      await expect
        .poll(async () => (await loginDialog.getByRole('alert').textContent()) ?? '', { timeout: 10_000 })
        .toBe('所选单位与账号所属单位不匹配')
      expect(stub.getLoginRequests()).toHaveLength(2)
      expect(stub.getLoginRequests()[1]?.body?.companyId).toBe(OTHER_COMPANY_ID)

      // 2. account-T47: the matching company signs in; mustChangePassword=true forces a password change
      // and no refreshToken or plaintext password is persisted before it completes.
      await loginDialog.getByLabel('密码', { exact: true }).fill(DEMO_INITIAL_PASS)
      await chooseLoginCompany(page, '测试', DEMO_COMPANY)
      await loginDialog.getByRole('button', { name: '登录', exact: true }).click()

      const changePasswordDialog = page.getByRole('dialog', { name: '修改密码' })
      await changePasswordDialog.waitFor({ state: 'visible', timeout: 15_000 })
      await expectAviationLoginCard(page, '修改密码')
      await expectNoLoginBanner(page)
      // The forced password change never shows the company selector.
      expect(await changePasswordDialog.getByRole('combobox').count()).toBe(0)
      await expect
        .poll(() => page.locator('#root').evaluate(el => (el as HTMLElement).inert))
        .toBe(true)
      expect(stub.getLoginRequests()).toHaveLength(3)
      expect(stub.getLoginRequests()[2]?.body?.companyId).toBe(DEMO_COMPANY_ID)
      const preChangeCreds = await readCredentialsFileIfPresent(credentialsPath)
      expect(preChangeCreds ?? '').not.toContain('identity-enterprise/default')

      await changePasswordDialog.getByLabel('旧密码').fill(DEMO_INITIAL_PASS)
      await changePasswordDialog.getByLabel('新密码', { exact: true }).fill(DEMO_NEW_PASS)
      await changePasswordDialog.getByLabel('确认新密码').fill(DEMO_NEW_PASS)
      await changePasswordDialog.getByRole('button', { name: '修改密码', exact: true }).click()

      await changePasswordDialog.waitFor({ state: 'hidden', timeout: 15_000 })
      await expect
        .poll(() => page.locator('#root').evaluate(el => (el as HTMLElement).inert))
        .toBe(false)

      expect(stub.getChangePasswordRequests()).toHaveLength(1)
      expect(stub.getChangePasswordRequests()[0]?.authorization).toBe('Bearer at-limited-1')

      await expect
        .poll(async () => (await readCredentialsFileIfPresent(credentialsPath)) ?? '')
        .toContain('rt-1')
      const credsAfterLogin = await readFile(credentialsPath, 'utf8')
      expect(credsAfterLogin).not.toContain(DEMO_INITIAL_PASS)
      expect(credsAfterLogin).not.toContain(DEMO_NEW_PASS)
      expect(credsAfterLogin).not.toContain('at-limited-1')
      expect(credsAfterLogin).not.toContain('at-1')
      if (process.platform !== 'win32') {
        const credsStat = await stat(credentialsPath)
        expect(credsStat.mode & 0o777).toBe(0o600)
      }

      // SEC-01: the main page keeps the banner after sign-in, in light and dark themes.
      expect(await page.locator('[data-variant="enterprise-login"]').count()).toBe(0)
      await expectClassifiedBanner(page, 'light')
      await page.emulateMedia({ colorScheme: 'dark' })
      await expect.poll(() => page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(true)
      await expectClassifiedBanner(page, 'dark')
      await page.emulateMedia({ colorScheme: 'light' })
      await expect.poll(() => page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(false)
      expect(await page.locator('body').innerText()).not.toMatch(FORBIDDEN_REFERENCE_TEXT)

      // LGO-06: the top-left product title stays whole at 280px/264px and under font/DPI/zoom scaling.
      await verifySidebarBrandAcrossWidthsAndScales(page)

      // 3. account-T1 + model-access-T1 + model-access-T6:
      // 首次登录模型留空 -> 未选模型拦截发送 -> 仅显示网关授权模型 -> 选模型后对话成功
      await connectFreshWorkspaceZh(page, world, 'workspace')
      await expectClassifiedBanner(page)

      const unselectedTrigger = page.locator('.dsh-claude-model-btn').first()
      await unselectedTrigger.waitFor({ state: 'visible', timeout: 15_000 })
      expect((await unselectedTrigger.innerText()).trim()).toMatch(/^(?:请选择模型|选择模型)$/u)
      const initialSelectionRaw = await readCredentialsFileIfPresent(selectionsPath)
      if (initialSelectionRaw !== undefined) {
        const parsedInitial: unknown = JSON.parse(initialSelectionRaw)
        const initialByUser = isRecord(parsedInitial) && isRecord(parsedInitial.byUser)
          ? parsedInitial.byUser
          : undefined
        expect(initialByUser?.[DEMO_USER_ID]).toBeUndefined()
      }

      await expect.poll(() => stub.getModelRequests().length).toBeGreaterThanOrEqual(1)
      const firstModelReq = stub.getModelRequests().find(item => item.authorization === 'Bearer at-1')
      expect(firstModelReq?.clientKey).toBe(CLIENT_KEY_FIXTURE)

      expect(consoleErrors).toEqual([])
      const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
      await writeComposerDraft(page, composer, '未选模型不应发送请求')
      await page.locator('[data-composer-input][contenteditable="true"]').press('Enter')
      await page.getByText(/session\/model-unavailable/).waitFor({ state: 'visible', timeout: 10_000 })
      expect(stub.getChatRequests()).toHaveLength(0)
      consoleErrors.length = 0

      await unselectedTrigger.click()
      const alphaOption = page.getByRole('menuitemradio', { name: /Intranet Alpha/i })
      const betaOption = page.getByRole('menuitemradio', { name: /Intranet Beta/i })
      await alphaOption.waitFor({ state: 'visible', timeout: 10_000 })
      await betaOption.waitFor({ state: 'visible', timeout: 10_000 })

      const modelMenuItems = await page.getByRole('menuitemradio').allInnerTexts()
      expect(modelMenuItems).toHaveLength(2)
      expect(modelMenuItems.join(' | ')).not.toMatch(/deepseek-r1|deepseek-v3|deepseek-v4|deepseek-official/i)
      expect(await page.getByRole('menuitem', { name: /添加模型提供商|API 密钥|Gateway/i }).count()).toBe(0)

      await alphaOption.click()
      const selectedTrigger = page.locator('.dsh-claude-model-btn').first()
      await expect
        .poll(async () => (await selectedTrigger.textContent()) ?? '', { timeout: 10_000 })
        .toContain('Intranet Alpha')

      await expect
        .poll(async () => (await readCredentialsFileIfPresent(selectionsPath)) ?? '')
        .toContain('intranet-alpha')
      const persistedSelectionRaw = await readFile(selectionsPath, 'utf8')
      const persistedSelection: unknown = JSON.parse(persistedSelectionRaw)
      expect(isRecord(persistedSelection)).toBe(true)
      const byUser = isRecord(persistedSelection) ? persistedSelection.byUser : undefined
      const aliceSelection = isRecord(byUser) ? byUser[DEMO_USER_ID] : undefined
      expect(isRecord(aliceSelection) ? aliceSelection.model : undefined).toBe('intranet-alpha')

      await writeComposerDraft(page, composer, '第一次通过企业网关对话')
      await page.locator('[data-composer-input][contenteditable="true"]').press('Enter')
      await page
        .getByRole('paragraph')
        .filter({ hasText: 'E2E_GATEWAY_REPLY_ONE' })
        .first()
        .waitFor({ state: 'visible', timeout: 20_000 })

      const firstTurnRequests = stub.getChatRequests()
      expect(firstTurnRequests.length).toBeGreaterThanOrEqual(1)
      for (const req of firstTurnRequests) {
        expect(req.authorization).toBe('Bearer at-1')
        expect(req.clientKey).toBe(CLIENT_KEY_FIXTURE)
        expect(req.body?.model).toBe('intranet-alpha')
      }

      // 验证页面全文及宿主日志均未泄露客户端凭据或明文密码
      const bodyText = await page.locator('body').innerText()
      expect(bodyText).not.toContain(CLIENT_KEY_FIXTURE)
      expect(bodyText).not.toContain(stub.origin)
      expect(webServer.logs()).not.toContain(DEMO_INITIAL_PASS)
      expect(webServer.logs()).not.toContain(DEMO_NEW_PASS)

      // 4. account-T8: 保留同一 DSH_HOME 重启 Web Host -> 自动续期、不弹登录挡板且恢复上次所选模型
      const workspaceUrl = page.url()
      await page.close()
      activePage = undefined
      await webServer.stop()
      const chatCountBeforeRestart = stub.getChatRequests().length

      stub.setPhase('restarted')
      webServer = await startEnterpriseWebServer({ port: webPort, env: childEnv, patchPath: persistOverlayPath })

      const pageAfterRestart = await context.newPage()
      activePage = pageAfterRestart
      await attachPageObservers(pageAfterRestart, stub.origin, consoleErrors, pageErrors, externalRequests)
      const nextEntry = new URL(webServer.url)
      const targetUrl = new URL(workspaceUrl)
      if (nextEntry.searchParams.has('token')) {
        targetUrl.searchParams.set('token', nextEntry.searchParams.get('token') ?? '')
      }
      if (nextEntry.hash) {
        targetUrl.hash = nextEntry.hash
      }
      await pageAfterRestart.goto(targetUrl.toString(), { waitUntil: 'domcontentloaded' })

      await pageAfterRestart.locator('[data-composer-input][contenteditable="true"]').waitFor({
        state: 'visible',
        timeout: 20_000,
      })
      await expect
        .poll(() => pageAfterRestart.locator('#root').evaluate(el => (el as HTMLElement).inert))
        .toBe(false)
      expect(await pageAfterRestart.getByRole('dialog', { name: '账号登录' }).count()).toBe(0)
      await expectClassifiedBanner(pageAfterRestart)

      await expect
        .poll(() => stub.getRefreshRequests().some(item => item.body?.refreshToken === 'rt-1'))
        .toBe(true)
      await expect
        .poll(async () => {
          const text = await readCredentialsFileIfPresent(credentialsPath)
          return Boolean(
            text
            && text.includes('identity-enterprise/default')
            && !text.includes('rt-1')
            && /rt-[2-9]\d*/u.test(text),
          )
        })
        .toBe(true)
      if (process.platform !== 'win32') {
        const rotatedStat = await stat(credentialsPath)
        expect(rotatedStat.mode & 0o777).toBe(0o600)
      }

      const restoredTrigger = pageAfterRestart.locator('.dsh-claude-model-btn').first()
      await expect
        .poll(async () => (await restoredTrigger.textContent()) ?? '', { timeout: 15_000 })
        .toContain('Intranet Alpha')

      const composerAfterRestart = pageAfterRestart.locator('[data-composer-input][contenteditable="true"]').first()
      await writeComposerDraft(pageAfterRestart, composerAfterRestart, '重启自动续期后继续对话')
      await pageAfterRestart.locator('[data-composer-input][contenteditable="true"]').press('Enter')
      await pageAfterRestart
        .getByRole('paragraph')
        .filter({ hasText: 'E2E_GATEWAY_REPLY_TWO' })
        .first()
        .waitFor({ state: 'visible', timeout: 20_000 })

      const restartedTurnRequests = stub.getChatRequests().slice(chatCountBeforeRestart)
      expect(restartedTurnRequests.length).toBeGreaterThanOrEqual(1)
      const expectedRestartAuth = `Bearer ${stub.getLatestAccessToken()}`
      for (const req of restartedTurnRequests) {
        expect(req.authorization).toBe(expectedRestartAuth)
        expect(req.authorization).not.toBe('Bearer at-1')
        expect(req.clientKey).toBe(CLIENT_KEY_FIXTURE)
        expect(req.body?.model).toBe('intranet-alpha')
      }
      expect(consoleErrors).toEqual([])

      // 5. account-T13: 网关返回账号停用 -> 自动清理本机刷新令牌并退回企业登录挡板显示停用提示
      const chatCountBeforeDisable = stub.getChatRequests().length
      stub.setPhase('disabled')
      await writeComposerDraft(pageAfterRestart, composerAfterRestart, '触发账号停用退回登录页')
      await pageAfterRestart.locator('[data-composer-input][contenteditable="true"]').press('Enter')

      const reAuthDialog = pageAfterRestart.getByRole('dialog', { name: '账号登录' })
      await reAuthDialog.waitFor({ state: 'visible', timeout: 15_000 })
      expect(stub.getChatRequests().slice(chatCountBeforeDisable).length).toBeGreaterThanOrEqual(1)
      await expect
        .poll(() => pageAfterRestart.locator('#root').evaluate(el => (el as HTMLElement).inert))
        .toBe(true)
      await expect
        .poll(async () => (await reAuthDialog.getByRole('alert').textContent()) ?? '', { timeout: 10_000 })
        .toContain('账号已停用，请联系管理员')

      await expect
        .poll(async () => {
          const text = (await readCredentialsFileIfPresent(credentialsPath)) ?? ''
          return !text.includes('identity-enterprise/default') && !/rt-\d+/u.test(text)
        })
        .toBe(true)

      // 6. LGN-02 admin exemption: typing `admin` clears and disables the company selector,
      // and the administrator signs in without choosing a company.
      const loginCountBeforeAdmin = stub.getLoginRequests().length
      const adminCompanyBox = reAuthDialog.getByRole('combobox', { name: '单位' })
      await reAuthDialog.getByLabel('账号名').fill(DEMO_USERNAME)
      await chooseLoginCompany(pageAfterRestart, '测试', DEMO_COMPANY)
      await reAuthDialog.getByLabel('账号名').fill(ADMIN_USERNAME)
      await expect.poll(() => adminCompanyBox.isDisabled()).toBe(true)
      expect(await adminCompanyBox.inputValue()).toBe('')
      expect(await adminCompanyBox.getAttribute('placeholder')).toBe('管理员无需选择单位')
      await reAuthDialog.getByLabel('密码', { exact: true }).fill(ADMIN_PASS)
      await reAuthDialog.getByRole('button', { name: '登录', exact: true }).click()
      await reAuthDialog.waitFor({ state: 'hidden', timeout: 15_000 })
      await expect
        .poll(() => pageAfterRestart.locator('#root').evaluate(el => (el as HTMLElement).inert))
        .toBe(false)
      const adminLogin = stub.getLoginRequests().slice(loginCountBeforeAdmin)
      expect(adminLogin).toHaveLength(1)
      expect(adminLogin[0]?.body?.username).toBe(ADMIN_USERNAME)
      expect(adminLogin[0]?.body).not.toHaveProperty('companyId')
      await expectClassifiedBanner(pageAfterRestart)
      expectBrandFits(await measureSidebarBrand(pageAfterRestart), 'admin session default sidebar')

      expect(webServer.logs()).not.toContain(DEMO_INITIAL_PASS)
      expect(webServer.logs()).not.toContain(DEMO_NEW_PASS)
      expect(webServer.logs()).not.toContain(ADMIN_PASS)
      expect(externalRequests).toEqual([])
      expect(pageErrors).toEqual([])
    } catch (error) {
      if (activePage) {
        await saveFailureShot(activePage, 'enterprise-login-e2e').catch(() => {})
      }
      if (webServer) {
        console.error(`[enterprise-login.e2e] server logs:\n${webServer.logs()}`)
      }
      throw error
    } finally {
      await context?.close().catch(() => {})
      await browser?.close().catch(() => {})
      await webServer?.stop().catch(() => {})
      await stub.close().catch(() => {})
      await rm(world, { recursive: true, force: true }).catch(() => {})
    }
  }, 150_000)

  test('defaults persistSession to false (keeps refresh token in memory only) while keeping red banner in both themes', async () => {
    requireDist()

    const world = await mkdtemp(join(tmpdir(), 'dsh-enterprise-login-mem-'))
    const homeDir = join(world, 'dsh-home')
    const agentsDir = join(world, 'agents')
    const skillsDir = join(world, 'skills')
    const tlsDir = join(world, 'tls')
    const enterpriseConfigPath = join(world, 'enterprise.json')
    const absentDeployPath = join(world, 'absent-deploy.yml')
    const credentialsPath = join(homeDir, '.credentials.yaml')

    await Promise.all([
      mkdir(homeDir, { recursive: true }),
      mkdir(agentsDir, { recursive: true }),
      mkdir(skillsDir, { recursive: true }),
    ])

    const tls = await materializeTlsFixture(tlsDir)
    const stub = await startEnterpriseAuthAndGatewayStub(tls.certFile, tls.keyFile)
    await writeFile(
      enterpriseConfigPath,
      JSON.stringify({
        schema: 1,
        authBase: `${stub.origin}/auth`,
        gatewayBase: `${stub.origin}/v1`,
        clientKey: CLIENT_KEY_FIXTURE,
      }),
      'utf8',
    )

    const childEnv = buildIsolatedChildEnv({
      homeDir,
      agentsDir,
      skillsDir,
      enterpriseConfigPath,
      absentDeployPath,
      caFile: tls.caFile,
    })

    let webServer: WebServerHandle | undefined
    let browser: Browser | undefined
    let context: BrowserContext | undefined
    try {
      const webPort = await probeFreePort()
      webServer = await startEnterpriseWebServer({ port: webPort, env: childEnv })
      browser = await chromium.launch()
      context = await browser.newContext({ locale: ZH_BROWSER_LOCALE, colorScheme: 'light' })
      const page = await context.newPage()
      await page.goto(webServer.url, { waitUntil: 'domcontentloaded' })

      const loginDialog = page.getByRole('dialog', { name: '账号登录' })
      await loginDialog.waitFor({ state: 'visible', timeout: 20_000 })
      await loginDialog.getByLabel('账号名').fill(ADMIN_USERNAME)
      await loginDialog.getByLabel('密码', { exact: true }).fill(ADMIN_PASS)
      await loginDialog.getByRole('button', { name: '登录', exact: true }).click()
      await loginDialog.waitFor({ state: 'hidden', timeout: 15_000 })

      await expectClassifiedBanner(page, 'light')
      await page.emulateMedia({ colorScheme: 'dark' })
      await expect.poll(() => page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme'))).toBe(true)
      await expectClassifiedBanner(page, 'dark')

      const stored = (await readCredentialsFileIfPresent(credentialsPath)) ?? ''
      expect(stored).not.toContain('identity-enterprise/default')
      expect(stored).not.toContain('rt-admin-1')
    } finally {
      await context?.close().catch(() => {})
      await browser?.close().catch(() => {})
      await webServer?.stop().catch(() => {})
      await stub.close().catch(() => {})
      await rm(world, { recursive: true, force: true }).catch(() => {})
    }
  }, 120_000)
})

