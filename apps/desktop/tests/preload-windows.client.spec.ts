// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { DESKTOP_IPC } from '../src/ipc.ts'
import { syncWindowsAppearance } from '../src/preload-windows.ts'

const send = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ ipcRenderer: { send } }))
const menuUpdate = vi.hoisted(() => vi.fn())
const menuDispose = vi.hoisted(() => vi.fn())
const controlsDispose = vi.hoisted(() => vi.fn())
const installControls = vi.hoisted(() => vi.fn(() => ({ update: vi.fn(), dispose: controlsDispose })))
vi.mock('../src/preload-menu.ts', () => ({ installWindowsMenu: () => ({ update: menuUpdate, dispose: menuDispose }) }))
vi.mock('../src/preload-window-controls.ts', () => ({ installLinuxWindowControls: installControls }))

type MockCanvasContext = Pick<CanvasRenderingContext2D, 'fillStyle' | 'clearRect' | 'fillRect'> & {
  getImageData: (sx: number, sy: number, sw: number, sh: number) => { data: Uint8ClampedArray }
}

/** Build a minimal 2D context whose pixels derive from the current fillStyle string. */
function mockCanvasContext(pixels: (fillStyle: string) => Uint8ClampedArray): CanvasRenderingContext2D {
  const context: MockCanvasContext = {
    fillStyle: '',
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    getImageData: () => ({
      data: pixels(typeof context.fillStyle === 'string' ? context.fillStyle : ''),
    }),
  }
  return context as CanvasRenderingContext2D
}

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'))
  document.documentElement.removeAttribute('data-windows-titlebar')
  document.documentElement.style.removeProperty('--dsh-windows-titlebar-height')
  document.documentElement.lang = 'en'
  document.body.removeAttribute('data-ds-dark-theme')
  vi.restoreAllMocks()
  send.mockClear()
  menuUpdate.mockClear()
  menuDispose.mockClear()
  controlsDispose.mockClear()
  installControls.mockClear()
})

it('draws renderer caption controls on Linux without restyling a native overlay', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading')
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
  document.documentElement.lang = 'en'
  syncWindowsAppearance()
  window.dispatchEvent(new Event('DOMContentLoaded'))
  expect(document.documentElement.hasAttribute('data-windows-titlebar')).toBe(true)
  expect(document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-height')).toBe('40px')
  expect(installControls).toHaveBeenCalledOnce()
  expect(getContext).not.toHaveBeenCalled()
  document.documentElement.lang = 'zh-CN'
  await vi.waitFor(() => { expect(menuUpdate).toHaveBeenCalled() })
  const login = document.createElement('div')
  login.dataset.onboardingOverlay = ''
  login.dataset.variant = 'enterprise-login'
  document.body.append(login)
  await new Promise<void>((resolve) => { queueMicrotask(resolve) })
  expect(send).not.toHaveBeenCalled()
  login.remove()
  window.dispatchEvent(new Event('pagehide'))
  expect(controlsDispose).toHaveBeenCalledOnce()
  expect(menuDispose).toHaveBeenCalledOnce()
})

it.each(['darwin'] as const)('does not install Windows controls on %s', (platform) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
  syncWindowsAppearance()
  expect(document.documentElement.hasAttribute('data-windows-titlebar')).toBe(false)
  expect(send).not.toHaveBeenCalled()
})

it.each(['win32'] as const)('yields a transparent caption to the enterprise login overlay on %s', async (platform) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
  vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading')
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue(mockCanvasContext(() => new Uint8ClampedArray([0, 0, 0, 0])))
  document.documentElement.lang = 'en'
  syncWindowsAppearance()
  window.dispatchEvent(new Event('DOMContentLoaded'))
  // Styles unresolved before injection on a non-login screen: an opaque light fallback, never transparency.
  expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(249, 250, 251, 1)', 'rgba(15, 17, 21, 1)')
  const login = document.createElement('div')
  login.dataset.onboardingOverlay = ''
  login.dataset.variant = 'enterprise-login'
  document.body.append(login)
  await vi.waitFor(() => {
    expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(0, 0, 0, 0)', 'rgba(249, 250, 251, 1)')
  })
  // The exit animation starts by dropping the active marker; the palette returns immediately.
  login.removeAttribute('data-onboarding-overlay')
  await vi.waitFor(() => {
    expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(249, 250, 251, 1)', 'rgba(15, 17, 21, 1)')
  })
})

it.each(['win32'] as const)('falls back to the dark theme palette before styles resolve on %s', (platform) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
  vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading')
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue(mockCanvasContext(() => new Uint8ClampedArray([0, 0, 0, 0])))
  document.documentElement.lang = 'en'
  document.body.setAttribute('data-ds-dark-theme', '')
  syncWindowsAppearance()
  window.dispatchEvent(new Event('DOMContentLoaded'))
  expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(27, 27, 28, 1)', 'rgba(249, 250, 251, 1)')
})

it.each(['win32'] as const)('synchronizes live language and palette changes on %s and stops observing a closed document', async (platform) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
  vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading')
  vi.spyOn(globalThis, 'getComputedStyle').mockImplementation(() => ({
    backgroundColor: document.body.hasAttribute('data-ds-dark-theme') ? 'oklch(0.2 0 0)' : 'hsl(0 0% 100%)',
    color: 'black',
  }) as CSSStyleDeclaration)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCanvasContext(fillStyle =>
    new Uint8ClampedArray(fillStyle === 'black'
      ? [0, 0, 0, 255] : fillStyle.startsWith('oklch') ? [27, 27, 28, 255] : [255, 255, 255, 255])))
  document.documentElement.lang = 'en'
  syncWindowsAppearance()
  expect(send).not.toHaveBeenCalled()
  expect(document.documentElement.hasAttribute('data-windows-titlebar')).toBe(true)
  window.dispatchEvent(new Event('DOMContentLoaded'))
  expect(document.documentElement.style.getPropertyValue('--dsh-windows-titlebar-height')).toBe('40px')
  expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'en', 'rgba(255, 255, 255, 1)', 'rgba(0, 0, 0, 1)')
  document.documentElement.lang = 'zh-CN'
  document.body.setAttribute('data-ds-dark-theme', '')
  await vi.waitFor(() => { expect(send).toHaveBeenLastCalledWith(DESKTOP_IPC.windowsAppearance, 'zh-CN', 'rgba(27, 27, 28, 1)', 'rgba(0, 0, 0, 1)') })
  window.dispatchEvent(new Event('pagehide'))
  send.mockClear()
  document.documentElement.lang = 'en'
  await new Promise<void>((resolve) => { queueMicrotask(resolve) })
  expect(send).not.toHaveBeenCalled()
})
