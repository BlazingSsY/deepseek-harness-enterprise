/** Enterprise desktop opens the workspace directly after loading Host locale without a welcome window. */
vi.mock('../src/web-document.ts', () => ({
  serveWebDocument: vi.fn(),
  forwardWebRequest: vi.fn(),
  removeLegacyHostCookies: async () => {},
}))

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import type { BrowserWindowConstructorOptions } from 'electron'
import type { DesktopLocale } from '../src/locale.ts'
import { DESKTOP_IPC } from '../src/ipc.ts'

const enterpriseConfig = {
  schema: 1,
  authBase: 'https://auth.intra.test/auth',
  gatewayBase: 'https://gw.intra.test/v1',
  clientKey: 'k-fixture',
}

const state = vi.hoisted(() => ({
  appListeners: new Map<string, (...args: unknown[]) => void>(),
  dialogLocale: undefined as (() => DesktopLocale) | undefined,
  beforeRead: vi.fn(async () => {}),
  userData: '',
  quit: vi.fn(),
  startHost: vi.fn().mockResolvedValue({ url: 'http://127.0.0.1:3080/', injections: [], authenticationCookie: 'dsh-desktop-session=fixture' }),
  stopHost: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  loadWorkspace: vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined),
  showWorkspace: vi.fn(),
  focusWorkspace: vi.fn(),
  moveTopWorkspace: vi.fn(),
  openDevTools: vi.fn(),
  openExternal: vi.fn(async () => {}),
  preference: 'zh' as string | null,
  themePreference: 'system',
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  listeners: new Map<string, (...args: unknown[]) => void>(),
  contents: undefined as { mainFrame: { url: string } } | undefined,
  windowOptions: undefined as BrowserWindowConstructorOptions | undefined,
  menu: vi.fn(),
  nativeTheme: { themeSource: 'system', shouldUseDarkColors: false, on: vi.fn(), removeListener: vi.fn() },
}))

vi.mock('../src/crash-report.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/crash-report.ts')>(),
  writeCrashReport: vi.fn(async () => undefined),
  pruneCrashReports: vi.fn(async () => {}),
}))
vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    name: 'Harness',
    requestSingleInstanceLock: () => true,
    setAsDefaultProtocolClient: vi.fn(),
    whenReady: () => Promise.resolve(),
    getLocale: () => 'en',
    getVersion: () => '1.0.0',
    setAboutPanelOptions: vi.fn(),
    getAppPath: () => '/development-app',
    getPath: (name: string) => name === 'userData' ? state.userData : join(state.userData, `desktop-${name}`),
    setAppLogsPath: vi.fn(),
    isHardwareAccelerationEnabled: () => true,
    getGPUFeatureStatus: () => ({ gpu_compositing: 'enabled' }),
    getPreferredSystemLanguages: () => ['en-US'],
    on: (name: string, callback: (...args: unknown[]) => void) => { state.appListeners.set(name, callback) },
    quit: state.quit,
    exit: vi.fn(),
  },
  shell: { openExternal: state.openExternal },
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  BrowserWindow: class {
    constructor(options: BrowserWindowConstructorOptions) { state.windowOptions = options }
    private ready: (() => void) | undefined
    webContents = {
      mainFrame: { url: 'dsh-app://app/' },
      getZoomFactor: () => 1,
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      send: vi.fn(),
      openDevTools: state.openDevTools,
    }
    static getAllWindows() { return [] }
    once(name: string, callback: () => void) { if (name === 'ready-to-show') this.ready = callback; return this }
    on() { return this }
    isDestroyed() { return false }
    isMinimized() { return false }
    restore = vi.fn()
    focus = state.focusWorkspace
    moveTop = state.moveTopWorkspace
    hide = vi.fn()
    setBackgroundColor = vi.fn()
    show = state.showWorkspace
    async loadURL(url: string) { state.contents = this.webContents; await state.loadWorkspace(url); this.ready?.() }
  },
  nativeTheme: state.nativeTheme,
  session: { defaultSession: {
    on: vi.fn(), cookies: {},
    setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(), webRequest: { onBeforeSendHeaders: vi.fn() },
  } },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  ipcMain: {
    handle: (name: string, callback: (...args: unknown[]) => unknown) => { state.handlers.set(name, callback) },
    on: (name: string, callback: (...args: unknown[]) => void) => { state.listeners.set(name, callback) },
  },
  dialog: { showErrorBox: vi.fn(), showMessageBox: vi.fn() },
  Menu: { buildFromTemplate: state.menu, setApplicationMenu: vi.fn() },
  nativeImage: { createFromPath: (path: string) => ({ path }) },
}))
// The Windows tray relabels through Menu as well; keep the menu call counts below platform-neutral.
vi.mock('../src/tray.ts', () => ({ DesktopTray: class { relabel() {} dispose() {} } }))

vi.mock('../src/paths.ts', () => ({ resolveDesktopPaths: () => ({ profile: '/profile' }) }))
vi.mock('../src/settings.ts', () => ({ readDesktopSettings: () => ({ updates: { allowTestAuthPopupWindow: false } }) }))
vi.mock('../src/login-shell-environment.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/login-shell-environment.ts')>(),
  readDesktopLoginShellEnvironment: async (base: NodeJS.ProcessEnv) => ({ environment: base, failures: [] }),
}))
vi.mock('../src/project-manager.ts', () => ({ DesktopProjectManager: class {
  applyRelease = vi.fn(async () => {})
  canRecoverProfile = vi.fn(() => true)
} }))
vi.mock('../src/host-process.ts', () => ({
  DesktopHostProcess: class {
    start = state.startHost
    stop = state.stopHost
  },
}))
vi.mock('../src/welcome-backend.ts', () => ({
  connectDesktopWelcome: () => ({
    analyticsEnabled: async () => false,
    report: vi.fn(async () => {}),
    readLocalePreference: async () => {
      await state.beforeRead()
      return state.preference
    },
    read: async () => {
      await state.beforeRead()
      return {
        loggedIn: false,
        hasApiKey: false,
        writable: true,
        localePreference: state.preference,
        themePreference: state.themePreference,
      }
    },
    save: async () => ({ ok: true }),
    account: { watch: () => () => {}, state: async () => ({ status: 'signed-out', attempt: null }) },
  }),
}))
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  readFile: vi.fn(async () => '{}'),
}))
vi.mock('../src/update-dialog.ts', () => ({ DesktopUpdateDialog: class {
  constructor(_preload: string, locale: () => DesktopLocale) { state.dialogLocale = locale }
  dispose() {}
} }))
vi.mock('../src/update-coordinator.ts', () => ({ DesktopUpdateCoordinator: class {
  state = { phase: 'idle' }
  revision = 0
  check = vi.fn(async () => this.state)
  dispose = vi.fn()
} }))

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function prepareStartup(updated: boolean): void {
  vi.resetModules()
  vi.clearAllMocks()
  state.appListeners.clear()
  state.handlers.clear()
  state.listeners.clear()
  state.preference = 'zh'
  state.userData = mkdtempSync(join(tmpdir(), 'dsh-welcome-startup-'))
  const userData = state.userData
  onTestFinished(() => { rmSync(userData, { recursive: true, force: true }) })
  mkdirSync(join(userData, 'desktop'), { recursive: true })
  const enterprisePath = join(userData, 'enterprise.dev.json')
  writeFileSync(enterprisePath, JSON.stringify(enterpriseConfig))
  if (updated) vi.stubGlobal('process', { ...process, platform: 'win32', argv: ['desktop', '--updated'] })
  vi.useFakeTimers()
  vi.stubEnv('DSH_CLIENT_VERSION', '1.2.3')
  vi.stubEnv('DSH_DESKTOP_ENTERPRISE_CONFIG', enterprisePath)
  vi.stubEnv('DSH_ENTERPRISE_DEPLOY_PATH', join(userData, 'deploy.yml'))
  vi.stubEnv('DSH_DESKTOP_DEV_PROJECT_DIR', '/development-profile')
  vi.stubEnv('DSH_DESKTOP_NODE_BINARY', '/runtime/node')
  vi.stubEnv('DSH_DESKTOP_PNPM_ENTRY', '/runtime/pnpm')
  vi.stubEnv('DSH_DESKTOP_DSH_DIR', '/runtime/dsh')
  vi.stubEnv('DSH_DESKTOP_PRIMARY_RUNTIME_DIR', '/runtime/primary-runtime')
  vi.stubEnv('DSH_DESKTOP_HOST_INSPECT_PORT', undefined)
  vi.stubEnv('DSH_DESKTOP_OPEN_DEVTOOLS', '0')
  vi.stubEnv('DSH_DESKTOP_MANDATORY_UPDATE_CONFIG', undefined)
  vi.stubEnv('DSH_DESKTOP_UPDATE_JOURNAL_DIR', undefined)
}

it.each([false, true])('opens the workspace after Host locale readiness without welcome windows (Windows update=%s)', async (updated) => {
  prepareStartup(updated)
  const reading = Promise.withResolvers<undefined>()
  state.beforeRead.mockReturnValueOnce(reading.promise)
  await import('../src/main.ts')
  try {
    await vi.waitFor(() => { expect(state.beforeRead).toHaveBeenCalledOnce() })
    state.appListeners.get('second-instance')!()
    state.appListeners.get('open-url')!({ preventDefault: vi.fn() }, 'dsh://open')
    expect(state.showWorkspace).not.toHaveBeenCalled()
    reading.resolve(undefined)
    await vi.waitFor(() => { expect(state.showWorkspace).toHaveBeenCalledOnce() })
  } finally {
    reading.resolve(undefined)
  }
  expect(state.startHost).toHaveBeenCalledOnce()
  expect(state.loadWorkspace).toHaveBeenCalledExactlyOnceWith('dsh-app://app/')
  expect(state.openExternal).not.toHaveBeenCalled()
  expect([...state.handlers.keys()].some(channel => channel.startsWith('dsh-welcome:'))).toBe(false)
  expect(state.handlers.has(DESKTOP_IPC.onboardingApiKey)).toBe(false)
  expect(state.windowOptions).toMatchObject({
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 18 }, vibrancy: 'sidebar' } : {}),
    webPreferences: { contextIsolation: true, sandbox: true },
  })
  expect(state.focusWorkspace).toHaveBeenCalledTimes(updated ? 1 : 0)
  expect(state.moveTopWorkspace).toHaveBeenCalledTimes(updated ? 1 : 0)
  expect(state.dialogLocale!().id).toBe('zh-CN')
  state.appListeners.get('second-instance')!()
  expect(state.showWorkspace).toHaveBeenCalledTimes(2)
  expect(state.stopHost).not.toHaveBeenCalled()
  expect(state.quit).not.toHaveBeenCalled()
})

it('syncs Host locale over workspace IPC, rejects foreign callers, and ignores DeepSeek OAuth callbacks', async () => {
  prepareStartup(false)
  await import('../src/main.ts')
  await vi.waitFor(() => { expect(state.showWorkspace).toHaveBeenCalledOnce() })

  const contents = state.contents as { mainFrame: { url: string }; send: ReturnType<typeof vi.fn> }
  const event = { sender: contents, senderFrame: contents.mainFrame }
  const bootstrap = state.handlers.get(DESKTOP_IPC.localeBootstrap)!
  expect(await bootstrap(event)).toEqual({ languages: ['en-US'], preference: 'zh' })
  await expect(bootstrap({ ...event, senderFrame: { url: 'dsh-app://shell/index.html' } })).rejects.toThrow('rejected locale request')

  state.preference = 'en'
  expect(await bootstrap(event)).toEqual({ languages: ['en-US'], preference: 'en' })
  const changed = state.listeners.get(DESKTOP_IPC.localeChanged)!
  const initialMenus = state.menu.mock.calls.length
  changed({ ...event, senderFrame: {} }, 'en')
  changed(event, 42)
  expect(state.menu).toHaveBeenCalledTimes(initialMenus)
  changed(event, 'en')
  expect(state.dialogLocale!().id).toBe('en')
  expect(state.menu).toHaveBeenCalledTimes(initialMenus + 1)

  state.showWorkspace.mockClear()
  state.focusWorkspace.mockClear()
  const oauthPreventDefault = vi.fn()
  state.appListeners.get('open-url')!({ preventDefault: oauthPreventDefault }, 'dsh://auth/callback?code=oauth&state=1')
  expect(oauthPreventDefault).toHaveBeenCalledOnce()
  expect(state.showWorkspace).not.toHaveBeenCalled()
  expect(state.focusWorkspace).not.toHaveBeenCalled()
  expect(state.openExternal).not.toHaveBeenCalled()

  const openPreventDefault = vi.fn()
  state.appListeners.get('open-url')!({ preventDefault: openPreventDefault }, 'dsh://open')
  expect(openPreventDefault).toHaveBeenCalledOnce()
  expect(state.showWorkspace).toHaveBeenCalledOnce()
  expect(state.focusWorkspace).toHaveBeenCalledOnce()
})
