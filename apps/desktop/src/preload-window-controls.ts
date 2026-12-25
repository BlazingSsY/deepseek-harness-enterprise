/** Linux frameless caption controls and onboarding drag strip, isolated from the Web client. */
import { ipcRenderer } from 'electron'
import { DESKTOP_IPC } from './ipc.ts'
import { resolveDesktopLocale } from './locale.ts'

/** Total width of the three caption buttons; layouts keep this clearance on the right. */
export const LINUX_WINDOW_CONTROLS_WIDTH = 138

const SVG_NS = 'http://www.w3.org/2000/svg'
const ENTERPRISE_LOGIN = '[data-onboarding-overlay][data-variant="enterprise-login"]'
// Screens without the application frame have no client-owned drag region.
const FRAMELESS_STAGE = '[data-onboarding-overlay], [data-dsh-boot]'

const ICONS = {
  minimize: 'M0.5 5.5h10',
  maximize: 'M0.5 0.5h9v9h-9z',
  restore: 'M0.5 2.5h7v7h-7zM2.5 2.5v-2h7v7h-2',
  close: 'M0.5 0.5l9 9M9.5 0.5l-9 9',
} as const

const CONTROLS_STYLE = `
  :host { position: fixed; top: 0; right: 0; z-index: 1200; display: flex; align-items: stretch;
    height: var(--dsh-windows-titlebar-height, 40px); background: transparent; -webkit-app-region: no-drag;
    --dsh-caption-icon: var(--dsw-alias-label-secondary, #61666b);
    --dsh-caption-icon-hover: var(--dsw-alias-label-primary, #0f1115);
    --dsh-caption-hover: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.06));
    --dsh-caption-active: rgba(0, 0, 0, 0.1); }
  :host-context(body[data-ds-dark-theme]) {
    --dsh-caption-icon: var(--dsw-alias-label-secondary, #cfd3d6);
    --dsh-caption-icon-hover: var(--dsw-alias-label-primary, #f9fafb);
    --dsh-caption-hover: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.08));
    --dsh-caption-active: rgba(255, 255, 255, 0.14); }
  /* Declared on the buttons so the login palette outranks the more specific dark-theme host rule. */
  :host([data-login]) button {
    --dsh-caption-icon: rgba(255, 255, 255, 0.90);
    --dsh-caption-icon-hover: #ffffff;
    --dsh-caption-hover: rgba(255, 255, 255, 0.14);
    --dsh-caption-active: rgba(255, 255, 255, 0.22); }
  :host-context(html[data-fullscreen]) { display: none; }
  button { box-sizing: border-box; width: 46px; height: 40px; margin: 0; padding: 0; border: 0; border-radius: 0;
    display: flex; align-items: center; justify-content: center; background: transparent;
    color: var(--dsh-caption-icon); cursor: default; outline: none;
    transition: background-color 120ms ease, color 120ms ease; }
  button:hover { background: var(--dsh-caption-hover); color: var(--dsh-caption-icon-hover); }
  button:active { background: var(--dsh-caption-active); color: var(--dsh-caption-icon-hover); }
  button[data-action=close]:hover { background: #e81123; color: #ffffff; }
  button[data-action=close]:active { background: #c50f1f; color: #ffffff; }
  button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #3964fe); outline-offset: -2px; }
  svg { display: block; width: 10px; height: 10px; overflow: visible; shape-rendering: crispEdges;
    fill: none; stroke: currentColor; stroke-width: 1.2; }
  path { vector-effect: non-scaling-stroke; }
  button[data-action=close] svg { shape-rendering: geometricPrecision; }
`

const DRAG_STYLE = `
  :host { position: fixed; top: 0; left: 0; right: ${LINUX_WINDOW_CONTROLS_WIDTH}px; z-index: 1190;
    height: var(--dsh-windows-titlebar-height, 40px); background: transparent; -webkit-app-region: drag; }
  :host([hidden]), :host-context(html[data-fullscreen]) { display: none; }
`

type Action = 'minimize' | 'maximize' | 'close'

function createIcon(): { svg: SVGSVGElement; path: SVGPathElement } {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 10 10')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  const path = document.createElementNS(SVG_NS, 'path')
  svg.append(path)
  return { svg, path }
}

/**
 * Mount the Linux caption buttons and the drag strip used while no application frame is rendered.
 * @returns Language refresh and document teardown operations.
 */
export function installLinuxWindowControls(): { update(): void; dispose(): void } {
  const host = document.createElement('div')
  host.dataset.linuxWindowControls = ''
  const shadow = host.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  style.textContent = CONTROLS_STYLE
  shadow.append(style)
  let maximized = false
  const buttons = new Map<Action, { button: HTMLButtonElement; path: SVGPathElement }>()
  const channels = {
    minimize: DESKTOP_IPC.windowMinimize,
    maximize: DESKTOP_IPC.windowToggleMaximize,
    close: DESKTOP_IPC.windowClose,
  } as const satisfies Record<Action, string>
  for (const action of ['minimize', 'maximize', 'close'] as const) {
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.action = action
    button.tabIndex = -1
    // Caption buttons must not blur the active editor.
    button.addEventListener('pointerdown', (event) => { event.preventDefault() })
    button.addEventListener('mousedown', (event) => { event.preventDefault() })
    button.addEventListener('click', () => {
      ipcRenderer.invoke(channels[action]).catch((error: unknown) => { console.error('Desktop window control failed', error) })
    })
    const { svg, path } = createIcon()
    button.append(svg)
    shadow.append(button)
    buttons.set(action, { button, path })
  }

  const drag = document.createElement('div')
  drag.dataset.linuxWindowDrag = ''
  const dragStyle = document.createElement('style')
  dragStyle.textContent = DRAG_STYLE
  drag.attachShadow({ mode: 'open' }).append(dragStyle)

  const update = (): void => {
    const { messages } = resolveDesktopLocale(document.documentElement.lang)
    const labels: Record<Action, string> = {
      minimize: messages.windowMinimize,
      maximize: maximized ? messages.windowRestore : messages.windowMaximize,
      close: messages.windowClose,
    }
    for (const [action, { button, path }] of buttons) {
      button.setAttribute('aria-label', labels[action])
      button.title = labels[action]
      path.setAttribute('d', action === 'maximize' && maximized ? ICONS.restore : ICONS[action])
      if (action === 'maximize') button.dataset.state = maximized ? 'restore' : 'maximize'
    }
  }
  const applyStage = (): void => {
    if (document.querySelector(ENTERPRISE_LOGIN) === null) delete host.dataset.login
    else host.dataset.login = ''
    drag.hidden = document.querySelector(FRAMELESS_STAGE) === null
  }
  const onMaximized = (_event: unknown, value: unknown): void => {
    // Only the boolean main-process state may switch the caption glyph.
    maximized = typeof value === 'boolean' && value
    update()
  }
  ipcRenderer.on(DESKTOP_IPC.windowMaximized, onMaximized)
  const stage = new MutationObserver(applyStage)
  stage.observe(document.body, { childList: true, subtree: true, attributes: true,
    attributeFilter: ['data-onboarding-overlay', 'data-variant', 'data-dsh-boot'] })
  const language = new MutationObserver(update)
  language.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] })
  update()
  applyStage()
  document.body.append(drag, host)
  return {
    update,
    dispose: () => {
      stage.disconnect()
      language.disconnect()
      ipcRenderer.off(DESKTOP_IPC.windowMaximized, onMaximized)
      host.remove()
      drag.remove()
    },
  }
}
