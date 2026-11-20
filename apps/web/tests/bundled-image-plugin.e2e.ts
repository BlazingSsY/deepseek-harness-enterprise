/** The pinned third-party image bundle loads with the shipped Host and Client APIs. */
import { realpath } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it, onTestFailed, onTestFinished } from 'vitest'
import { launchWebScaffold, watchConsole } from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

it('loads the pinned image bundle and opens its management page without model credentials', async () => {
  const directory = await realpath(fileURLToPath(new URL('../../cli/node_modules/dsh-image-gen', import.meta.url)))
  const scaffold = await launchWebScaffold({ profile: { packages: [{ dir: directory, enabled: true }] } })
  onTestFinished(() => scaffold.close())
  expect(scaffold.ctx.tools.get('generate_image')).toBeDefined()
  expect(scaffold.ctx.tools.get('edit_image')).toBeDefined()
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  const logs = watchConsole(page)
  onTestFailed(() => saveFailureShot(page, 'web-e2e-bundled-image-plugin'))
  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  await page.getByRole('button', { name: 'Plugins', exact: true }).click({ timeout: 30_000 })
  const card = page.locator('[data-plugin-package="dsh-image-gen"]')
  await expect.poll(() => card.getAttribute('data-plugin-status')).toBe('running')
  await card.getByRole('button', { name: /^View / }).click()
  const detail = page.locator('[data-plugin-detail="dsh-image-gen"]')
  await detail.waitFor()
  expect(await detail.innerText()).toContain('0.9.1')
  expect(await detail.getByRole('switch', { name: 'Enable dsh-image-gen', exact: true }).isChecked()).toBe(true)
  expect(logs.pageErrors).toEqual([])
})
