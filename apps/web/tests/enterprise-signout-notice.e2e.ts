// Keyless Web replay of an enterprise sign-out ending in the existing session format.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { describe, expect, it } from 'vitest'
import {
  assertFixtureInventory, compareOrRefreshGolden, launchWebScaffold, seedSession, webSnapshotMode,
} from './scaffold.ts'
import { newEnglishPage, WEB_FIXTURE_TIME } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('../../../snapshots/web/enterprise-signout-notice', import.meta.url))
const FIXTURE = fileURLToPath(new URL('../../../snapshots/sdk/account-provider-signout/session.v4.jsonl', import.meta.url))
const MODE = webSnapshotMode()
const LEGACY_END = '{"type":"turn/end","data":{"turn":1,"reason":{"kind":"aborted","reason":{"kind":"hook","reason":"deepseek-account/signed-out"}}}}'
const ENTERPRISE_END = '{"type":"turn/end","data":{"turn":1,"reason":{"kind":"aborted","reason":{"kind":"hook","reason":"enterprise-identity/signed-out"}}}}'

describe.skipIf(MODE === 'record')('web e2e: enterprise sign-out notice', () => {
  it('renders the neutral notice and preserves its error code when opening the saved session', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['ui.expected.json'])
    const recorded = (await readFile(FIXTURE, 'utf8')).trimEnd()
    expect(recorded.endsWith(LEGACY_END)).toBe(true)
    const replay = recorded.slice(0, -LEGACY_END.length) + ENTERPRISE_END + '\n'
    const scaffold = await launchWebScaffold({})
    try {
      await seedSession(scaffold, replay, 'enterprise-signout-notice-e2e', undefined, { createdAt: WEB_FIXTURE_TIME })
      const browser = await chromium.launch()
      try {
        const page = await newEnglishPage(browser)
        await page.clock.setFixedTime(WEB_FIXTURE_TIME)
        await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
        const group = page.getByRole('treeitem').first()
        await group.click({ timeout: 15_000 })
        await page.getByRole('treeitem').nth(1).click({ timeout: 10_000 })
        const notice = page.getByRole('status').filter({ hasText: 'Task stopped' })
        await notice.waitFor({ timeout: 15_000 })
        const visible = {
          title: await notice.getByText('Task stopped', { exact: true }).textContent(),
          message: await notice.getByText('Signed out', { exact: true }).textContent(),
          code: await notice.locator('code').textContent(),
        }
        await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'ui.expected.json'), JSON.stringify(visible, null, 2), MODE)
      } finally {
        await browser.close()
      }
    } finally {
      await scaffold.close()
    }
  }, 120_000)
})
