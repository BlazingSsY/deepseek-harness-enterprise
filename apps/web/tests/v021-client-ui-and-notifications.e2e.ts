/** Real-browser Playwright E2E for V0.2.1 client UI hover fixes, aligned topbar controls, and centered notification modal. */
import { mkdirSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { chromium, type Browser, type ConsoleMessage, type Locator, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { launchWebScaffold, seedSession, watchConsole, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspaceZh, REPO_ROOT, ZH_BROWSER_LOCALE } from './support.ts'

const VIEWPORT = { width: 1440, height: 900 } as const
const SCREEN_DIR = join(REPO_ROOT, '.agent-local', 'ui-bugfix-v021-screens')
const SEED_SESSION_ID = 'v021-client-ui-active-session'
const SEED_SESSION_TITLE = '已有对话验证会话'
const SEED_TIME = 1_785_000_000_000
const LONG_NOTICE_TITLE = '机载 Harness 企业版 V0.2.1 安全合规与交互体验升级公告'
const LONG_NOTICE_VERSION = 'V0.2.1'
const SHORT_NOTICE_TITLE = '内网服务健康巡检简报'
const SIXTH_NOTICE_TITLE = '第6条：季度机载安全基线核查预告'
const XSS_PROBE = '<img src=x onerror=alert(1)>'
const LONG_NOTICE_TAIL_MARKER = '【全文结束标识：V0.2.1-END】'

const LONG_NOTICE_CONTENT = [
  '各位研发与办公团队成员：机载 Harness 企业版 V0.2.1 已完成内网发布与客户端体验专项优化，本次更新重点面向多会话工作区协作、模型选择交互稳定性、顶栏空间秩序及公告全文阅读体验进行全面提升，请各单位及时查阅并按规范开展日常研发与文档处理工作。',
  '一、新开会话工作区与模式切换交互加固：针对新开会话页输入框上方「工作区文件夹」与「模式切换」两个高频按钮，本次更新彻底消除了鼠标悬停自动触发菜单展开与移出自动关闭造成的视觉闪烁与目录流误触问题，统一升级为稳定的纯点击触发交互，确保鼠标滑过时按钮几何尺寸与位置保持绝对静止。',
  '二、全客户端核心弹层统一为纯点击展开：会话底部「选择模型」「切换权限」以及左下角「用户设置」三处核心控件现已全部锁定为点击展开（Click-to-open）模式，鼠标悬停仅呈现清晰的高亮反馈，不再因误滑弹出列表遮挡编辑区，同时全面支持键盘回车、空格展开以及再次点击、点击外部空白处或按下 Esc 键快速收起。',
  '三、顶栏涉密合规横幅与操作按钮秩序优化：右上角「通知公告」铃铛按钮与「打开侧边栏」按钮已重构至顶栏同一水平行并严格按左通知、右侧边栏的顺序对齐排布，为居中涉密警示横幅预留充足对称安全边距，无论在浅色还是深色主题下均无遮挡、无重叠、无裁切。',
  '四、通知公告摘要占位与居中全文卡片阅读：公告下拉栏内每条通知均采用固定高度三行摘要卡片呈现，避免长篇公告撑满下拉窗口影响浏览效率；点击任意未读或已读通知卡片即可同步收起下拉栏并在屏幕正中央弹出独立的模态阅读卡片，支持纵向平滑滚动浏览全部内容并按纯文本安全转义展示。',
  '五、内网安全与纯文本转义核验说明：所有公告正文均经过纯文本安全渲染管道处理，禁止解析任意 HTML 标签或加载外部图片资源，例如以下探测字符将严格以纯文本原样展示而绝不执行脚本：' + XSS_PROBE + '。',
  '六、Windows 7 与现代终端双兼容保障：本次全部样式调整均遵循 Chromium 108 兼容基线与机载蓝企业视觉规范，不引入未受保护的现代颜色函数，确保国产化桌面环境、内网 Web 浏览器与 Windows 7 终端呈现一致的清晰度、对比度与可读性。',
  '七、长篇公告多段落滚动阅读与视觉一致性规范：当管理员发布多版本变更清单、安全通告或运维操作手册时，正文区域应自动启用内部纵向滚动条，保持标题栏与底部「关闭」按钮固定可见，避免整张弹窗超出视口高度或出现外层页面连带滚动。',
  '八、会话工作区与多模型协同最佳实践：建议在开启复杂架构分析、代码审查或文档撰写任务前先确认当前工作区目录与对话模式，并按任务场景在模型列表中切换纯文本推理模型或多模态图文模型；如需接入项目私有微调模型，可通过底部「自定义模型」入口快速前往配置页。',
  '九、离线内网环境运维自检建议：若在内网隔离环境中遇到模型列表延迟刷新或通知同步异常，可点击通知栏右上角刷新图标手动拉取最新公告，或在模型选择弹层顶部点击「刷新模型列表」核查内网网关连通状态，系统将在错误横幅中给出明确提示并在恢复后自动清除。',
  '十、使用反馈与后续支持：如在版本升级、模型网关接入、自定义模型配置或工作区权限切换过程中遇到任何问题，请记录具体操作步骤与界面现象并联系内网平台运维支持团队。感谢各位同事长期以来的宝贵建议与配合。' + LONG_NOTICE_TAIL_MARKER,
].join('\n\n')

const NOTIFICATIONS = [
  {
    id: 'ntf_v021_long_release',
    title: LONG_NOTICE_TITLE,
    versionTag: LONG_NOTICE_VERSION,
    content: LONG_NOTICE_CONTENT,
    publishedAt: 1_785_000_000_000,
    updatedAt: 1_785_000_000_000,
  },
  {
    id: 'ntf_v021_short_health',
    title: SHORT_NOTICE_TITLE,
    versionTag: '运维通知',
    content: '系统已完成例行健康巡检，全部服务运行正常。',
    publishedAt: 1_784_950_000_000,
    updatedAt: 1_784_950_000_000,
  },
  {
    id: 'ntf_v021_model_quota',
    title: '内网推理网关并发配额优化说明',
    versionTag: '平台更新',
    content: '本周起内网推理节点已完成动态队列扩容，长上下文会话响应延迟平均降低约 22%，高峰期无需手动切换线路。',
    publishedAt: 1_784_900_000_000,
    updatedAt: 1_784_900_000_000,
  },
  {
    id: 'ntf_v021_workspace_sync',
    title: '多工作区目录隔离与会话备份提醒',
    versionTag: '使用指引',
    content: '建议按研发项目分别绑定独立工作区目录，切换项目前确认未保存补丁已归档，避免跨目录上下文混淆。',
    publishedAt: 1_784_850_000_000,
    updatedAt: 1_784_850_000_000,
  },
  {
    id: 'ntf_v021_win7_compat',
    title: 'Windows 7 终端浏览器兼容基线通告',
    versionTag: '兼容通告',
    content: '企业版客户端界面持续遵循 Chromium 108 兼容标准，已覆盖全部核心控件、侧边栏与公告阅读卡片。',
    publishedAt: 1_784_800_000_000,
    updatedAt: 1_784_800_000_000,
  },
  {
    id: 'ntf_v021_sixth_baseline',
    title: SIXTH_NOTICE_TITLE,
    versionTag: '安全通知',
    content: '下月将开展季度机载安全基线例行核查，请各项目组提前确认客户端版本已升级至 V0.2.1 及以上。',
    publishedAt: 1_784_750_000_000,
    updatedAt: 1_784_750_000_000,
  },
] as const

const MODELS = [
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
    id: 'avionics-custom-7b',
    name: '机载私有微调-7B',
    capabilities: { image: false },
    description: '航电领域私有微调模型',
  },
] as const

interface EnterpriseStubHandle {
  origin: string
  getNotificationsFetchCount: () => number
  close: () => Promise<void>
}

function sendJson(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
  })
  res.end(body)
}

async function startEnterpriseLoopbackStub(): Promise<EnterpriseStubHandle> {
  let notificationsFetchCount = 0
  const server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/'
    if (req.method === 'GET' && pathname === '/auth/notifications') {
      notificationsFetchCount += 1
      sendJson(res, 200, { notifications: NOTIFICATIONS })
      return
    }
    if (req.method === 'POST' && pathname === '/auth/logout') {
      sendJson(res, 200, {})
      return
    }
    if (req.method === 'GET' && pathname === '/v1/models') {
      sendJson(res, 200, { object: 'list', data: MODELS })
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
    throw new Error('enterprise loopback stub did not bind an IPv4 port')
  }

  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    getNotificationsFetchCount: () => notificationsFetchCount,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => { resolve() })
      })
    },
  }
}

function seedConversationLog(): string {
  const at = (index: number, event: Record<string, unknown>): string =>
    JSON.stringify({ ...event, seq: index, time: SEED_TIME + index })
  return [
    JSON.stringify({
      type: 'session',
      version: SESSION_FORMAT_VERSION,
      id: '{{sessionId}}',
      createdAt: SEED_TIME,
      cwd: '{{cwd}}/workspace',
      isSeeded: false,
      delegationDepth: 0,
    }),
    at(0, { type: 'turn/start', data: { turn: 1, trigger: { kind: 'message', source: { kind: 'user', rpcId: 'seed' } } } }),
    at(1, { type: 'step/start', data: { turn: 1, step: 1 } }),
    at(2, {
      type: 'system/message',
      data: { turn: 1, step: 1, message: createSystemMessage('') },
      surfaceOp: 'append',
    }),
    at(3, {
      type: 'user/message',
      data: {
        id: '00000000-0000-4000-9000-000000000001',
        role: 'user',
        content: [{ type: 'text', text: '请核对当前工作区交互与顶栏状态。' }],
        source: { kind: 'user', rpcId: 'seed' },
      },
      surfaceOp: 'append',
    }),
    at(4, { type: 'session/title', data: { title: SEED_SESSION_TITLE, messageSeqs: [3], source: { kind: 'fallback' } } }),
    at(5, { type: 'step/end', data: { turn: 1, step: 1 } }),
    at(6, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
  ].join('\n')
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  message: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(message)
    await new Promise<void>((resolve) => { setTimeout(resolve, 50) })
  }
}

async function waitForAnimationsSettled(locator: Locator): Promise<void> {
  await locator.evaluate(async (el) => {
    const animations = typeof el.getAnimations === 'function' ? el.getAnimations({ subtree: true }) : []
    await Promise.race([
      Promise.all(animations.map(animation => animation.finished.catch(() => undefined))),
      new Promise<void>((resolve) => { setTimeout(resolve, 350) }),
    ])
    const deadline = Date.now() + 350
    while (Number.parseFloat(getComputedStyle(el).opacity) < 0.99 && Date.now() < deadline) {
      await new Promise<void>((resolve) => { setTimeout(resolve, 16) })
    }
  })
}

async function dismissComposerPresetNoticeIfVisible(page: Page): Promise<void> {
  const notice = page.getByRole('note').filter({ hasText: '开始对话前' }).first()
  if (await notice.count() === 0 || !(await notice.isVisible())) return
  const closeBtn = notice.getByRole('button', { name: '关闭' }).first()
  if (await closeBtn.count() === 0 || !(await closeBtn.isVisible())) return
  await closeBtn.click()
  await waitUntil(async () => (await notice.count()) === 0, 5_000, 'composer preset notice did not close')
}

async function setColorScheme(page: Page, scheme: 'light' | 'dark'): Promise<void> {
  await page.emulateMedia({ colorScheme: scheme })
  await expect.poll(
    () => page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme')),
    { timeout: 10_000 },
  ).toBe(scheme === 'dark')
}

async function requireBox(locator: Locator, label: string): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await locator.boundingBox()
  expect(box, `${label} boundingBox should not be null`).not.toBeNull()
  if (box === null) throw new Error(`${label} boundingBox was null`)
  return box
}

const BANNER_RED_LIGHT = 'rgb(236, 19, 19)'
const BANNER_RED_DARK = 'rgb(242, 90, 90)'

async function assertTopbarControlsAligned(page: Page, scheme: 'light' | 'dark'): Promise<void> {
  const bell = page.locator('[data-notification-bell]').first()
  const sidebarExpand = page.locator('[data-sidebar-right-expand]').first()
  const banner = page.locator('[data-classified-banner]').first()
  const bannerText = banner.locator('span').first()

  await bell.waitFor({ state: 'visible', timeout: 15_000 })
  await sidebarExpand.waitFor({ state: 'visible', timeout: 15_000 })
  await bannerText.waitFor({ state: 'visible', timeout: 15_000 })

  const bellBox = await requireBox(bell, 'notification bell')
  const sidebarBox = await requireBox(sidebarExpand, 'right sidebar expand button')
  const bannerBox = await requireBox(bannerText, 'classified banner text')

  const bellCenterY = bellBox.y + bellBox.height / 2
  const sidebarCenterY = sidebarBox.y + sidebarBox.height / 2
  expect(Math.abs(bellCenterY - sidebarCenterY)).toBeLessThanOrEqual(2)
  expect(bellBox.x + bellBox.width).toBeLessThanOrEqual(sidebarBox.x)
  expect(bannerBox.x + bannerBox.width).toBeLessThanOrEqual(bellBox.x)

  const bannerMetrics = await banner.evaluate((el) => {
    const computed = getComputedStyle(el)
    const span = el.querySelector('span')
    const spanComputed = span ? getComputedStyle(span) : computed
    return {
      color: computed.color,
      textOverflow: spanComputed.textOverflow,
      scrollWidth: span ? span.scrollWidth : el.scrollWidth,
      clientWidth: span ? span.clientWidth : el.clientWidth,
    }
  })
  expect(bannerMetrics.color).toBe(scheme === 'dark' ? BANNER_RED_DARK : BANNER_RED_LIGHT)
  expect(bannerMetrics.textOverflow).not.toBe('ellipsis')
  expect(bannerMetrics.scrollWidth).toBeLessThanOrEqual(bannerMetrics.clientWidth + 1)
}

async function findVisibleAccountTrigger(page: Page): Promise<Locator> {
  const synthetic = page.locator('.dsh-claude-account-btn').first()
  if (await synthetic.count() > 0 && await synthetic.isVisible()) return synthetic
  const hostRow = page.locator('[data-dsh-claude-account-host-row]').first()
  await hostRow.waitFor({ state: 'visible', timeout: 10_000 })
  return hostRow
}

async function findVisibleAccountPopover(page: Page): Promise<Locator> {
  const synthetic = page.locator('.dsh-claude-account-popover[data-open="true"]').first()
  if (await synthetic.count() > 0 && await synthetic.isVisible()) return synthetic
  const hostMenu = page.locator('[data-dsh-claude-account-menu]').first()
  if (await hostMenu.count() > 0 && await hostMenu.isVisible()) return hostMenu
  return page.locator('[role="menu"]').first()
}

async function isAccountPopoverOpen(page: Page): Promise<boolean> {
  const syntheticOpen = await page.locator('.dsh-claude-account-popover[data-open="true"]').count()
  if (syntheticOpen > 0) return true
  const hostMenu = page.locator('[data-dsh-claude-account-menu]').first()
  if (await hostMenu.count() > 0 && await hostMenu.isVisible()) return true
  return await page.locator('[data-dsh-claude-account-host-row][aria-expanded="true"]').count() > 0
}

describe('web e2e: v0.2.1 client UI hover fixes, topbar alignment, and notifications modal', () => {
  let stub: EnterpriseStubHandle
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  const consoleErrors: string[] = []

  beforeAll(async () => {
    mkdirSync(SCREEN_DIR, { recursive: true })
    stub = await startEnterpriseLoopbackStub()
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
    await seedSession(scaffold, seedConversationLog(), SEED_SESSION_ID)

    browser = await chromium.launch()
    page = await browser.newPage({ viewport: VIEWPORT, locale: ZH_BROWSER_LOCALE })
    await page.emulateMedia({ colorScheme: 'light' })
    tripwire = watchConsole(page)
    page.on('console', (message: ConsoleMessage) => {
      if (message.type() === 'error') consoleErrors.push(message.text())
    })
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForFunction(() => document.body.hasAttribute('data-dsh-claude-style'), { timeout: 25_000 })
    await page.waitForFunction(
      () => document.querySelectorAll('[data-onboarding-overlay="true"]').length === 0,
      { timeout: 15_000 },
    )
    await waitUntil(() => stub.getNotificationsFetchCount() > 0, 15_000, 'notifications were not fetched during startup')
    await connectFreshWorkspaceZh(page, scaffold.workspaceCwd, 'workspace', false)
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

  it('1. keeps new-chat workspace and preset buttons completely stable on hover and opens strictly on click', async () => {
    expect(await page.evaluate(() => document.body.hasAttribute('data-dsh-claude-style'))).toBe(true)
    const heroTriggers = page.locator('[data-dsh-claude-part~="hero-workspace-row"] button[aria-haspopup="menu"]')
    if (await heroTriggers.count() < 2) {
      const newSessionBtn = page.getByRole('button', { name: '新会话' }).first()
      if (await newSessionBtn.count() > 0 && await newSessionBtn.isVisible()) await newSessionBtn.click()
    }
    await expect.poll(() => heroTriggers.count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)

    const count = Math.min(await heroTriggers.count(), 2)
    for (let index = 0; index < count; index++) {
      const button = heroTriggers.nth(index)
      await button.waitFor({ state: 'visible', timeout: 10_000 })
      const baseline = await requireBox(button, `hero trigger ${String(index)}`)
      await button.hover()
      for (let sample = 0; sample < 4; sample++) {
        await page.waitForTimeout(100)
        const current = await requireBox(button, `hero trigger ${String(index)} sample ${String(sample)}`)
        expect(Math.abs(current.x - baseline.x)).toBeLessThanOrEqual(0.5)
        expect(Math.abs(current.y - baseline.y)).toBeLessThanOrEqual(0.5)
        expect(Math.abs(current.width - baseline.width)).toBeLessThanOrEqual(0.5)
        expect(Math.abs(current.height - baseline.height)).toBeLessThanOrEqual(0.5)
        expect(await button.getAttribute('aria-expanded')).not.toBe('true')
        expect(await page.locator('[role="menu"]').count()).toBe(0)
      }
    }

    await page.screenshot({ path: join(SCREEN_DIR, '01-new-chat-hero-hover-stable.png') })

    // Verify click opens each hero menu and Escape closes cleanly.
    for (let index = 0; index < count; index++) {
      const button = heroTriggers.nth(index)
      await button.click()
      await expect.poll(() => button.getAttribute('aria-expanded'), { timeout: 10_000 }).toBe('true')
      await page.keyboard.press('Escape')
      await expect.poll(() => button.getAttribute('aria-expanded'), { timeout: 10_000 }).not.toBe('true')
    }

    // Also verify topbar alignment on the new-chat page before switching to the active conversation.
    await assertTopbarControlsAligned(page, 'light')
    expect(tripwire.pageErrors).toEqual([])
    expect(consoleErrors).toEqual([])
  })

  it('2. requires explicit click to open model picker, permission selector, and account menu', async () => {
    // Seeded sessions list under collapsed Ungrouped with no title until opened.
    const ungrouped = page.getByRole('treeitem', { name: /^未分组/ }).first()
    await ungrouped.waitFor({ state: 'visible', timeout: 15_000 })
    if (await ungrouped.getAttribute('aria-expanded') !== 'true') await ungrouped.click()
    const seededRow = page.locator('[role="treeitem"]').last()
    await seededRow.waitFor({ state: 'visible', timeout: 15_000 })
    await seededRow.click()
    await page.getByText('请核对当前工作区交互与顶栏状态。').waitFor({ state: 'visible', timeout: 15_000 })
    await dismissComposerPresetNoticeIfVisible(page)

    const modelBtn = page.locator('.dsh-claude-model-btn').first()
    const permBtn = page.locator('.dsh-claude-perm-btn').first()
    await modelBtn.waitFor({ state: 'visible', timeout: 15_000 })
    await permBtn.waitFor({ state: 'visible', timeout: 15_000 })
    const accountBtn = await findVisibleAccountTrigger(page)

    // Hovering each control for >= 350ms must never auto-open its popover.
    await modelBtn.hover()
    await page.waitForTimeout(400)
    expect(await page.locator('.dsh-claude-model-popover[data-open="true"]').count()).toBe(0)

    await permBtn.hover()
    await page.waitForTimeout(400)
    expect(await page.locator('.dsh-claude-perm-popover[data-open="true"]').count()).toBe(0)

    await accountBtn.hover()
    await page.waitForTimeout(400)
    expect(await isAccountPopoverOpen(page)).toBe(false)

    // Model picker: click to open, screenshot, click again to close, click + Escape to close.
    await modelBtn.click()
    const modelPopover = page.locator('.dsh-claude-model-popover[data-open="true"]').first()
    await modelPopover.waitFor({ state: 'visible', timeout: 10_000 })
    await waitForAnimationsSettled(modelPopover)
    await page.screenshot({ path: join(SCREEN_DIR, '02-click-to-open-model-popover.png') })
    await modelBtn.click()
    await expect.poll(() => page.locator('.dsh-claude-model-popover[data-open="true"]').count(), { timeout: 10_000 }).toBe(0)
    await modelBtn.click()
    await modelPopover.waitFor({ state: 'visible', timeout: 10_000 })
    await page.keyboard.press('Escape')
    await expect.poll(() => page.locator('.dsh-claude-model-popover[data-open="true"]').count(), { timeout: 10_000 }).toBe(0)

    // Permission selector: click to open, screenshot, click again to close, click + Escape to close.
    await permBtn.click()
    const permPopover = page.locator('.dsh-claude-perm-popover[data-open="true"]').first()
    await permPopover.waitFor({ state: 'visible', timeout: 10_000 })
    await waitForAnimationsSettled(permPopover)
    await page.screenshot({ path: join(SCREEN_DIR, '03-click-to-open-perm-popover.png') })
    await permBtn.click()
    await expect.poll(() => page.locator('.dsh-claude-perm-popover[data-open="true"]').count(), { timeout: 10_000 }).toBe(0)
    await permBtn.click()
    await permPopover.waitFor({ state: 'visible', timeout: 10_000 })
    await page.keyboard.press('Escape')
    await expect.poll(() => page.locator('.dsh-claude-perm-popover[data-open="true"]').count(), { timeout: 10_000 }).toBe(0)

    // Account settings menu: click to open, screenshot, Escape to close.
    await accountBtn.click()
    await expect.poll(() => isAccountPopoverOpen(page), { timeout: 10_000 }).toBe(true)
    const accountPopover = await findVisibleAccountPopover(page)
    if (await accountPopover.count() > 0 && await accountPopover.isVisible()) {
      await waitForAnimationsSettled(accountPopover)
    }
    await page.screenshot({ path: join(SCREEN_DIR, '04-click-to-open-account-popover.png') })
    await page.keyboard.press('Escape')
    await expect.poll(() => isAccountPopoverOpen(page), { timeout: 10_000 }).toBe(false)

    expect(tripwire.pageErrors).toEqual([])
    expect(consoleErrors).toEqual([])
  })

  it('3. aligns notification bell left of right-sidebar expand button in the topbar across light and dark themes', async () => {
    await setColorScheme(page, 'light')
    await assertTopbarControlsAligned(page, 'light')
    await page.screenshot({ path: join(SCREEN_DIR, '05-topbar-aligned-light.png') })
    await page.screenshot({
      path: join(SCREEN_DIR, '05-topbar-aligned-light-closeup.png'),
      clip: { x: 920, y: 0, width: 520, height: 140 },
    })

    await setColorScheme(page, 'dark')
    await assertTopbarControlsAligned(page, 'dark')
    await page.screenshot({ path: join(SCREEN_DIR, '06-topbar-aligned-dark.png') })

    await setColorScheme(page, 'light')

    // Narrow drawer viewports (360px, 390px, 412px) and narrow desktop center column (~400px)
    // must keep the full confidentiality warning red and uncut (scrollWidth <= clientWidth).
    for (const width of [360, 390, 412]) {
      await page.setViewportSize({ width, height: 844 })
      const metrics = await page.locator('[data-classified-banner]').first().evaluate((el) => {
        const span = el.querySelector('span')
        const bell = document.querySelector('[data-notification-bell]')
        const spanRect = (span ?? el).getBoundingClientRect()
        const bellRect = bell?.getBoundingClientRect()
        return {
          color: getComputedStyle(el).color,
          text: (el.textContent ?? '').trim(),
          scrollWidth: (span ?? el).scrollWidth,
          clientWidth: (span ?? el).clientWidth,
          overlapsBell: bellRect !== undefined && spanRect.right > bellRect.left + 1,
        }
      })
      expect(metrics.color).toBe(BANNER_RED_LIGHT)
      expect(metrics.text).toBe('禁止处理、存储、传输涉密文件')
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1)
      expect(metrics.overlapsBell).toBe(false)
    }
    await page.setViewportSize({ width: 1440, height: 900 })

    // Clicking the right-sidebar expand button opens the right sidebar and hides the desktop expand trigger.
    const expandBtn = page.locator('[data-sidebar-right-expand]').first()
    await expandBtn.click()
    await expect.poll(() => page.locator('[data-sidebar-right-open]').count(), { timeout: 10_000 }).toBeGreaterThan(0)
    await expect.poll(() => page.locator('[data-sidebar-right-expand]').count(), { timeout: 10_000 }).toBe(0)

    // Narrowing desktop window with right sidebar open pushes centerCol down near 400px; warning stays red and uncut.
    await page.setViewportSize({ width: 960, height: 900 })
    const squeezedMetrics = await page.locator('[data-classified-banner]').first().evaluate((el) => {
      const span = el.querySelector('span')
      return {
        color: getComputedStyle(el).color,
        scrollWidth: (span ?? el).scrollWidth,
        clientWidth: (span ?? el).clientWidth,
      }
    })
    expect(squeezedMetrics.color).toBe(BANNER_RED_LIGHT)
    expect(squeezedMetrics.scrollWidth).toBeLessThanOrEqual(squeezedMetrics.clientWidth + 1)
    await page.setViewportSize({ width: 1440, height: 900 })

    // Collapse the right sidebar again so the expand trigger returns beside notifications.
    const collapseBtn = page.locator('[data-sidebar-right-toggle]').first()
    await collapseBtn.waitFor({ state: 'visible', timeout: 10_000 })
    await collapseBtn.click()
    await expect.poll(() => page.locator('[data-sidebar-right-expand]').count(), { timeout: 10_000 }).toBe(1)
    await assertTopbarControlsAligned(page, 'light')

    expect(tripwire.pageErrors).toEqual([])
    expect(consoleErrors).toEqual([])
  })

  it('4. locks notification dropdown (340px), card (98px), and centered modal (420px) with dual-layer wheel scroll', async () => {
    const readScroll = (container: Locator) => container.evaluate(el => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollTop: el.scrollTop,
      overflowY: getComputedStyle(el).overflowY,
    }))

    await setColorScheme(page, 'light')
    const bell = page.locator('[data-notification-bell]').first()
    await bell.waitFor({ state: 'visible', timeout: 15_000 })
    await bell.click()

    const dropdown = page.locator('[data-notification-panel="true"]').first()
    await dropdown.waitFor({ state: 'visible', timeout: 10_000 })
    await waitForAnimationsSettled(dropdown)

    // Assertion A: fixed 340px dropdown panel + uniform 98px summary cards + real dropdown wheel scroll.
    const dropdownBox = await requireBox(dropdown, 'notification dropdown panel')
    expect(dropdownBox.height).toBeGreaterThanOrEqual(338)
    expect(dropdownBox.height).toBeLessThanOrEqual(342)

    const cards = dropdown.locator('[data-notification-card]')
    const firstCard = cards.nth(0)
    const secondCard = cards.nth(1)
    await firstCard.waitFor({ state: 'visible', timeout: 10_000 })
    await secondCard.waitFor({ state: 'visible', timeout: 10_000 })
    const firstCardBox = await requireBox(firstCard, 'first notification summary card')
    const secondCardBox = await requireBox(secondCard, 'second notification summary card')
    expect(firstCardBox.height).toBeGreaterThanOrEqual(96)
    expect(firstCardBox.height).toBeLessThanOrEqual(104)
    expect(secondCardBox.height).toBeGreaterThanOrEqual(96)
    expect(secondCardBox.height).toBeLessThanOrEqual(104)
    expect(Math.abs(firstCardBox.height - secondCardBox.height)).toBeLessThanOrEqual(1)

    const summaryOverflow = await firstCard.locator('[data-notification-summary]').evaluate(el => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }))
    expect(summaryOverflow.scrollHeight).toBeGreaterThan(summaryOverflow.clientHeight)

    const dropdownBody = dropdown.locator('[data-notification-dropdown-body="true"]').first()
    const dropdownInitial = await readScroll(dropdownBody)
    expect(['auto', 'scroll']).toContain(dropdownInitial.overflowY)
    expect(dropdownInitial.scrollHeight).toBeGreaterThan(dropdownInitial.clientHeight)
    expect(dropdownInitial.scrollTop).toBe(0)

    const dropdownBodyBox = await requireBox(dropdownBody, 'notification dropdown body')
    await page.mouse.move(
      dropdownBodyBox.x + dropdownBodyBox.width / 2,
      dropdownBodyBox.y + dropdownBodyBox.height / 2,
    )

    let ddAfterFirstDown = 0
    let ddDownSteps = 0
    let ddCurrent = dropdownInitial
    for (let step = 1; step <= 12; step++) {
      await page.mouse.wheel(0, 260)
      await page.waitForTimeout(80)
      ddCurrent = await readScroll(dropdownBody)
      ddDownSteps = step
      if (step === 1) ddAfterFirstDown = ddCurrent.scrollTop
      if (ddCurrent.scrollTop + ddCurrent.clientHeight >= ddCurrent.scrollHeight - 2) break
    }

    const ddBottomScrollTop = ddCurrent.scrollTop
    const ddMaxScrollTop = ddCurrent.scrollHeight - ddCurrent.clientHeight
    const ddReachedBottom = ddBottomScrollTop + ddCurrent.clientHeight >= ddCurrent.scrollHeight - 2
    expect(ddAfterFirstDown).toBeGreaterThan(0)
    expect(ddBottomScrollTop).toBeGreaterThan(0)
    expect(ddReachedBottom).toBe(true)

    const sixthCard = dropdown.locator('[data-notification-card]').filter({ hasText: SIXTH_NOTICE_TITLE }).first()
    await sixthCard.waitFor({ state: 'visible', timeout: 10_000 })
    const sixthBox = await requireBox(sixthCard, 'sixth notification card')
    expect(sixthBox.y).toBeGreaterThanOrEqual(dropdownBodyBox.y - 2)
    expect(sixthBox.y + sixthBox.height).toBeLessThanOrEqual(dropdownBodyBox.y + dropdownBodyBox.height + 2)

    await page.screenshot({ path: join(SCREEN_DIR, '07b-notifications-dropdown-scrolled-bottom-light.png') })

    let ddAfterFirstUp = ddBottomScrollTop
    let ddUpSteps = 0
    for (let step = 1; step <= 12; step++) {
      await page.mouse.wheel(0, -260)
      await page.waitForTimeout(80)
      ddCurrent = await readScroll(dropdownBody)
      ddUpSteps = step
      if (step === 1) ddAfterFirstUp = ddCurrent.scrollTop
      if (ddCurrent.scrollTop <= 0) break
    }

    const ddTopScrollTop = ddCurrent.scrollTop
    expect(ddAfterFirstUp).toBeLessThan(ddBottomScrollTop)
    expect(ddTopScrollTop).toBe(0)

    console.log('[NOTIFICATION_DROPDOWN_METRICS]', JSON.stringify({
      panelHeight: dropdownBox.height,
      firstCardHeight: firstCardBox.height,
      secondCardHeight: secondCardBox.height,
      scrollHeight: dropdownInitial.scrollHeight,
      clientHeight: dropdownInitial.clientHeight,
      overflowY: dropdownInitial.overflowY,
      initialScrollTop: dropdownInitial.scrollTop,
      afterFirstWheelDown: ddAfterFirstDown,
      bottomScrollTop: ddBottomScrollTop,
      maxScrollTop: ddMaxScrollTop,
      reachedBottom: ddReachedBottom,
      afterFirstWheelUp: ddAfterFirstUp,
      topScrollTop: ddTopScrollTop,
      wheelDownSteps: ddDownSteps,
      wheelUpSteps: ddUpSteps,
    }))

    // Open the second (short single-sentence) notification first so item 2 becomes read while items 1 & 3 stay unread.
    const modal = page.locator('[data-notification-detail-modal="true"]').first()
    const shortCard = dropdown.locator('[data-notification-card]').filter({ hasText: SHORT_NOTICE_TITLE }).first()
    await shortCard.waitFor({ state: 'visible', timeout: 10_000 })
    await shortCard.click()
    await expect.poll(() => page.locator('[data-notification-panel="true"]').count(), { timeout: 10_000 }).toBe(0)

    await modal.waitFor({ state: 'visible', timeout: 10_000 })
    await waitForAnimationsSettled(modal.locator('..'))
    const shortModalBox = await requireBox(modal, 'centered short notification modal')
    const shortModalHeight = shortModalBox.height
    const shortCenterX = shortModalBox.x + shortModalBox.width / 2
    const shortCenterY = shortModalBox.y + shortModalBox.height / 2
    expect(shortModalHeight).toBeGreaterThanOrEqual(418)
    expect(shortModalHeight).toBeLessThanOrEqual(422)
    expect(Math.abs(shortCenterX - VIEWPORT.width / 2)).toBeLessThanOrEqual(40)
    expect(Math.abs(shortCenterY - VIEWPORT.height / 2)).toBeLessThanOrEqual(40)
    const shortDetailScroll = await readScroll(modal.locator('[data-notification-detail-body]').first())

    await page.screenshot({ path: join(SCREEN_DIR, '12-notification-modal-short-light.png') })
    await modal.locator('[data-notification-detail-close]').click()
    await expect.poll(() => page.locator('[data-notification-detail-modal="true"]').count(), { timeout: 10_000 }).toBe(0)

    // Reopen dropdown: items 1 (unread), 2 (read), 3 (unread) are visible side-by-side for light & dark comparison.
    await bell.click()
    await dropdown.waitFor({ state: 'visible', timeout: 10_000 })
    await waitForAnimationsSettled(dropdown)

    const compareCards = dropdown.locator('[data-notification-card]')
    const unreadCard = compareCards.nth(0)
    const readCard = compareCards.nth(1)
    const thirdCard = compareCards.nth(2)
    expect(await unreadCard.getAttribute('data-unread')).toBe('true')
    expect(await readCard.getAttribute('data-unread')).toBe('false')
    expect(await thirdCard.getAttribute('data-unread')).toBe('true')

    const readCardStyle = async (card: Locator, titleText: string) => {
      const boxStyle = await card.evaluate((el) => {
        const s = getComputedStyle(el)
        return {
          backgroundColor: s.backgroundColor,
          borderLeftWidth: s.borderLeftWidth,
          borderLeftColor: s.borderLeftColor,
        }
      })
      const titleStyle = await card.getByText(titleText, { exact: true }).evaluate((el) => {
        const s = getComputedStyle(el)
        return { fontWeight: s.fontWeight, color: s.color }
      })
      return { ...boxStyle, ...titleStyle }
    }

    const parseRgb = (cssColor: string): [number, number, number] => {
      const match = /rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/.exec(cssColor)
      if (!match) throw new Error(`Expected rgb() color, got: ${cssColor}`)
      return [Number(match[1]), Number(match[2]), Number(match[3])]
    }

    const lightUnread = await readCardStyle(unreadCard, LONG_NOTICE_TITLE)
    const lightRead = await readCardStyle(readCard, SHORT_NOTICE_TITLE)
    expect(Number.parseFloat(lightUnread.borderLeftWidth)).toBeGreaterThanOrEqual(2)
    expect(Number.parseFloat(lightRead.borderLeftWidth)).toBeLessThanOrEqual(1)
    expect(lightUnread.fontWeight).toBe('600')
    expect(lightRead.fontWeight).toBe('400')
    const [luR, , luB] = parseRgb(lightUnread.backgroundColor)
    const [lrR, , lrB] = parseRgb(lightRead.backgroundColor)
    expect(luB - luR).toBeLessThanOrEqual(15)
    expect(lrB - lrR).toBeLessThanOrEqual(15)

    await page.screenshot({ path: join(SCREEN_DIR, '07-notifications-dropdown-summary-light.png') })

    await setColorScheme(page, 'dark')
    await waitForAnimationsSettled(dropdown)
    const darkUnread = await readCardStyle(unreadCard, LONG_NOTICE_TITLE)
    const darkRead = await readCardStyle(readCard, SHORT_NOTICE_TITLE)
    expect(Number.parseFloat(darkUnread.borderLeftWidth)).toBeGreaterThanOrEqual(2)
    expect(Number.parseFloat(darkRead.borderLeftWidth)).toBeLessThanOrEqual(1)
    expect(darkUnread.fontWeight).toBe('600')
    expect(darkRead.fontWeight).toBe('400')
    expect(darkUnread.backgroundColor).not.toBe(darkRead.backgroundColor)
    const [duR, , duB] = parseRgb(darkUnread.backgroundColor)
    const [drR, , drB] = parseRgb(darkRead.backgroundColor)
    expect(duB - duR).toBeLessThanOrEqual(15)
    expect(drB - drR).toBeLessThanOrEqual(15)
    expect(duR).toBeGreaterThan(drR)

    console.log('[NOTIFICATION_CARD_STYLE_METRICS]', JSON.stringify({
      light: { unread: lightUnread, read: lightRead },
      dark: { unread: darkUnread, read: darkRead },
    }))

    await page.screenshot({ path: join(SCREEN_DIR, '08-notifications-dropdown-summary-dark.png') })
    await setColorScheme(page, 'light')

    // Assertion B: fixed 420px centered modal for long notification + real body wheel scroll + equal height with short.
    await unreadCard.click()
    await expect.poll(() => page.locator('[data-notification-panel="true"]').count(), { timeout: 10_000 }).toBe(0)

    await modal.waitFor({ state: 'visible', timeout: 10_000 })
    await waitForAnimationsSettled(modal.locator('..'))
    expect(await modal.getAttribute('aria-modal')).toBe('true')

    const modalBox = await requireBox(modal, 'centered long notification modal')
    const longModalHeight = modalBox.height
    const modalCenterX = modalBox.x + modalBox.width / 2
    const modalCenterY = modalBox.y + modalBox.height / 2
    expect(longModalHeight).toBeGreaterThanOrEqual(418)
    expect(longModalHeight).toBeLessThanOrEqual(422)
    expect(Math.abs(shortModalHeight - longModalHeight)).toBeLessThanOrEqual(1)
    expect(Math.abs(modalCenterX - VIEWPORT.width / 2)).toBeLessThanOrEqual(40)
    expect(Math.abs(modalCenterY - VIEWPORT.height / 2)).toBeLessThanOrEqual(40)

    console.log('[NOTIFICATION_MODAL_SHORT_METRICS]', JSON.stringify({
      modalHeight: shortModalHeight,
      longModalHeight,
      heightDelta: Math.abs(shortModalHeight - longModalHeight),
      scrollHeight: shortDetailScroll.scrollHeight,
      clientHeight: shortDetailScroll.clientHeight,
      overflowY: shortDetailScroll.overflowY,
    }))

    const modalText = await modal.innerText()
    expect(modalText).toContain(LONG_NOTICE_TITLE)
    expect(modalText).toContain(LONG_NOTICE_VERSION)
    const contentText = await modal.locator('[data-notification-detail-content]').innerText()
    expect(contentText).toContain(LONG_NOTICE_TAIL_MARKER)
    expect(contentText).toContain(XSS_PROBE)
    expect(await modal.locator('img').count()).toBe(0)
    expect(await modal.locator('script').count()).toBe(0)

    await waitForAnimationsSettled(modal.locator('..'))
    await page.screenshot({ path: join(SCREEN_DIR, '09-notification-modal-full-light.png') })

    // Verify real mouse wheel scrolling down to the bottom and back to the top inside the modal body.
    const detailBody = modal.locator('[data-notification-detail-body]').first()
    const initialMetrics = await readScroll(detailBody)
    expect(['auto', 'scroll']).toContain(initialMetrics.overflowY)
    expect(initialMetrics.scrollHeight).toBeGreaterThan(initialMetrics.clientHeight)
    expect(initialMetrics.scrollTop).toBe(0)

    const bodyBox = await requireBox(detailBody, 'notification detail body')
    await page.mouse.move(bodyBox.x + bodyBox.width / 2, bodyBox.y + bodyBox.height / 2)

    let afterFirstWheelDown = 0
    let wheelDownSteps = 0
    let currentMetrics = initialMetrics
    for (let step = 1; step <= 16; step++) {
      await page.mouse.wheel(0, 280)
      await page.waitForTimeout(80)
      currentMetrics = await readScroll(detailBody)
      wheelDownSteps = step
      if (step === 1) afterFirstWheelDown = currentMetrics.scrollTop
      if (currentMetrics.scrollTop + currentMetrics.clientHeight >= currentMetrics.scrollHeight - 2) break
    }

    const bottomScrollTop = currentMetrics.scrollTop
    const maxScrollTop = currentMetrics.scrollHeight - currentMetrics.clientHeight
    const reachedBottom = bottomScrollTop + currentMetrics.clientHeight >= currentMetrics.scrollHeight - 2
    expect(afterFirstWheelDown).toBeGreaterThan(0)
    expect(bottomScrollTop).toBeGreaterThan(0)
    expect(reachedBottom).toBe(true)

    const tailInViewport = await detailBody.evaluate((el, marker) => {
      const content = el.querySelector('[data-notification-detail-content]')
      const textNode = content?.firstChild
      if (!textNode || textNode.nodeType !== Node.TEXT_NODE) return false
      const text = textNode.textContent ?? ''
      const idx = text.indexOf(marker)
      if (idx < 0) return false
      const range = document.createRange()
      range.setStart(textNode, idx)
      range.setEnd(textNode, idx + marker.length)
      const markerRect = range.getBoundingClientRect()
      const bodyRect = el.getBoundingClientRect()
      return markerRect.height > 0 && markerRect.top >= bodyRect.top - 2 && markerRect.bottom <= bodyRect.bottom + 2
    }, LONG_NOTICE_TAIL_MARKER)
    expect(tailInViewport).toBe(true)

    await page.screenshot({ path: join(SCREEN_DIR, '11-notification-modal-scrolled-bottom.png') })

    let afterFirstWheelUp = bottomScrollTop
    let wheelUpSteps = 0
    for (let step = 1; step <= 16; step++) {
      await page.mouse.wheel(0, -280)
      await page.waitForTimeout(80)
      currentMetrics = await readScroll(detailBody)
      wheelUpSteps = step
      if (step === 1) afterFirstWheelUp = currentMetrics.scrollTop
      if (currentMetrics.scrollTop <= 0) break
    }

    const topScrollTop = currentMetrics.scrollTop
    expect(afterFirstWheelUp).toBeLessThan(bottomScrollTop)
    expect(topScrollTop).toBe(0)

    console.log('[NOTIFICATION_MODAL_LONG_METRICS]', JSON.stringify({
      modalHeight: longModalHeight,
      scrollHeight: initialMetrics.scrollHeight,
      clientHeight: initialMetrics.clientHeight,
      overflowY: initialMetrics.overflowY,
      initialScrollTop: initialMetrics.scrollTop,
      afterFirstWheelDown,
      bottomScrollTop,
      maxScrollTop,
      reachedBottom,
      tailInViewport,
      afterFirstWheelUp,
      topScrollTop,
      wheelDownSteps,
      wheelUpSteps,
    }))

    await setColorScheme(page, 'dark')
    await waitForAnimationsSettled(modal.locator('..'))
    await page.screenshot({ path: join(SCREEN_DIR, '10-notification-modal-full-dark.png') })
    await setColorScheme(page, 'light')

    // Close via footer primary Close button.
    await modal.locator('[data-notification-detail-close]').click()
    await expect.poll(() => page.locator('[data-notification-detail-modal="true"]').count(), { timeout: 10_000 }).toBe(0)

    // Reopen and close via header close icon button.
    await bell.click()
    await page.locator('[data-notification-panel="true"] [data-notification-card]').first().click()
    await modal.waitFor({ state: 'visible', timeout: 10_000 })
    await modal.locator('[data-notification-detail-close-icon]').click()
    await expect.poll(() => page.locator('[data-notification-detail-modal="true"]').count(), { timeout: 10_000 }).toBe(0)

    // Reopen and close via Escape key.
    await bell.click()
    await page.locator('[data-notification-panel="true"] [data-notification-card]').first().click()
    await modal.waitFor({ state: 'visible', timeout: 10_000 })
    await page.keyboard.press('Escape')
    await expect.poll(() => page.locator('[data-notification-detail-modal="true"]').count(), { timeout: 10_000 }).toBe(0)

    // Reopen and close via clicking outside on the modal mask.
    await bell.click()
    await page.locator('[data-notification-panel="true"] [data-notification-card]').first().click()
    await modal.waitFor({ state: 'visible', timeout: 10_000 })
    await page.mouse.click(24, 24)
    await expect.poll(() => page.locator('[data-notification-detail-modal="true"]').count(), { timeout: 10_000 }).toBe(0)

    expect(tripwire.pageErrors).toEqual([])
    expect(consoleErrors).toEqual([])
  })
})
