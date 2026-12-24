// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), off: vi.fn(), send: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
  webFrame: { getZoomFactor: vi.fn<() => number>(() => 1), setZoomFactor: vi.fn<(factor: number) => void>() },
}))
vi.mock('electron', () => electron)
vi.mock('../src/preload-platform.ts', () => ({ markDocumentPlatform: vi.fn(), syncWindowFullscreen: vi.fn() }))
vi.mock('../src/preload-theme.ts', () => ({ syncNativeTheme: vi.fn() }))
vi.mock('../src/preload-windows.ts', () => ({ syncWindowsAppearance: vi.fn() }))
vi.mock('../src/preload-mandatory-overlay.ts', () => ({ installMandatoryUpdateOverlay: vi.fn() }))

beforeEach(() => {
  vi.stubGlobal('process', { ...process, isMainFrame: true })
  electron.webFrame.getZoomFactor.mockReset().mockReturnValue(1)
  electron.webFrame.setZoomFactor.mockReset()
})

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); vi.resetModules() })

it('exposes the unprivileged zoom bridge only to the application main frame and clamps values', async () => {
  vi.stubGlobal('location', new URL('dsh-app://app/'))
  electron.webFrame.getZoomFactor.mockReturnValue(1.25)
  await import('../src/preload-app.ts')
  const api = electron.contextBridge.exposeInMainWorld.mock.calls.find(([name]) => name === 'dshDesktopZoom')?.[1] as
    { getZoomFactor(): number; setZoomFactor(factor: unknown): number } | undefined
  expect(api).toBeDefined()
  expect(api!.getZoomFactor()).toBe(1.25)
  expect(api!.setZoomFactor(0.1)).toBe(0.8)
  expect(api!.setZoomFactor(5.0)).toBe(1.5)
  expect(api!.setZoomFactor(1.2)).toBe(1.2)
  expect(api!.setZoomFactor(NaN)).toBe(1)
  expect(api!.setZoomFactor(Infinity)).toBe(1)
  expect(api!.setZoomFactor(-Infinity)).toBe(1)
  expect(api!.setZoomFactor('1.2')).toBe(1)
  expect(api!.setZoomFactor(undefined)).toBe(1)
  expect(electron.webFrame.setZoomFactor.mock.calls.map(([value]) => value)).toEqual([0.8, 1.5, 1.2, 1, 1, 1, 1, 1])
  expect(electron.ipcRenderer.invoke).not.toHaveBeenCalled()
})

it.each(['dsh-app://app/', 'dsh-app://app/index.html'])('withholds zoom from child frames (%s)', async (url) => {
  vi.stubGlobal('location', new URL(url))
  vi.stubGlobal('process', { ...process, isMainFrame: false })
  await import('../src/preload-app.ts')
  expect(electron.contextBridge.exposeInMainWorld.mock.calls.some(([name]) => name === 'dshDesktopZoom')).toBe(false)
})

it.each([
  'https://example.com/',
  'http://app.example/',
  'dsh-app://shell/plugin-manager.html',
  'dsh-app://other/index.html',
])('withholds zoom from non-application origins (%s)', async (url) => {
  vi.stubGlobal('location', new URL(url))
  await import('../src/preload-app.ts')
  expect(electron.contextBridge.exposeInMainWorld.mock.calls.some(([name]) => name === 'dshDesktopZoom')).toBe(false)
})
