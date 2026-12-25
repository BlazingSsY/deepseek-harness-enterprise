// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { DESKTOP_IPC } from '../src/ipc.ts'
import { markDocumentPlatform, syncWindowFullscreen } from '../src/preload-platform.ts'
import { SOFTWARE_RENDERING_ARGUMENT } from '../src/software-rendering.ts'

const on = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ ipcRenderer: { on } }))

afterEach(() => {
  const { dataset } = document.documentElement
  delete dataset.fullscreen
  delete dataset.platform
  delete dataset.rendering
  vi.restoreAllMocks()
  on.mockClear()
})

it('marks the platform without a rendering mode for GPU-composited windows', () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['electron', '--type=renderer'])
  markDocumentPlatform()
  expect(document.documentElement.dataset.platform).toBe('linux')
  expect(document.documentElement.dataset.rendering).toBeUndefined()
})

it('marks software rendering when the main process passed its argument', () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['electron', '--type=renderer', SOFTWARE_RENDERING_ARGUMENT])
  markDocumentPlatform()
  expect(document.documentElement.dataset.platform).toBe('linux')
  expect(document.documentElement.dataset.rendering).toBe('software')
})

it.each(['freebsd'] as const)('subscribes no fullscreen channel on %s', (platform) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
  syncWindowFullscreen()
  expect(on).not.toHaveBeenCalled()
})

it.each(['darwin', 'win32', 'linux'] as const)('mirrors the sent fullscreen state onto html[data-fullscreen] on %s', (platform) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
  syncWindowFullscreen()
  expect(on).toHaveBeenCalledExactlyOnceWith(DESKTOP_IPC.windowFullscreen, expect.any(Function))
  const handler = on.mock.calls[0]?.[1] as (event: unknown, fullscreen: boolean) => void
  handler({}, true)
  expect(document.documentElement.dataset.fullscreen).toBe('true')
  handler({}, false)
  expect(document.documentElement.dataset.fullscreen).toBeUndefined()
  // A repeated windowed report stays a no-op rather than toggling the flag.
  handler({}, false)
  expect(document.documentElement.dataset.fullscreen).toBeUndefined()
})
