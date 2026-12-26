/** Real-browser Playwright E2E for the unstubbed enterprise-style model picker popover. */
import { createServer, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { chromium, type Browser, type ConsoleMessage, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspaceZh, REPO_ROOT, ZH_BROWSER_LOCALE } from './support.ts'

interface StubModelEntry {
  id: string
  name: string
  capabilities: { image: boolean }
  description: string
}

interface ModelsStubHandle {
  origin: string
  getFetchCount: () => number
  appendModel: (model: StubModelEntry) => void
  setReturnError: (fail: boolean) => void
  close: () => Promise<void>
}

const INITIAL_MODELS: readonly StubModelEntry[] = [
  {
    id: 'deepseek-r1-intranet',
    name: 'DeepSeek-R1 内网版',
    capabilities: { image: false },
    description: '深度推理纯文本模型',
  },
  {
    id: 'qwen-vl-max',
    name: 'Qwen-VL-Max',
    capabilities: { image: true },
    description: '支持图文多模态理解',
  },
  {
    id: 'claude-sonnet-4',
    name: 'Claude Sonnet 4',
    capabilities: { image: true },
    description: '高精度图文协同模型',
  },
  {
    id: 'avionics-custom-7b',
    name: '机载私有微调-7B',
    capabilities: { image: false },
    description: '航电领域私有微调模型',
  },
]

const APPENDED_MODEL: StubModelEntry = {
  id: 'glm-4.5-air',
  name: 'GLM-4.5-Air',
  capabilities: { image: false },
  description: '刷新后新增的智谱模型',
}

function sendJson(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
  })
  res.end(body)
}

async function startModelsLoopbackStub(initial: readonly StubModelEntry[]): Promise<ModelsStubHandle> {
  const models: StubModelEntry[] = [...initial]
  let modelsFetchCount = 0
  let returnError = false

  const server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/'
    if (req.method === 'GET' && pathname === '/v1/models') {
      modelsFetchCount += 1
      if (returnError) {
        sendJson(res, 500, { error: { code: 'internal_error', message: 'simulated gateway error' } })
        return
      }
      sendJson(res, 200, { object: 'list', data: models })
      return
    }
    sendJson(res, 404, { error: { code: 'not_found' } })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('models loopback stub did not bind an IPv4 port')
  }

  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    getFetchCount: () => modelsFetchCount,
    appendModel: (model) => {
      if (!models.some(entry => entry.id === model.id)) models.push(model)
    },
    setReturnError: (fail) => {
      returnError = fail
    },
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => { resolve() })
      })
    },
  }
}

describe('web e2e: unstubbed enterprise-style model picker', () => {
  let stub: ModelsStubHandle
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  const consoleErrors: string[] = []

  beforeAll(async () => {
    stub = await startModelsLoopbackStub(INITIAL_MODELS)
    scaffold = await launchWebScaffold({
      developerTools: false,
      extraOverlayPath: join(REPO_ROOT, 'apps', 'web', 'tests', 'pin-browse-picker.overlay.yml'),
      enterpriseConfig: {
        authBase: `${stub.origin}/auth`,
        gatewayBase: `${stub.origin}/v1`,
        clientKey: 'k-test-client-key',
        models: [],
      },
    })
    browser = await chromium.launch()
    page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: ZH_BROWSER_LOCALE })
    tripwire = watchConsole(page)
    page.on('console', (message: ConsoleMessage) => {
      if (message.type() === 'error') consoleErrors.push(message.text())
    })
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForFunction(() => document.body.hasAttribute('data-dsh-claude-style'), { timeout: 25_000 })
  })

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      try {
        await scaffold?.close()
      } finally {
        await stub?.close()
      }
    }
  })

  it('loads real vendor bundle, sanitizes home greeting, and renders icons, modalities, descriptions, and actions', async () => {
    const heroGroup = page.locator('[data-dsh-claude-part~="hero-title-group"]').first()
    if (await heroGroup.count() > 0) {
      await expect.poll(async () => (await heroGroup.innerText()).trim(), { timeout: 10_000 }).not.toBe('')
      const greeting = await heroGroup.innerText()
      expect(greeting).not.toContain("What's up next")
      expect(greeting).not.toContain('Coffee and Claude')
    }
    const homeBody = await page.locator('body').innerText()
    expect(homeBody).not.toContain("What's up next")
    expect(homeBody).not.toContain('Coffee and Claude')

    await connectFreshWorkspaceZh(page, scaffold.workspaceCwd, 'workspace', false)

    const trigger = page.locator('.dsh-claude-model-btn').first()
    await trigger.waitFor({ state: 'visible', timeout: 15_000 })
    await trigger.click()

    const popover = page.locator('.dsh-claude-model-popover[data-open="true"]').first()
    await popover.waitFor({ state: 'visible', timeout: 10_000 })

    // Third-party model mini-icons (DeepSeek / Qwen / Claude) remain intact.
    await expect.poll(() => popover.locator('.dsh-claude-model-combine svg').count(), { timeout: 10_000 })
      .toBeGreaterThanOrEqual(3)

    // Modality capsule tags: both text-only and text+image render in Chinese.
    const textTags = popover.locator('.dsh-claude-model-tag.dsh-claude-model-modality-tag[data-modality="text"]')
    const imageTags = popover.locator('.dsh-claude-model-tag.dsh-claude-model-modality-tag[data-modality="text-image"]')
    expect(await textTags.count()).toBeGreaterThanOrEqual(2)
    expect(await imageTags.count()).toBeGreaterThanOrEqual(2)
    expect(await textTags.allInnerTexts()).toContain('文本')
    expect(await imageTags.allInnerTexts()).toContain('文本、图片')

    // Backend model.description takes precedence for both branded and unbranded models.
    const descriptions = (await popover.locator('.dsh-claude-model-desc').allInnerTexts()).map(text => text.trim())
    expect(descriptions).toContain('深度推理纯文本模型')
    expect(descriptions).toContain('支持图文多模态理解')
    expect(descriptions).toContain('高精度图文协同模型')
    expect(descriptions).toContain('航电领域私有微调模型')

    // Header refresh button and footer custom models button match the contract.
    const refreshBtn = popover.locator('button.dsh-claude-model-refresh-btn[data-action="refresh-models"]').first()
    await refreshBtn.waitFor({ state: 'visible', timeout: 10_000 })
    expect(await refreshBtn.getAttribute('aria-label')).toBe('刷新模型列表')

    const customBtn = popover.locator('button.dsh-claude-model-custom-btn[data-action="custom-models"]').first()
    await customBtn.waitFor({ state: 'visible', timeout: 10_000 })
    expect((await customBtn.innerText()).trim()).toBe('自定义模型')

    expect(tripwire.pageErrors).toEqual([])
    expect(consoleErrors).toEqual([])
  })

  it('hot-updates an open popover when clicking refresh and fetches /v1/models again', async () => {
    const popover = page.locator('.dsh-claude-model-popover[data-open="true"]').first()
    await popover.waitFor({ state: 'visible', timeout: 10_000 })
    const refreshBtn = popover.locator('button.dsh-claude-model-refresh-btn[data-action="refresh-models"]').first()

    const beforeCount = stub.getFetchCount()
    stub.appendModel(APPENDED_MODEL)
    await refreshBtn.click()

    await expect.poll(() => stub.getFetchCount(), { timeout: 10_000 }).toBeGreaterThan(beforeCount)
    await expect.poll(
      async () => (await refreshBtn.getAttribute('data-loading')) !== 'true' && !(await refreshBtn.isDisabled()),
      { timeout: 10_000 },
    ).toBe(true)

    expect(await popover.isVisible()).toBe(true)
    await expect.poll(() => popover.innerText(), { timeout: 10_000 }).toContain('GLM-4.5-Air')
    const descriptions = (await popover.locator('.dsh-claude-model-desc').allInnerTexts()).map(text => text.trim())
    expect(descriptions).toContain('刷新后新增的智谱模型')
    expect(await popover.locator('.dsh-claude-model-combine svg').count()).toBeGreaterThanOrEqual(4)

    const errorAlert = popover.locator('.dsh-claude-model-refresh-error[role="alert"]')
    expect((await errorAlert.count()) === 0 || !(await errorAlert.first().isVisible())).toBe(true)
    expect(tripwire.pageErrors).toEqual([])
    expect(consoleErrors).toEqual([])
  })

  it('shows refresh failure alert on gateway 500 and clears it automatically after recovery', async () => {
    const popover = page.locator('.dsh-claude-model-popover[data-open="true"]').first()
    await popover.waitFor({ state: 'visible', timeout: 10_000 })
    const refreshBtn = popover.locator('button.dsh-claude-model-refresh-btn[data-action="refresh-models"]').first()
    const errorAlert = popover.locator('.dsh-claude-model-refresh-error[role="alert"]')

    stub.setReturnError(true)
    try {
      await refreshBtn.click()
      await errorAlert.waitFor({ state: 'visible', timeout: 10_000 })
      expect((await errorAlert.innerText()).trim()).toContain('刷新模型列表失败，请稍后重试')
    } finally {
      stub.setReturnError(false)
    }

    await refreshBtn.click()
    await expect.poll(
      async () => (await errorAlert.count()) === 0 || !(await errorAlert.first().isVisible()),
      { timeout: 10_000 },
    ).toBe(true)
    expect(tripwire.pageErrors).toEqual([])
  })

  it('closes the popover and opens Settings -> Models custom model form on clicking custom models', async () => {
    const popover = page.locator('.dsh-claude-model-popover[data-open="true"]').first()
    await popover.waitFor({ state: 'visible', timeout: 10_000 })
    const customBtn = popover.locator('button.dsh-claude-model-custom-btn[data-action="custom-models"]').first()
    await customBtn.click()

    await expect.poll(() => page.locator('.dsh-claude-model-popover[data-open="true"]').count(), { timeout: 10_000 }).toBe(0)

    const dialog = page.getByRole('dialog', { name: '设置' })
    await dialog.waitFor({ state: 'visible', timeout: 10_000 })
    await dialog.getByRole('heading', { name: '自定义模型', exact: true }).waitFor({ state: 'visible', timeout: 10_000 })
    await dialog.getByRole('textbox', { name: 'Provider ID' }).waitFor({ state: 'visible', timeout: 10_000 })
    expect(tripwire.pageErrors).toEqual([])
  })

  it('positions model picker popover via Chromium 108 anchor fallback when CSS anchor positioning is unsupported', async () => {
    const viewport = { width: 1440, height: 900 }
    const fallbackPage = await browser.newPage({ viewport, locale: ZH_BROWSER_LOCALE })
    const fallbackTripwire = watchConsole(fallbackPage)
    const fallbackConsoleErrors: string[] = []
    fallbackPage.on('console', (message: ConsoleMessage) => {
      if (message.type() === 'error') fallbackConsoleErrors.push(message.text())
    })
    try {
      await fallbackPage.addInitScript(() => {
        const originalSupports = CSS.supports.bind(CSS)
        Object.defineProperty(CSS, 'supports', {
          configurable: true,
          value: (...args: unknown[]): boolean => {
            const first = args[0]
            if (typeof first === 'string' && first.includes('anchor-name')) return false
            if (args.length >= 2 && typeof first === 'string' && typeof args[1] === 'string') {
              return originalSupports(first, args[1])
            }
            return typeof first === 'string' ? originalSupports(first) : false
          },
        })
      })
      await fallbackPage.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await fallbackPage.waitForFunction(() => document.body.hasAttribute('data-dsh-claude-style'), { timeout: 25_000 })
      expect(await fallbackPage.evaluate(() => CSS.supports('anchor-name', '--a'))).toBe(false)

      await connectFreshWorkspaceZh(fallbackPage, scaffold.workspaceCwd, 'workspace', false)

      const trigger = fallbackPage.locator('.dsh-claude-model-btn').first()
      await trigger.waitFor({ state: 'visible', timeout: 15_000 })
      await trigger.click()

      const popover = fallbackPage.locator('.dsh-claude-model-popover[data-open="true"]').first()
      await popover.waitFor({ state: 'visible', timeout: 10_000 })

      const triggerBox = await trigger.boundingBox()
      const popoverBox = await popover.boundingBox()
      expect(triggerBox).not.toBeNull()
      expect(popoverBox).not.toBeNull()
      if (triggerBox === null || popoverBox === null) throw new Error('trigger or popover boundingBox was null')

      expect(popoverBox.width).toBeGreaterThan(0)
      expect(popoverBox.height).toBeGreaterThan(0)
      expect(popoverBox.x === 0 && popoverBox.y === 0).toBe(false)
      expect(popoverBox.x).toBeGreaterThanOrEqual(0)
      expect(popoverBox.y).toBeGreaterThanOrEqual(0)
      expect(popoverBox.x + popoverBox.width).toBeLessThanOrEqual(viewport.width)
      expect(popoverBox.y + popoverBox.height).toBeLessThanOrEqual(viewport.height)
      const verticalGap = Math.min(
        Math.abs((popoverBox.y + popoverBox.height) - triggerBox.y),
        Math.abs(popoverBox.y - (triggerBox.y + triggerBox.height)),
      )
      expect(verticalGap).toBeLessThanOrEqual(24)

      // Verify chromium108-polyfills.ts runtime anchor positioner is active and positions a c108 target beside its anchor.
      const fallbackMetrics = await fallbackPage.evaluate(async () => {
        const anchorName = '--c108-e2e-probe'
        const anchor = document.createElement('button')
        anchor.type = 'button'
        anchor.setAttribute('data-c108-anchor', anchorName)
        anchor.style.cssText = 'position:fixed;left:420px;top:620px;width:120px;height:32px;'
        const target = document.createElement('div')
        target.setAttribute('data-c108-anchor-target', anchorName)
        target.setAttribute('data-c108-placement', 'top-end')
        target.style.cssText = 'width:200px;height:140px;'
        document.body.append(anchor, target)
        try {
          await new Promise<void>((resolve) => {
            requestAnimationFrame(() => { requestAnimationFrame(() => { resolve() }) })
          })
          const a = anchor.getBoundingClientRect()
          const t = target.getBoundingClientRect()
          return {
            position: target.style.position,
            left: target.style.left,
            top: target.style.top,
            maxHeight: target.style.maxHeight,
            anchorTop: a.top,
            targetLeft: t.left,
            targetTop: t.top,
            targetRight: t.right,
            targetBottom: t.bottom,
            targetWidth: t.width,
            targetHeight: t.height,
          }
        } finally {
          target.remove()
          anchor.remove()
        }
      })
      expect(fallbackMetrics.position).toBe('fixed')
      expect(fallbackMetrics.left).not.toBe('')
      expect(fallbackMetrics.top).not.toBe('')
      expect(fallbackMetrics.maxHeight).not.toBe('')
      expect(fallbackMetrics.targetWidth).toBeGreaterThan(0)
      expect(fallbackMetrics.targetHeight).toBeGreaterThan(0)
      expect(fallbackMetrics.targetLeft === 0 && fallbackMetrics.targetTop === 0).toBe(false)
      expect(fallbackMetrics.targetLeft).toBeGreaterThanOrEqual(0)
      expect(fallbackMetrics.targetTop).toBeGreaterThanOrEqual(0)
      expect(fallbackMetrics.targetRight).toBeLessThanOrEqual(viewport.width)
      expect(fallbackMetrics.targetBottom).toBeLessThanOrEqual(viewport.height)
      expect(Math.abs(fallbackMetrics.anchorTop - fallbackMetrics.targetBottom)).toBeLessThanOrEqual(24)

      expect(fallbackTripwire.pageErrors).toEqual([])
      expect(fallbackConsoleErrors).toEqual([])
    } finally {
      await fallbackPage.close()
    }
  })
})
