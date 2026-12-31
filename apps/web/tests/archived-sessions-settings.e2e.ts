/** Real-browser Playwright E2E for Settings -> Archived Sessions: load, retry, restore, and permanent deletion. */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import { launchWebScaffold, seedSession, watchConsole, type WebScaffold } from './scaffold.ts'
import { saveFailureShot, ZH_BROWSER_LOCALE } from './support.ts'

const SEED_FIXTURE = fileURLToPath(new URL('../../../snapshots/web/seeded-history/session.v3.jsonl', import.meta.url))
const SEED_A_ID = 'archived-settings-e2e-a'
const SEED_B_ID = 'archived-settings-e2e-b'
const SEED_C_ID = 'archived-settings-e2e-c'

describe('web e2e: settings archived sessions load, restore, and delete', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let rpcLog: string[] = []

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    const seedContent = await readFile(SEED_FIXTURE, 'utf8')
    const ws = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
    await seedSession(scaffold, seedContent, SEED_A_ID)
    await seedSession(scaffold, seedContent, SEED_B_ID)
    await seedSession(scaffold, seedContent, SEED_C_ID)
    await scaffold.ctx.sessionController.rename({ sessionId: brandString<SessionId>(SEED_A_ID), title: '待恢复归档会话A' })
    await scaffold.ctx.sessionController.rename({ sessionId: brandString<SessionId>(SEED_B_ID), title: '待单删归档会话B' })
    await scaffold.ctx.sessionController.rename({ sessionId: brandString<SessionId>(SEED_C_ID), title: '待批删归档会话C' })
    await ws.attachSession(brandString<SessionId>(SEED_A_ID))
    await ws.attachSession(brandString<SessionId>(SEED_B_ID))
    await ws.attachSession(brandString<SessionId>(SEED_C_ID))
    await scaffold.ctx.workspaceRegistry.archiveSession(brandString<SessionId>(SEED_A_ID))
    await scaffold.ctx.workspaceRegistry.archiveSession(brandString<SessionId>(SEED_B_ID))
    await scaffold.ctx.workspaceRegistry.archiveSession(brandString<SessionId>(SEED_C_ID))

    browser = await chromium.launch()
    const context = await browser.newContext({ locale: ZH_BROWSER_LOCALE, viewport: { width: 1440, height: 900 } })
    page = await context.newPage()
    tripwire = watchConsole(page)
    rpcLog = []
    page.on('response', async (response) => {
      const url = response.url()
      if (url.includes('/api/remote/') || url.includes('listArchivedSessions') || url.includes('unarchiveSession') || url.includes('deleteArchivedSessions')) {
        let body = ''
        try { body = await response.text() } catch {}
        rpcLog.push(`${response.status()} ${url} => ${body.slice(0, 400)}`)
      }
    })
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('loads archived sessions in settings, restores one, and deletes the remaining ones', async () => {
    onTestFailed(async () => {
      console.error('RPC_LOG:', rpcLog)
      console.error('PAGE_ERRORS:', tripwire.pageErrors)
      console.error('CONSOLE_WARNINGS:', tripwire.warnings)
      try {
        const dialogText = await page.getByRole('dialog', { name: '设置', exact: true }).textContent()
        console.error('SETTINGS_TEXT:', dialogText)
      } catch {}
      await saveFailureShot(page, 'archived-sessions-settings-e2e')
    })

    // Open Settings reliably via the registered Control+Alt+, shortcut (works under both native & enterprise-style)
    await page.locator('button[aria-haspopup="dialog"][aria-label="设置"]').waitFor({ state: 'attached', timeout: 15_000 })
    await page.keyboard.press('Control+Alt+,')
    const settings = page.getByRole('dialog', { name: '设置', exact: true })
    await settings.waitFor({ state: 'visible', timeout: 10_000 })
    await settings.getByRole('button', { name: '已归档会话', exact: true }).click()

    await settings.getByText('待恢复归档会话A', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
    await settings.getByText('待单删归档会话B', { exact: true }).waitFor({ state: 'visible', timeout: 5_000 })
    await settings.getByText('待批删归档会话C', { exact: true }).waitFor({ state: 'visible', timeout: 5_000 })

    if (process.env.CAPTURE_ARCHIVED_SCREENS === '1') {
      const dir = process.env.CAPTURE_ARCHIVED_DIR ?? '.'
      await page.screenshot({ path: `${dir}/archived-sessions-list.png` })
    }

    // Verify retry recovers after a transient load failure: switch away, intercept once, switch back, click 重试
    await settings.getByRole('button', { name: '通用设置', exact: true }).click()
    let failOnce = true
    await page.route('**/workspace/listArchivedSessions', async (route) => {
      if (failOnce) {
        failOnce = false
        await route.fulfill({ status: 503, contentType: 'text/plain', body: 'temporary outage' })
        return
      }
      await route.continue()
    })
    await settings.getByRole('button', { name: '已归档会话', exact: true }).click()
    const retryButton = settings.getByRole('button', { name: '重试', exact: true })
    await retryButton.waitFor({ state: 'visible', timeout: 10_000 })
    await retryButton.click()
    await settings.getByText('待恢复归档会话A', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 })
    await page.unroute('**/workspace/listArchivedSessions')

    // Restore session A
    const rowA = settings.locator('li').filter({ hasText: '待恢复归档会话A' })
    await rowA.getByRole('button', { name: '恢复', exact: true }).click()
    await settings.getByText('会话已恢复', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 })
    await expect.poll(() => settings.getByText('待恢复归档会话A', { exact: true }).count(), { timeout: 10_000 }).toBe(0)
    expect(scaffold.ctx.workspaceRegistry.archivedSessionIds).not.toContain(brandString<SessionId>(SEED_A_ID))

    // Single delete session B
    const rowB = settings.locator('li').filter({ hasText: '待单删归档会话B' })
    await rowB.getByRole('button', { name: '彻底删除', exact: true }).click()
    const confirmDialog = page.getByRole('dialog', { name: '彻底删除已归档会话？', exact: true })
    await confirmDialog.waitFor({ state: 'visible', timeout: 5_000 })
    await expect.poll(
      () => confirmDialog.evaluate(node => Number(getComputedStyle(node).opacity)),
      { timeout: 5_000 },
    ).toBe(1)
    if (process.env.CAPTURE_ARCHIVED_SCREENS === '1') {
      const dir = process.env.CAPTURE_ARCHIVED_DIR ?? '.'
      await page.screenshot({ path: `${dir}/archived-sessions-delete-confirm.png` })
    }
    await confirmDialog.getByRole('button', { name: '彻底删除', exact: true }).click()
    await settings.getByText('已彻底删除', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 })
    await expect.poll(() => settings.getByText('待单删归档会话B', { exact: true }).count(), { timeout: 10_000 }).toBe(0)
    expect(scaffold.ctx.workspaceRegistry.archivedSessionIds).not.toContain(brandString<SessionId>(SEED_B_ID))
    expect((await scaffold.ctx.sessionPersistence.list()).map(s => s.header.id)).not.toContain(brandString<SessionId>(SEED_B_ID))

    // Batch delete remaining session C via Select All
    await settings.getByRole('checkbox', { name: '全选', exact: true }).click()
    await settings.getByRole('button', { name: '批量彻底删除', exact: true }).click()
    const batchDialog = page.getByRole('dialog', { name: '彻底删除已归档会话？', exact: true })
    await batchDialog.waitFor({ state: 'visible', timeout: 5_000 })
    await batchDialog.getByRole('button', { name: '彻底删除', exact: true }).click()
    await settings.getByText('暂无已归档会话', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 })
    expect([...scaffold.ctx.workspaceRegistry.archivedSessionIds]).toEqual([])
    expect((await scaffold.ctx.sessionPersistence.list()).map(s => s.header.id)).not.toContain(brandString<SessionId>(SEED_C_ID))
  }, 120_000)
})
