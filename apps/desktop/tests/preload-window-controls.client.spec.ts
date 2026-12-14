// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DESKTOP_IPC } from '../src/ipc.ts'
import { installLinuxWindowControls } from '../src/preload-window-controls.ts'

const ipc = vi.hoisted(() => ({
  invoke: vi.fn<(...args: unknown[]) => Promise<void>>(),
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
}))
vi.mock('electron', () => ({
  ipcRenderer: {
    invoke: ipc.invoke,
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => { ipc.listeners.set(channel, listener) },
    off: (channel: string) => { ipc.listeners.delete(channel) },
  },
}))

let controls: ReturnType<typeof installLinuxWindowControls> | undefined

beforeEach(() => {
  document.documentElement.lang = 'en'
  ipc.invoke.mockResolvedValue(undefined)
})

afterEach(() => {
  controls?.dispose()
  controls = undefined
  document.body.replaceChildren()
  document.body.removeAttribute('data-ds-dark-theme')
  document.documentElement.lang = ''
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

const host = (): HTMLElement => document.querySelector<HTMLElement>('[data-linux-window-controls]')!
const drag = (): HTMLElement => document.querySelector<HTMLElement>('[data-linux-window-drag]')!
const buttons = (): HTMLButtonElement[] => Array.from(host().shadowRoot!.querySelectorAll('button'))
const css = (element: HTMLElement): string => element.shadowRoot!.querySelector('style')!.textContent
const rule = (text: string, selector: string): string => {
  const start = text.indexOf(`${selector} {`)
  expect(start).toBeGreaterThanOrEqual(0)
  return text.slice(start, text.indexOf('}', start))
}
const flush = (): Promise<void> => new Promise<void>((resolve) => { queueMicrotask(resolve) })

it('mounts three transparent caption buttons in an isolated shadow root above every client layer', () => {
  controls = installLinuxWindowControls()
  expect(host().parentElement).toBe(document.body)
  expect(buttons().map(button => button.dataset.action)).toEqual(['minimize', 'maximize', 'close'])
  const text = css(host())
  const hostRule = rule(text, ':host')
  for (const declaration of ['position: fixed', 'top: 0', 'right: 0', 'z-index: 1200', 'display: flex', 'align-items: stretch',
    'height: var(--dsh-windows-titlebar-height, 40px)', 'background: transparent', '-webkit-app-region: no-drag']) {
    expect(hostRule).toContain(declaration)
  }
  const buttonRule = rule(text, '\n  button')
  expect(buttonRule).toContain('width: 46px')
  expect(buttonRule).toContain('height: 40px')
  expect(buttonRule).toContain('background: transparent')
  expect(text).not.toMatch(/background:\s*(?:#000|black|rgba?\(0, 0, 0(?:, 1)?\))/u)
  for (const button of buttons()) {
    expect(button.querySelector('svg')!.getAttribute('viewBox')).toBe('0 0 10 10')
    expect(button.querySelector('path')!.getAttribute('d')).not.toBe('')
  }
  expect(text).toContain('stroke-width: 1.2')
  expect(text).toContain('vector-effect: non-scaling-stroke')
})

it('localizes labels and follows document language changes', async () => {
  controls = installLinuxWindowControls()
  expect(buttons().map(button => button.getAttribute('aria-label'))).toEqual(['Minimize', 'Maximize', 'Close'])
  expect(buttons().map(button => button.title)).toEqual(['Minimize', 'Maximize', 'Close'])
  document.documentElement.lang = 'zh-CN'
  await vi.waitFor(() => {
    expect(buttons().map(button => button.getAttribute('aria-label'))).toEqual(['最小化', '最大化', '关闭'])
  })
  expect(buttons()[2]!.title).toBe('关闭')
})

it('switches between maximize and restore glyphs from the main-process state', () => {
  controls = installLinuxWindowControls()
  const maximize = buttons()[1]!
  const glyph = maximize.querySelector('path')!.getAttribute('d')
  ipc.listeners.get(DESKTOP_IPC.windowMaximized)!({}, true)
  expect(maximize.getAttribute('aria-label')).toBe('Restore')
  expect(maximize.dataset.state).toBe('restore')
  expect(maximize.querySelector('path')!.getAttribute('d')).not.toBe(glyph)
  ipc.listeners.get(DESKTOP_IPC.windowMaximized)!({}, false)
  expect(maximize.getAttribute('aria-label')).toBe('Maximize')
  expect(maximize.querySelector('path')!.getAttribute('d')).toBe(glyph)
})

it('invokes window operations without stealing editor focus', () => {
  controls = installLinuxWindowControls()
  for (const button of buttons()) {
    const pointer = new MouseEvent('pointerdown', { cancelable: true })
    button.dispatchEvent(pointer)
    expect(pointer.defaultPrevented).toBe(true)
    const mouse = new MouseEvent('mousedown', { cancelable: true })
    button.dispatchEvent(mouse)
    expect(mouse.defaultPrevented).toBe(true)
    button.click()
  }
  expect(ipc.invoke.mock.calls).toEqual([[DESKTOP_IPC.windowMinimize], [DESKTOP_IPC.windowToggleMaximize], [DESKTOP_IPC.windowClose]])
})

it('reports a rejected window operation', async () => {
  const error = new Error('rejected sender')
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  ipc.invoke.mockRejectedValue(error)
  controls = installLinuxWindowControls()
  buttons()[2]!.click()
  await vi.waitFor(() => { expect(log).toHaveBeenCalledWith('Desktop window control failed', error) })
})

it('switches to bright login icons only while the enterprise login overlay is active', async () => {
  controls = installLinuxWindowControls()
  expect(host().hasAttribute('data-login')).toBe(false)
  const login = document.createElement('div')
  login.dataset.onboardingOverlay = ''
  login.dataset.variant = 'enterprise-login'
  document.body.append(login)
  await vi.waitFor(() => { expect(host().hasAttribute('data-login')).toBe(true) })
  // Button-level declarations outrank the dark-theme :host-context() palette.
  const loginRule = rule(css(host()), ':host([data-login]) button')
  expect(loginRule).toContain('--dsh-caption-icon: rgba(255, 255, 255, 0.90)')
  expect(loginRule).toContain('--dsh-caption-hover: rgba(255, 255, 255, 0.14)')
  expect(loginRule).toContain('--dsh-caption-active: rgba(255, 255, 255, 0.22)')
  // The exit animation drops the active marker before unmounting.
  login.removeAttribute('data-onboarding-overlay')
  await vi.waitFor(() => { expect(host().hasAttribute('data-login')).toBe(false) })
  login.dataset.onboardingOverlay = ''
  login.dataset.variant = 'api-key'
  await flush()
  expect(host().hasAttribute('data-login')).toBe(false)
})

it('uses theme tokens for ordinary screens and a red close affordance in both themes', () => {
  controls = installLinuxWindowControls()
  const text = css(host())
  expect(rule(text, ':host')).toContain('--dsh-caption-icon: var(--dsw-alias-label-secondary, #61666b)')
  expect(rule(text, ':host')).toContain('--dsh-caption-hover: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.06))')
  const dark = rule(text, ':host-context(body[data-ds-dark-theme])')
  expect(dark).toContain('--dsh-caption-icon: var(--dsw-alias-label-secondary, #cfd3d6)')
  expect(dark).toContain('--dsh-caption-icon-hover: var(--dsw-alias-label-primary, #f9fafb)')
  expect(dark).toContain('--dsh-caption-hover: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.08))')
  expect(rule(text, 'button[data-action=close]:hover')).toContain('background: #e81123; color: #ffffff')
  expect(rule(text, 'button[data-action=close]:active')).toContain('background: #c50f1f; color: #ffffff')
})

it('hides captions and the drag strip in fullscreen', () => {
  controls = installLinuxWindowControls()
  expect(rule(css(host()), ':host-context(html[data-fullscreen])')).toContain('display: none')
  expect(css(drag())).toMatch(/:host-context\(html\[data-fullscreen\]\) \{ display: none; \}/u)
})

it('offers a drag strip only while onboarding or boot screens replace the application frame', async () => {
  controls = installLinuxWindowControls()
  expect(drag().hidden).toBe(true)
  const dragRule = rule(css(drag()), ':host')
  for (const declaration of ['position: fixed', 'top: 0', 'left: 0', 'right: 138px', 'z-index: 1190',
    'height: var(--dsh-windows-titlebar-height, 40px)', 'background: transparent', '-webkit-app-region: drag']) {
    expect(dragRule).toContain(declaration)
  }
  const boot = document.createElement('div')
  boot.dataset.dshBoot = ''
  document.body.append(boot)
  await vi.waitFor(() => { expect(drag().hidden).toBe(false) })
  const shell = document.createElement('div')
  shell.dataset.shellOverlay = ''
  boot.replaceWith(shell)
  await vi.waitFor(() => { expect(drag().hidden).toBe(true) })
  const onboarding = document.createElement('div')
  onboarding.dataset.onboardingOverlay = ''
  document.body.append(onboarding)
  await vi.waitFor(() => { expect(drag().hidden).toBe(false) })
  onboarding.removeAttribute('data-onboarding-overlay')
  await vi.waitFor(() => { expect(drag().hidden).toBe(true) })
})

it('removes controls and stops listening after disposal', async () => {
  controls = installLinuxWindowControls()
  controls.dispose()
  controls = undefined
  expect(document.querySelector('[data-linux-window-controls]')).toBeNull()
  expect(document.querySelector('[data-linux-window-drag]')).toBeNull()
  expect(ipc.listeners.has(DESKTOP_IPC.windowMaximized)).toBe(false)
  document.documentElement.lang = 'zh-CN'
  await flush()
})
