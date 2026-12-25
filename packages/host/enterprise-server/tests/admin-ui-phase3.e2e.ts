/**
 * Offline real-browser E2E for the phase-three administration UI: organization tree with pure
 * company names, five-field users, `.xlsx` template / preview / import / export, and company-scoped
 * model grants configured from both the model view and the company view, enforced by `/v1/models`.
 */
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execa } from 'execa'
import { assert, describe, expect, it } from 'vitest'
import type * as PlaywrightModule from '../../../../apps/web/node_modules/playwright/index.js'
import { buildUserXlsx, parseUserXlsx } from '../src/xlsx/user-xlsx.ts'

type Page = PlaywrightModule.Page

const cli = fileURLToPath(new URL('../../../../apps/cli/src/bin.ts', import.meta.url))
const tsconfig = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))
const host = '127.0.0.1'
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const LEVEL_LABEL = /[一二三四五]级单位|下属[二三]级/u
const MODEL_ID = 'deepseek-r1-latest'

const ROOT = '航宇集团'
const SUB_A = '航宇子公司A'
const INSTITUTE_A1 = '航宇研究所A1'
const FACTORY_A2 = '航宇制造厂A2'

/** Playwright ships with the web app workspace; resolve it from there without a new dependency. */
async function loadPlaywright(): Promise<typeof PlaywrightModule> {
  const require = createRequire(new URL('../../../../apps/web/package.json', import.meta.url))
  return await import(pathToFileURL(require.resolve('playwright')).href) as typeof PlaywrightModule
}

async function freePort(): Promise<number> {
  const reservation = createServer()
  await new Promise<void>((resolve, reject) => {
    reservation.once('error', reject)
    reservation.listen(0, host, resolve)
  })
  const address = reservation.address()
  assert(address !== null && typeof address !== 'string')
  await new Promise<void>((resolve) => { reservation.close(() => { resolve() }) })
  return address.port
}

function launch(root: string, port: number, bootstrapPassword: string) {
  return execa(process.execPath, ['--import', import.meta.resolve('tsx/esm'), cli, '--profile', 'enterprise-server'], {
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
    },
    stdin: 'ignore',
    reject: false,
    forceKillAfterDelay: 2_000,
  })
}

async function waitHealthy(origin: string, child: ReturnType<typeof launch>): Promise<void> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (child.nodeChildProcess.exitCode !== null) throw new Error('enterprise server exited: ' + (await child).stderr)
    const response = await fetch(origin + '/healthz', { signal: AbortSignal.timeout(750) }).catch(() => undefined)
    if (response?.ok === true) return
    await response?.body?.cancel()
    await delay(100)
  }
  throw new Error('enterprise server did not become healthy')
}

async function json<T>(response: Response): Promise<T> {
  const text = await response.text()
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}: ${text}`)
  return JSON.parse(text) as T
}

/** Minimal HTTP client for server-side assertions alongside the browser. */
function client(origin: string) {
  type CallInit = { method?: string; token?: string; body?: unknown; headers?: Record<string, string> }
  const call = async <T>(path: string, init: CallInit = {}) => {
    const headers: Record<string, string> = { ...init.headers }
    if (init.token !== undefined) headers['authorization'] = 'Bearer ' + init.token
    if (init.body !== undefined) headers['content-type'] = 'application/json; charset=utf-8'
    return json<T>(await fetch(origin + path, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }))
  }
  return {
    call,
    /** Resolve a company id by its pure name from the admin organization tree. */
    async companyIdByName(token: string, name: string): Promise<string> {
      const tree = await call<{ companies: Array<{ id: string; name: string }> }>('/admin/api/org/tree', { token })
      const company = tree.companies.find(row => row.name === name)
      if (company === undefined) throw new Error(`company not found: ${name}`)
      return company.id
    },
    /** Sign a regular user in to the gateway, completing the mandatory first password change. */
    async userToken(username: string, password: string, companyId?: string): Promise<string> {
      const first = await call<{ accessToken: string; mustChangePassword: boolean }>('/auth/login', {
        method: 'POST', body: { username, password, ...(companyId === undefined ? {} : { companyId }) },
      })
      if (!first.mustChangePassword) return first.accessToken
      const changed = await call<{ accessToken: string }>('/auth/change-password', {
        method: 'POST', token: first.accessToken, body: { oldPassword: password, newPassword: password + '-Changed9' },
      })
      return changed.accessToken
    },
    async visibleModels(token: string, clientKey: string): Promise<string[]> {
      const body = await call<{ data: { id: string }[] }>('/v1/models', { token, headers: { 'x-dsh-client-key': clientKey } })
      return body.data.map(model => model.id)
    },
  }
}

/** A button by its visible text; Ant Design icon buttons prefix the accessible name with the icon label. */
function button(scope: Page | PlaywrightModule.Locator, text: string): PlaywrightModule.Locator {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return scope.getByRole('button', { name: new RegExp(`(?:^|\\s)${escaped}$`, 'u') })
}

async function expectNoLevelLabels(page: Page): Promise<void> {
  expect(await page.locator('body').innerText()).not.toMatch(LEVEL_LABEL)
}

async function selectCompany(page: Page, name: string): Promise<void> {
  await page.locator('.org-panel-tree').getByText(name, { exact: true }).click()
  await expect.poll(() => page.locator('.company-summary h2').innerText()).toBe(name)
}

async function createCompany(page: Page, trigger: string, name: string): Promise<void> {
  await button(page, trigger).click()
  const modal = page.locator('.ant-modal').filter({ hasText: '新建单位' })
  await modal.getByLabel('单位名称').fill(name)
  await expectNoLevelLabels(page)
  await modal.getByRole('button', { name: '创建', exact: true }).click()
  await expect.poll(() => page.locator('.company-summary h2').innerText()).toBe(name)
}

describe('enterprise admin UI phase 3 (offline browser)', () => {
  it('manages the organization tree, five-field users, Excel import/export, and company model grants offline', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-admin-ui-phase3-'))
    const port = await freePort()
    const origin = `http://${host}:${String(port)}`
    const bootstrapPassword = randomBytes(18).toString('base64url')
    const adminPassword = 'Admin-' + randomBytes(9).toString('base64url')
    const server = launch(root, port, bootstrapPassword)
    const { chromium } = await loadPlaywright()
    const browser = await chromium.launch()
    const external: string[] = []
    const http = client(origin)
    try {
      await waitHealthy(origin, server)
      const context = await browser.newContext({ acceptDownloads: true, locale: 'zh-CN', viewport: { width: 1440, height: 960 } })
      // Simulate an intranet Chromium 92 kernel by removing APIs introduced in Chromium 93+.
      await context.addInitScript(() => {
        const drop = (target: object | undefined, key: string): void => {
          if (target !== undefined) Reflect.deleteProperty(target, key)
        }
        drop(URL, 'parse')
        drop(URL, 'canParse')
        drop(Object, 'hasOwn')
        drop(Object, 'groupBy')
        drop(Map, 'groupBy')
        drop(Promise, 'withResolvers')
        drop(AbortSignal, 'timeout')
        drop(AbortSignal, 'any')
        drop(globalThis, 'structuredClone')
        drop(Array.prototype, 'toSorted')
        drop(Array.prototype, 'toReversed')
        drop(Array.prototype, 'toSpliced')
        drop(Array.prototype, 'findLast')
        drop(Array.prototype, 'findLastIndex')
      })
      // Air-gap guard: every request must stay on the loopback origin.
      await context.route('**/*', async (route) => {
        const url = new URL(route.request().url())
        if (url.protocol === 'data:' || url.protocol === 'blob:' || url.hostname === host || url.hostname === 'localhost') {
          await route.continue()
          return
        }
        external.push(url.href)
        await route.abort()
      })
      const page = await context.newPage()
      page.on('request', (request) => {
        const url = new URL(request.url())
        if (!['data:', 'blob:'].includes(url.protocol) && url.hostname !== host) external.push(url.href)
      })

      // --- Login with the account-name label, then the forced first password change.
      await page.goto(origin + '/admin/login')
      await expect.poll(() => page.getByLabel('账号名').isVisible()).toBe(true)
      expect(await page.getByLabel('账号名').getAttribute('placeholder')).toBe('请输入管理员账号名')
      expect(await page.locator('.login-card').innerText()).not.toContain('工号')
      await page.getByLabel('账号名').fill('admin')
      await page.getByLabel('密码', { exact: true }).fill(bootstrapPassword)
      await page.getByRole('button', { name: '登录', exact: true }).click()
      await page.getByLabel('当前密码').fill(bootstrapPassword)
      await page.getByLabel('新密码', { exact: true }).fill(adminPassword)
      await page.getByLabel('确认新密码').fill(adminPassword)
      await page.getByRole('button', { name: '保存并进入后台' }).click()
      await page.getByRole('link', { name: '组织与用户' }).click()
      await expect.poll(() => page.getByRole('heading', { name: '组织与用户' }).isVisible()).toBe(true)

      // --- Three-level organization: names only, hierarchy by indentation.
      await createCompany(page, '新建单位', ROOT)
      await createCompany(page, '新建下属单位', SUB_A)
      await createCompany(page, '新建下属单位', INSTITUTE_A1)
      await selectCompany(page, SUB_A)
      await createCompany(page, '新建下属单位', FACTORY_A2)
      for (const name of [ROOT, SUB_A, INSTITUTE_A1, FACTORY_A2]) {
        await expect.poll(() => page.locator('.org-panel-tree').innerText()).toContain(name)
      }
      // Hierarchy is expressed by indentation only: the factory sits deeper than its parent.
      const indent = (name: string) => page.locator('.org-panel-tree .ant-tree-treenode').filter({ hasText: name })
        .locator('.ant-tree-indent-unit').count()
      expect(await indent(FACTORY_A2)).toBeGreaterThan(await indent(SUB_A))
      expect(await indent(SUB_A)).toBeGreaterThan(await indent(ROOT))
      await expectNoLevelLabels(page)

      // --- Five-field user with a leading-zero employee number and an inline new department.
      await selectCompany(page, INSTITUTE_A1)
      await button(page, '新建用户').click()
      const drawer = page.locator('.ant-drawer-content').filter({ hasText: '新建用户' })
      await drawer.getByLabel('账号名').fill('li.ming')
      await drawer.getByLabel('用户名').fill('李明')
      await drawer.getByLabel('工号').fill('009527')
      expect(await drawer.locator('.ant-select-tree-select, .ant-tree-select').first().innerText()).toContain(INSTITUTE_A1)
      await drawer.getByLabel('部门').fill('研发部')
      await expect.poll(() => drawer.innerText()).toContain(`将在“${INSTITUTE_A1}”下新建部门“研发部”`)
      const liMingPassword = 'LiMing-' + randomBytes(6).toString('hex')
      await drawer.getByLabel('初始密码').fill(liMingPassword)
      await expectNoLevelLabels(page)
      await drawer.getByRole('button', { name: '创建用户' }).click()
      await page.getByRole('button', { name: '知道了' }).click()
      const liMingRow = page.locator('.ant-table-row').filter({ hasText: 'li.ming' })
      await expect.poll(() => liMingRow.innerText()).toContain('009527')
      const liMingText = await liMingRow.innerText()
      for (const value of ['李明', INSTITUTE_A1, '研发部']) expect(liMingText).toContain(value)

      // --- Excel template download, preview with row diagnostics, and import.
      await page.getByRole('button', { name: '批量导入' }).click()
      const importModal = page.locator('.ant-modal').filter({ hasText: '批量导入用户' })
      const [templateDownload] = await Promise.all([
        page.waitForEvent('download'),
        importModal.getByRole('button', { name: '下载 Excel 模板' }).click(),
      ])
      expect(templateDownload.suggestedFilename()).toBe('用户批量导入模板.xlsx')
      const template = parseUserXlsx(await readFile(await templateDownload.path()))
      expect(template.headers).toEqual(['账号名', '用户名', '工号', '公司', '部门', '初始密码'])
      expect(template.headers.join('')).not.toMatch(LEVEL_LABEL)

      const wangPassword = 'WangWu-' + randomBytes(6).toString('hex')
      const upload = buildUserXlsx({
        headers: template.headers,
        rows: [
          ['wang.wu', '王五', '00102', FACTORY_A2, '质量部', wangPassword],
          ['zhao.liu', '赵六', '009527', INSTITUTE_A1, '研发部', 'ZhaoLiu-' + randomBytes(6).toString('hex')],
          ['sun.qi', '孙七', '00103', '不存在的单位', '综合部', 'SunQi-' + randomBytes(6).toString('hex')],
        ],
        textColumns: [2],
      })
      await importModal.locator('input[type=file]').setInputFiles({ name: '新员工.xlsx', mimeType: XLSX_MIME, buffer: upload })
      await expect.poll(() => importModal.innerText()).toContain('将自动归档新部门')
      const previewText = await importModal.innerText()
      for (const text of ['共 3 行', '可导入 1 行', '异常 2 行', '第 2 行', '第 3 行', '第 4 行', '工号已存在', '所属单位不存在', '00102']) {
        expect(previewText).toContain(text)
      }
      await expectNoLevelLabels(page)
      await importModal.getByRole('button', { name: '确认导入 1 名用户' }).click()
      await expect.poll(() => importModal.innerText()).toContain('成功创建 1 名用户，2 行未导入')
      const resultText = await importModal.innerText()
      for (const text of ['第 3 行', '第 4 行', 'zhao.liu', 'sun.qi']) expect(resultText).toContain(text)
      await importModal.getByRole('button', { name: '完成' }).click()

      // --- Export the roster as .xlsx; employee numbers keep their leading zeros.
      await page.locator('.org-all').click()
      await expect.poll(() => page.locator('.company-summary h2').innerText()).toBe('全部单位')
      await expect.poll(() => page.locator('.ant-table-row').filter({ hasText: 'wang.wu' }).count()).toBe(1)
      const [exportDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: '导出 Excel' }).click(),
      ])
      expect(exportDownload.suggestedFilename()).toBe('用户名单.xlsx')
      const roster = parseUserXlsx(await readFile(await exportDownload.path()))
      expect(roster.headers.slice(0, 5)).toEqual(['账号名', '用户名', '工号', '公司', '部门'])
      const wang = roster.rows.find(row => row.cells[0] === 'wang.wu')
      expect(wang?.cells.slice(0, 5)).toEqual(['wang.wu', '王五', '00102', FACTORY_A2, '质量部'])
      expect(roster.rows.find(row => row.cells[0] === 'li.ming')?.cells[2]).toBe('009527')

      // --- Create the model through the Admin UI drawer (verifying upstream URL validation on Chromium 92).
      const admin = await http.call<{ accessToken: string }>('/admin/api/login', { method: 'POST', body: { username: 'admin', password: adminPassword } })
      await page.getByRole('link', { name: '模型目录' }).click()
      await button(page, '新建模型').click()
      const createModelDrawer = page.locator('.ant-drawer-content').filter({ hasText: '新建模型' })
      await createModelDrawer.getByLabel('模型 ID').fill(MODEL_ID)
      await createModelDrawer.getByLabel('上游网关地址').fill('invalid-gateway-url')
      await createModelDrawer.getByRole('button', { name: '创建模型' }).click()
      await expect.poll(() => createModelDrawer.innerText()).toContain('请输入以 http:// 或 https:// 开头的地址')
      expect(await createModelDrawer.innerText()).not.toContain('字段验证错误')
      await createModelDrawer.getByLabel('上游网关地址').fill('http://127.0.0.1:9/v1')
      await createModelDrawer.getByLabel('上游模型名').fill('deepseek-r1')
      await createModelDrawer.getByLabel('上游 API Key').fill('sk-e2e-offline')
      await createModelDrawer.getByText('深度推理', { exact: true }).click()
      await createModelDrawer.getByRole('button', { name: '创建模型' }).click()
      await expect.poll(() => page.locator('.ant-table-row').filter({ hasText: MODEL_ID }).count()).toBe(1)

      const clientKey = (await http.call<{ key: string }>('/admin/api/client-keys', { method: 'POST', token: admin.accessToken, body: { name: 'e2e' } })).key
      const liMingToken = await http.userToken('li.ming', liMingPassword, await http.companyIdByName(admin.accessToken, INSTITUTE_A1))
      const wangToken = await http.userToken('wang.wu', wangPassword, await http.companyIdByName(admin.accessToken, FACTORY_A2))
      expect(await http.visibleModels(wangToken, clientKey)).toContain(MODEL_ID)

      // --- Model view: restrict the model to the institute only, using the branch helper first.
      await page.getByRole('button', { name: MODEL_ID, exact: true }).click()
      const modelDrawer = page.locator('.ant-drawer-content').filter({ hasText: '编辑模型' })
      await modelDrawer.getByText('指定单位可用', { exact: true }).click()
      await modelDrawer.getByRole('button', { name: `${SUB_A} 含下属单位` }).click()
      await expect.poll(() => modelDrawer.locator('.company-picker-summary').innerText()).toContain('已选 3 个单位')
      for (const name of [SUB_A, FACTORY_A2]) {
        await modelDrawer.locator('.company-picker .ant-tree-treenode').filter({ hasText: name }).locator('.ant-tree-checkbox').click()
      }
      await expect.poll(() => modelDrawer.locator('.company-picker-summary').innerText()).toContain('已选 1 个单位')
      await expectNoLevelLabels(page)
      await modelDrawer.getByRole('button', { name: '保存修改' }).click()
      const modelRow = page.locator('.ant-table-row').filter({ hasText: MODEL_ID })
      await expect.poll(() => modelRow.innerText()).toContain('指定单位（1 个）')
      await modelRow.getByText('指定单位（1 个）').hover()
      await expect.poll(() => page.locator('.ant-tooltip:not(.ant-tooltip-hidden) .ant-tooltip-inner').last().innerText()).toBe(INSTITUTE_A1)
      await page.getByText('指定单位可用', { exact: true }).first().click()
      await expect.poll(() => page.locator('.ant-table-row').count()).toBe(1)
      await expectNoLevelLabels(page)

      const stored = await http.call<{ visibility: string; grantedCompanies: { name: string }[] }>(
        '/admin/api/models/' + encodeURIComponent(MODEL_ID), { token: admin.accessToken },
      )
      expect(stored.visibility).toBe('companies')
      expect(stored.grantedCompanies.map(company => company.name)).toEqual([INSTITUTE_A1])
      expect(await http.visibleModels(liMingToken, clientKey)).toContain(MODEL_ID)
      expect(await http.visibleModels(wangToken, clientKey)).not.toContain(MODEL_ID)

      // --- Company view: open the model to the factory from the left tree, then close it again.
      const adjust = async (on: boolean): Promise<void> => {
        await expect.poll(() => page.locator('.ant-drawer-open').count()).toBe(0)
        await button(page, '调整可用模型').click()
        const companyDrawer = page.locator('.ant-drawer-open').filter({ hasText: `调整可用模型：${FACTORY_A2}` })
        const toggle = companyDrawer.locator(`button[role=switch][aria-label="${MODEL_ID} 对本单位可用"]`)
        await expect.poll(() => toggle.getAttribute('aria-checked')).toBe(String(!on))
        await toggle.click()
        await expect.poll(() => toggle.getAttribute('aria-checked')).toBe(String(on))
        await expectNoLevelLabels(page)
        await companyDrawer.locator('.ant-drawer-footer button').filter({ hasText: /^保存$/u }).click()
        await expect.poll(() => page.locator('.company-model-count').innerText()).toBe(`可用模型 ${on ? '1' : '0'} 个`)
        await expect.poll(() => page.locator('.ant-drawer-open').count()).toBe(0)
      }
      await page.getByRole('link', { name: '组织与用户' }).click()
      await selectCompany(page, FACTORY_A2)
      await expect.poll(() => page.locator('.company-model-count').innerText()).toBe('可用模型 0 个')
      await adjust(true)
      expect(await http.visibleModels(wangToken, clientKey)).toContain(MODEL_ID)
      expect(await http.visibleModels(liMingToken, clientKey)).toContain(MODEL_ID)
      await adjust(false)
      expect(await http.visibleModels(wangToken, clientKey)).not.toContain(MODEL_ID)
      expect(await http.visibleModels(liMingToken, clientKey)).toContain(MODEL_ID)
      await expectNoLevelLabels(page)

      expect(external).toEqual([])
      await context.close()
    } catch (error) {
      const page = browser.contexts()[0]?.pages()[0]
      await page?.screenshot({ path: join(tmpdir(), 'dsh-admin-ui-phase3-failure.png'), fullPage: true }).catch(() => undefined)
      throw error
    } finally {
      await browser.close()
      server.kill('SIGTERM')
      await server
      await rm(root, { recursive: true, force: true }).catch(() => undefined)
    }
  }, 300_000)
})
