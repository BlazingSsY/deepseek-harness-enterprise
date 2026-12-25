/** The mounted UI stays stable while the carrier's Pong response is delayed. */
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium, errors } from 'playwright'
import WebSocket from 'ws'
import { expect, it, onTestFailed, onTestFinished, vi } from 'vitest'
import { launchWebScaffold, seedSession, watchConsole } from './scaffold.ts'
import { newEnglishPage, saveFailureShot, writeComposerDraft } from './support.ts'

it.each([
  { condition: 'an eight-second Pong delay', hostSchedulingPauseMs: 0 },
  { condition: 'a Host scheduling pause with a delayed Pong', hostSchedulingPauseMs: 60_000 },
])('does not reconnect or reload Session snapshots during $condition', async ({ hostSchedulingPauseMs }) => {
  const scaffold = await launchWebScaffold({
    extraOverlayPath: fileURLToPath(new URL('./pin-browse-picker.overlay.yml', import.meta.url)),
  })
  onTestFinished(() => scaffold.close())
  const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
  const seed = fileURLToPath(new URL('../../../snapshots/web/seeded-history/session.v3.jsonl', import.meta.url))
  const sessionId = await seedSession(scaffold, await readFile(seed, 'utf8'), 'heartbeat-session')
  await workspace.attachSession(sessionId)
  await scaffold.ctx.sessionController.rename({ sessionId, title: 'Heartbeat session' })
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  const logs = watchConsole(page)
  onTestFailed(() => saveFailureShot(page, 'web-e2e-connection-heartbeat'))
  const peers = new Set<WebSocket>()
  const timers = new Set<NodeJS.Timeout>()
  onTestFinished(async () => {
    for (const timer of timers) clearTimeout(timer)
    await Promise.all([...peers].map(async (socket) => {
      if (socket.readyState === WebSocket.CLOSED) return
      const closed = once(socket, 'close')
      socket.terminate()
      await closed
    }))
  })
  let delaying = false
  let readyFrames = 0
  let snapshots = 0
  let attempts = 0
  let schedulingOffset = 0
  const delayedPong = Promise.withResolvers<undefined>()
  await page.routeWebSocket('**/api/remote.mux', async (client) => {
    const cookies = await page.context().cookies(scaffold.baseUrl)
    const server = new WebSocket(client.url(), {
      autoPong: false,
      headers: { origin: scaffold.baseUrl, cookie: cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ') },
    })
    peers.add(server)
    attempts++
    const pending: (string | Buffer)[] = []
    const endpoints = new Map<string, string>()
    client.onMessage((message) => {
      if (typeof message === 'string') {
        const frame = JSON.parse(message) as { type: string; streamId: string; endpoint: string }
        if (frame.type === 'open') endpoints.set(frame.streamId, frame.endpoint)
      }
      if (server.readyState === WebSocket.OPEN) server.send(message)
      else pending.push(message)
    })
    client.onClose(() => { server.close() })
    server.on('open', () => { for (const message of pending.splice(0)) server.send(message) })
    server.on('error', () => { void client.close({ code: 1011, reason: 'test carrier failed' }) })
    server.on('close', () => { void client.close({ code: 1012, reason: 'test carrier closed' }) })
    server.on('message', (data) => {
      if (!Buffer.isBuffer(data)) throw new TypeError('fixture expected a Buffer WebSocket frame')
      const message = data.toString('utf8')
      const frame = JSON.parse(message) as { type: string; streamId: string; value?: { type?: string } }
      if (frame.type === 'item' && frame.value?.type === 'ready') readyFrames++
      if (frame.type === 'item' && endpoints.get(frame.streamId) === 'session/follow'
        && frame.value?.type === 'snapshot') snapshots++
      client.send(message)
    })
    server.on('ping', (data) => {
      if (!delaying) { server.pong(data); return }
      schedulingOffset = hostSchedulingPauseMs
      const timer = setTimeout(() => {
        timers.delete(timer)
        if (server.readyState === WebSocket.OPEN) server.pong(data)
        delayedPong.resolve(undefined)
      }, 8_000)
      timers.add(timer)
    })
  })
  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  await page.getByRole('treeitem').filter({ has: page.getByText('Heartbeat session', { exact: true }) }).click({ timeout: 20_000 })
  const composer = page.locator('[data-composer-input][contenteditable="true"]')
  await writeComposerDraft(page, composer, 'Keep this unsent draft')
  await expect.poll(() => snapshots).toBeGreaterThan(0)
  await expect.poll(() => readyFrames).toBe(1)
  const initialSnapshots = snapshots
  const reconnectShown = page.locator('button[data-phase="connecting"]').waitFor({ timeout: 15_000 })
    .then(() => true, (error: unknown) => {
      if (error instanceof errors.TimeoutError) return false
      throw error
    })
  const monotonicNow = performance.now.bind(performance)
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => monotonicNow() + schedulingOffset)
  onTestFinished(() => { clock.mockRestore() })
  delaying = true
  await delayedPong.promise
  expect.soft(attempts, 'a slow Pong must not replace a working carrier').toBe(1)
  expect.soft(readyFrames, 'the connection generation must stay stable').toBe(1)
  expect.soft(snapshots, 'the selected Session must not reload').toBe(initialSnapshots)
  expect(await composer.textContent()).toBe('Keep this unsent draft')
  expect.soft(await reconnectShown, 'the lower-left reconnect control must stay hidden').toBe(false)
  expect(logs.pageErrors).toEqual([])
})
