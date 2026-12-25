/** Marks the document root with the host platform and rendering mode so shared Web UI CSS can scope desktop-only rules. */

import { ipcRenderer } from 'electron'
import { DESKTOP_IPC } from './ipc.ts'
import { rendererUsesSoftwareRendering } from './software-rendering.ts'

/**
 * Sets `data-platform` (e.g. `darwin`) on `<html>`, and `data-rendering="software"`
 * when the main process started this renderer for software compositing.
 * Defers to DOMContentLoaded when the preload runs before the document root exists.
 */
export function markDocumentPlatform(): void {
  const software = rendererUsesSoftwareRendering(process.argv)
  const mark = (): void => {
    const { dataset } = document.documentElement
    dataset.platform = process.platform
    if (software) dataset.rendering = 'software'
  }
  // lib.dom types documentElement non-null, but a preload runs before the
  // document root exists.
  const root = document.documentElement as HTMLElement | null
  if (root === null) window.addEventListener('DOMContentLoaded', mark)
  else mark()
}

/**
 * Mirrors the window's macOS, Windows, and Linux fullscreen state onto `<html data-fullscreen>` so
 * CSS drops the clearance for hidden native window controls. The main
 * process sends the state on every transition and after each load.
 */
export function syncWindowFullscreen(): void {
  // The main process sends this IPC only on macOS, Windows, and Linux; other platforms need no listener.
  if (process.platform !== 'darwin' && process.platform !== 'win32' && process.platform !== 'linux') return
  ipcRenderer.on(DESKTOP_IPC.windowFullscreen, (_event, fullscreen: boolean) => {
    const root = document.documentElement as HTMLElement | null
    if (root === null) return
    if (fullscreen) root.dataset.fullscreen = 'true'
    else delete root.dataset.fullscreen
  })
}
