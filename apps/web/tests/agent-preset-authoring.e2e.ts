/** Settings hides the retired sections and configuration-file action while archived sessions remain reachable. */
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { openSettings, ZH_BROWSER_LOCALE, saveFailureShot } from './support.ts'

describe('web e2e: hidden settings entries', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  beforeAll(async () => {
    scaffold = await launchWebScaffold()
    browser = await chromium.launch()
    page = await browser.newPage({ viewport: { width: 1680, height: 1000 }, locale: ZH_BROWSER_LOCALE })
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await openSettings(page, 'zh')
  }, 120_000)
  afterAll(async () => { await browser?.close(); await scaffold?.close() })

  it('keeps the retired sections and configuration-file action out of Settings', async () => {
    onTestFailed(() => saveFailureShot(page, 'hidden-settings-entries'))
    const dialog = page.getByRole('dialog', { name: '设置' })
    await dialog.getByRole('button', { name: '通用设置', exact: true }).waitFor({ timeout: 10_000 })
    const navigation = dialog.getByRole('navigation')
    for (const hidden of ['内置插件', 'Agent 预设', '内网诊断']) {
      expect(await navigation.getByRole('button', { name: hidden, exact: true }).count()).toBe(0)
    }
    expect(await dialog.getByRole('button', { name: '打开配置文件' }).count()).toBe(0)
    expect(await navigation.getByRole('button', { name: '已归档会话', exact: true }).count()).toBe(1)
    expect(await dialog.locator('[data-agent-preset-id]').count()).toBe(0)
    expect(await dialog.getByRole('searchbox', { name: '搜索插件' }).count()).toBe(0)
    expect(await dialog.getByRole('button', { name: '读取本机信息', exact: true }).count()).toBe(0)
  })

  it('runs without page errors or model calls', () => { expect(tripwire.pageErrors).toEqual([]) })
})
