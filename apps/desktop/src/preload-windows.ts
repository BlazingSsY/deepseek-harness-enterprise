import { WINDOWS_TITLEBAR_HEIGHT } from './windows-layout.ts'
/** Synchronizes Windows and Linux context menus and caption colors with the application document. */
import { ipcRenderer } from 'electron'
import { DESKTOP_IPC } from './ipc.ts'
import { installWindowsMenu } from './preload-menu.ts'
import { installLinuxWindowControls } from './preload-window-controls.ts'

/** Install the shared desktop titlebar marker and observe application language and palette changes. */
export function syncWindowsAppearance(): void {
  if (process.platform !== 'win32' && process.platform !== 'linux') return
  const mark = (): void => {
    const root = document.documentElement
    // Shared Client layout keeps this marker name for Windows and Linux.
    root.dataset.windowsTitlebar = ''
    root.style.setProperty('--dsh-windows-titlebar-height', `${WINDOWS_TITLEBAR_HEIGHT}px`)
  }
  // The root can be absent before the HTML parser creates it.
  if ((document.documentElement as HTMLElement | null) !== null) mark()
  const install = (): void => {
    mark()
    const root = document.documentElement
    const menu = installWindowsMenu()
    if (process.platform === 'linux') {
      // Frameless Linux windows have no native overlay to restyle; the renderer draws the caption.
      const controls = installLinuxWindowControls()
      const language = new MutationObserver(() => { menu.update() })
      language.observe(root, { attributes: true, attributeFilter: ['lang'] })
      window.addEventListener('pagehide', () => {
        language.disconnect()
        controls.dispose()
        menu.dispose()
      }, { once: true })
      return
    }
    const probe = document.createElement('span')
    probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;background-color:var(--dsw-specific-sidebar-fill);color:var(--dsw-alias-label-primary)'
    document.body.append(probe)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (context === null) throw new Error('Desktop caption requires a 2D canvas context')
    const nativeColor = (color: string): { readonly value: string; readonly alpha: number } => {
      context.clearRect(0, 0, 1, 1)
      context.fillStyle = color
      context.fillRect(0, 0, 1, 1)
      const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data
      const resolved = Number(alpha) / 255
      return { value: `rgba(${Number(red)}, ${Number(green)}, ${Number(blue)}, ${resolved})`, alpha: resolved }
    }
    let previous = ''
    const send = (): void => {
      const style = getComputedStyle(probe)
      let color = nativeColor(style.backgroundColor)
      let symbolColor = nativeColor(style.color)
      const login = document.querySelector('[data-onboarding-overlay][data-variant="enterprise-login"]') !== null
      if (login) {
        // The login artwork paints its own full-screen canvas beneath a transparent caption.
        color = { value: 'rgba(0, 0, 0, 0)', alpha: 0 }
        symbolColor = { value: 'rgba(249, 250, 251, 1)', alpha: 1 }
      } else if (color.alpha === 0 || symbolColor.alpha === 0) {
        // Client stylesheets are not injected yet; ship an opaque palette-matched caption
        // instead of an unresolved transparent one until real styles arrive.
        const dark = document.body.hasAttribute('data-ds-dark-theme')
        color = { value: dark ? 'rgba(27, 27, 28, 1)' : 'rgba(249, 250, 251, 1)', alpha: 1 }
        symbolColor = { value: dark ? 'rgba(249, 250, 251, 1)' : 'rgba(15, 17, 21, 1)', alpha: 1 }
      }
      const values = [root.lang, color.value, symbolColor.value]
      const current = JSON.stringify(values)
      if (current === previous) return
      previous = current
      menu.update()
      ipcRenderer.send(DESKTOP_IPC.windowsAppearance, ...values)
    }
    const observer = new MutationObserver(send)
    observer.observe(root, { attributes: true, attributeFilter: ['lang'] })
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'style'] })
    // Login stages mount, exit, and drop their active marker as body mutations.
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-onboarding-overlay', 'data-variant'] })
    observer.observe(document.head, { childList: true, subtree: true, characterData: true })
    document.head.addEventListener('load', send, true)
    window.addEventListener('pagehide', () => {
      observer.disconnect()
      menu.dispose()
      probe.remove()
      document.head.removeEventListener('load', send, true)
    }, { once: true })
    send()
  }
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', install, { once: true })
  else install()
}
