import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { BrowserWindowConstructorOptions } from 'electron'
import { DESKTOP_IPC } from '../src/ipc.ts'
import { en, zh } from '../src/locale.ts'
import * as welcomeApi from '../src/welcome-api.ts'

const enterpriseConfig = {
  schema: 1,
  authBase: 'https://auth.intra.test/auth',
  gatewayBase: 'https://gw.intra.test/v1',
  clientKey: 'k-fixture',
}

const runtime = vi.hoisted(() => ({
  userData: '',
  appListeners: new Map<string, (...args: unknown[]) => void>(),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  listeners: new Map<string, (...args: unknown[]) => void>(),
  windows: [] as Array<{ options: BrowserWindowConstructorOptions; urls: string[]; webContents: { mainFrame: { url: string } } }>,
  menuTemplates: [] as Array<Array<{ label?: string; role?: string; submenu?: Array<{ label?: string; role?: string }> }>>,
  show: vi.fn(),
  focus: vi.fn(),
  openExternal: vi.fn(async () => {}),
  preference: 'zh' as string | null,
}))

vi.mock('../src/web-document.ts', () => ({
  serveWebDocument: vi.fn(),
  forwardWebRequest: vi.fn(),
  removeLegacyHostCookies: async () => {},
}))
vi.mock('../src/crash-report.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/crash-report.ts')>(),
  writeCrashReport: vi.fn(async () => undefined),
  pruneCrashReports: vi.fn(async () => {}),
}))
vi.mock('../src/paths.ts', () => ({ resolveDesktopPaths: () => ({ profile: '/profile' }) }))
vi.mock('../src/settings.ts', () => ({ readDesktopSettings: () => ({ updates: { allowTestAuthPopupWindow: false } }) }))
vi.mock('../src/login-shell-environment.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/login-shell-environment.ts')>(),
  readDesktopLoginShellEnvironment: async (base: NodeJS.ProcessEnv) => ({ environment: base, failures: [] }),
}))
vi.mock('../src/project-manager.ts', () => ({
  DesktopProjectManager: class {
    applyRelease = vi.fn(async () => {})
  },
}))
vi.mock('../src/host-process.ts', () => ({
  DesktopHostProcess: class {
    start = vi.fn().mockResolvedValue({ url: 'http://127.0.0.1:3080/', injections: [], authenticationCookie: 'dsh-desktop-session=fixture' })
    stop = vi.fn(async () => {})
  },
}))
vi.mock('../src/welcome-backend.ts', () => ({
  connectDesktopWelcome: () => ({
    analyticsEnabled: async () => false,
    readLocalePreference: async () => runtime.preference,
    read: async () => ({ loggedIn: false, hasApiKey: false, writable: true, localePreference: runtime.preference, themePreference: 'system' }),
    save: async () => ({ ok: true }),
    account: { watch: () => () => {}, state: async () => ({ status: 'signed-out', attempt: null }) },
  }),
}))
vi.mock('../src/tray.ts', () => ({ DesktopTray: class { relabel() {} dispose() {} } }))
vi.mock('../src/update-dialog.ts', () => ({ DesktopUpdateDialog: class { dispose() {} } }))
vi.mock('../src/update-coordinator.ts', () => ({
  DesktopUpdateCoordinator: class {
    state = { phase: 'idle' }
    revision = 0
    check = vi.fn(async () => this.state)
    dispose = vi.fn()
  },
}))
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  readFile: vi.fn(async () => '{}'),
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
    getPath: (name: string) => name === 'userData' ? runtime.userData : join(runtime.userData, `desktop-${name}`),
    setAppLogsPath: vi.fn(),
    isHardwareAccelerationEnabled: () => true,
    getGPUFeatureStatus: () => ({ gpu_compositing: 'enabled' }),
    getPreferredSystemLanguages: () => ['en-US'],
    on: (name: string, callback: (...args: unknown[]) => void) => { runtime.appListeners.set(name, callback) },
    quit: vi.fn(),
    exit: vi.fn(),
  },
  shell: { openExternal: runtime.openExternal },
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  BrowserWindow: class {
    readonly urls: string[] = []
    constructor(readonly options: BrowserWindowConstructorOptions) {
      runtime.windows.push({ options, urls: this.urls, webContents: this.webContents })
    }
    webContents = {
      mainFrame: { url: 'dsh-app://app/' },
      getZoomFactor: () => 1,
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      send: vi.fn(),
      openDevTools: vi.fn(),
    }
    static getAllWindows() { return [] }
    once() { return this }
    on() { return this }
    isDestroyed() { return false }
    isMinimized() { return false }
    restore = vi.fn()
    focus = runtime.focus
    moveTop = vi.fn()
    hide = vi.fn()
    setBackgroundColor = vi.fn()
    show = runtime.show
    async loadURL(url: string) { this.urls.push(url) }
  },
  net: { fetch: vi.fn() },
  nativeTheme: { themeSource: 'system', shouldUseDarkColors: false, on: vi.fn(), removeListener: vi.fn() },
  session: { defaultSession: {
    on: vi.fn(), cookies: {},
    setPermissionCheckHandler: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    webRequest: { onBeforeSendHeaders: vi.fn() },
  } },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  ipcMain: {
    handle: (name: string, callback: (...args: unknown[]) => unknown) => { runtime.handlers.set(name, callback) },
    on: (name: string, callback: (...args: unknown[]) => void) => { runtime.listeners.set(name, callback) },
  },
  dialog: { showErrorBox: vi.fn(), showMessageBox: vi.fn() },
  Menu: {
    buildFromTemplate: (template: Array<{ label?: string; role?: string; submenu?: Array<{ label?: string; role?: string }> }>) => {
      runtime.menuTemplates.push(template)
      return {
        template,
        popup: (options?: { callback?: () => void }) => { options?.callback?.() },
      }
    },
    setApplicationMenu: vi.fn(),
  },
  nativeImage: { createFromPath: (path: string) => ({ path }) },
}))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('desktop welcome window removal', () => {
  it('removes the standalone welcome window source, preload, and WELCOME_IPC exports', () => {
    expect(existsSync(join(import.meta.dirname, '../src/welcome-window.ts'))).toBe(false)
    expect(existsSync(join(import.meta.dirname, '../src/preload-welcome.ts'))).toBe(false)
    expect('WELCOME_IPC' in welcomeApi).toBe(false)
    for (const loggedIn of [false, true]) {
      for (const hasApiKey of [false, true]) {
        expect(welcomeApi.needsWelcome({ loggedIn, hasApiKey })).toBe(false)
      }
    }
  })

  it('opens only the main workspace window, syncs Host locale, and rejects unowned localeBootstrap callers', async () => {
    vi.resetModules()
    vi.clearAllMocks()
    runtime.appListeners.clear()
    runtime.handlers.clear()
    runtime.listeners.clear()
    runtime.windows.length = 0
    runtime.menuTemplates.length = 0
    runtime.preference = 'zh'
    runtime.userData = mkdtempSync(join(tmpdir(), 'dsh-welcome-window-'))
    const userData = runtime.userData
    onTestFinished(() => { rmSync(userData, { recursive: true, force: true }) })
    mkdirSync(join(userData, 'desktop'), { recursive: true })
    const enterprisePath = join(userData, 'enterprise.dev.json')
    writeFileSync(enterprisePath, JSON.stringify(enterpriseConfig))
    vi.stubEnv('DSH_CLIENT_VERSION', '1.2.3')
    vi.stubEnv('DSH_DESKTOP_ENTERPRISE_CONFIG', enterprisePath)
    vi.stubEnv('DSH_ENTERPRISE_DEPLOY_PATH', join(userData, 'deploy.yml'))
    vi.stubEnv('DSH_DESKTOP_PRIMARY_RUNTIME_DIR', '/runtime/primary-runtime')
    vi.stubEnv('DSH_DESKTOP_OPEN_DEVTOOLS', '0')

    await import('../src/main.ts')
    await vi.waitFor(() => { expect(runtime.show).toHaveBeenCalledOnce() })

    expect(runtime.windows).toHaveLength(1)
    expect(runtime.windows[0]!.urls).toEqual(['dsh-app://app/'])
    expect(runtime.windows[0]!.options).toMatchObject({
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true },
    })
    expect(runtime.openExternal).not.toHaveBeenCalled()
    expect([...runtime.handlers.keys()].filter(channel => channel.startsWith('dsh-welcome:'))).toEqual([])
    expect(runtime.handlers.has(DESKTOP_IPC.onboardingApiKey)).toBe(false)

    const ownWindow = runtime.windows[0]!
    const ownEvent = { sender: ownWindow.webContents, senderFrame: ownWindow.webContents.mainFrame }
    const bootstrap = runtime.handlers.get(DESKTOP_IPC.localeBootstrap)!
    await expect(bootstrap(ownEvent)).resolves.toEqual({ languages: ['en-US'], preference: 'zh' })
    await expect(bootstrap({ sender: {}, senderFrame: { url: 'dsh-app://shell/index.html' } }))
      .rejects.toThrow('rejected locale request')

    const readMenuLabels = async (): Promise<Array<string | undefined>> => {
      if (process.platform === 'win32' || process.platform === 'linux') {
        await runtime.handlers.get(DESKTOP_IPC.windowsMenu)!(ownEvent, 'application', 0, 0)
      }
      return runtime.menuTemplates.at(-1)!.flatMap(item => item.submenu ?? [item]).map(item => item.label)
    }

    expect(zh.aboutMenu).not.toBe(en.aboutMenu)
    expect(readFileSync(join(userData, 'desktop', 'locale-cache'), 'utf8')).toBe('zh-CN\n')
    expect(await readMenuLabels()).toContain(zh.aboutMenu)

    const menusBefore = runtime.menuTemplates.length
    runtime.listeners.get(DESKTOP_IPC.localeChanged)!(ownEvent, 'en')
    expect(readFileSync(join(userData, 'desktop', 'locale-cache'), 'utf8')).toBe('en\n')
    expect(runtime.menuTemplates.length).toBeGreaterThan(menusBefore)
    expect(await readMenuLabels()).toContain(en.aboutMenu)

    runtime.show.mockClear()
    runtime.focus.mockClear()
    const openUrl = runtime.appListeners.get('open-url')!
    const oauthPreventDefault = vi.fn()
    openUrl({ preventDefault: oauthPreventDefault }, 'dsh://auth/callback?code=oauth&state=1')
    expect(oauthPreventDefault).toHaveBeenCalledOnce()
    expect(runtime.show).not.toHaveBeenCalled()
    expect(runtime.focus).not.toHaveBeenCalled()

    const openPreventDefault = vi.fn()
    openUrl({ preventDefault: openPreventDefault }, 'dsh://open/')
    expect(openPreventDefault).toHaveBeenCalledOnce()
    expect(runtime.show).toHaveBeenCalledOnce()
    expect(runtime.focus).toHaveBeenCalledOnce()
  })
})
