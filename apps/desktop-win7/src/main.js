'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  session,
  shell,
} = require('electron');

const { createElectronCertVerifyProc } = require('./cert-verifier');
const {
  detectPortableMode,
  loadRuntimeConfig,
  parseAndValidateServerUrl,
  UserPreferencesStore,
} = require('./config-loader');
const {
  isAllowedNavigationUrl,
  isTrustedLocalFileUrl,
  isTrustedLoginIpcEvent,
  maskLocalPaths,
  toRendererUpdaterSnapshot,
} = require('./security-guards');
const { EnterpriseApiClient } = require('./api-client');
const { SessionManager } = require('./session-manager');
const { LocalLlmTunnelClient } = require('./local-llm-tunnel');
const { buildCookieRemovalUrl } = require('./cookie-utils');
const { UpdateManager } = require('./update-manager');
const { createWindowCloseController } = require('./close-choice');

const APP_TITLE = '机载Harness办公助手';
const LOGIN_HTML_PATH = path.join(__dirname, 'renderer', 'login.html');
const LOGIN_FILE_URL = pathToFileURL(LOGIN_HTML_PATH).href;
const UPDATER_HTML_PATH = path.join(__dirname, 'renderer', 'updater.html');
const UPDATER_FILE_URL = pathToFileURL(UPDATER_HTML_PATH).href;
const PRELOAD_PATH = path.join(__dirname, 'preload.js');
const PRELOAD_UPDATER_PATH = path.join(__dirname, 'preload-updater.js');

// 1. Portable mode detection MUST happen before app.whenReady()
const portableInfo = detectPortableMode(process.execPath);
if (portableInfo.isPortable && portableInfo.userDataDir) {
  fs.mkdirSync(portableInfo.userDataDir, { recursive: true });
  app.setPath('userData', portableInfo.userDataDir);
}

// 2. Single instance lock
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  let mainWindow = null;
  let tray = null;
  let isQuitting = false;
  let isSessionEnding = false;
  let activeCloseChoiceController = null;
  let quitCleanupDone = false;
  let quitCleanupRunning = false;
  let pendingLoginNotice = '';
  let runtimeConfig = null;
  let preferencesStore = null;
  let apiClient = null;
  let sessionManager = null;
  let localLlmTunnel = null;
  let updaterManager = null;
  let updaterWindow = null;
  let lastTrayUpdaterLabel = '';

  function syncLocalLlmTunnelSession() {
    if (!localLlmTunnel) return;
    localLlmTunnel.syncSession().catch((err) => {
      console.warn('[win7-tunnel] Session sync failed:', err && err.message ? err.message : err);
    });
  }

  function initLocalLlmTunnel() {
    localLlmTunnel = new LocalLlmTunnelClient({
      getServerUrl: () => getRuntimeConfig().serverUrl,
      getCookie: async () => {
        try {
          const serverUrl = getRuntimeConfig().serverUrl;
          const cookies = await session.defaultSession.cookies.get({
            url: new URL('/app/', serverUrl).toString(),
            name: 'dsh_hosted_session',
          });
          const first = cookies && cookies.length > 0 ? cookies[0] : null;
          return first && typeof first.value === 'string' ? first.value : '';
        } catch (_) {
          return '';
        }
      },
      getCaPem: () => getRuntimeConfig().caPem,
      preferencesStore,
      authorizeTargetOrigin: async ({ origin, url, tlsInsecureSkipVerify, isLoopback }) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.focus();
        }
        const parentWindow = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
        const loopbackNotice = isLoopback ? '【注意：目标为您的本机回环服务】' : '';
        const warningDetail = (tlsInsecureSkipVerify
          ? [
              ...(loopbackNotice ? [loopbackNotice] : []),
              `目标地址：${origin}`,
              `请求地址：${url}`,
              '',
              '风险提示：本次请求将跳过 TLS 证书校验，可能被中间人窃听或篡改。',
              '仅在您确认该地址属于单位自建的可信本机/内网模型服务时选择允许。',
            ]
          : [
              ...(loopbackNotice ? [loopbackNotice] : []),
              `目标地址：${origin}`,
              `请求地址：${url}`,
              '',
              '安全提示：允许后，企业工作区可通过您的电脑连接该本机/内网模型服务。',
              '请确认该地址属于单位自建且可信的模型服务，切勿在不明来源时允许。',
            ]).join('\n');
        const dialogOptions = {
          type: 'warning',
          title: `${loopbackNotice}本机/内网模型连接授权确认`,
          message: isLoopback
            ? `${loopbackNotice}企业工作区请求通过您的电脑连接以下本机回环模型服务${tlsInsecureSkipVerify ? '（且跳过 TLS 证书校验）' : ''}`
            : (tlsInsecureSkipVerify
              ? '企业工作区请求连接以下模型服务（且跳过 TLS 证书校验）'
              : '企业工作区请求通过您的电脑连接以下本机/内网模型服务'),
          detail: warningDetail,
          buttons: ['拒绝连接', '允许并记住此地址'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        };
        try {
          const result = await (parentWindow
            ? dialog.showMessageBox(parentWindow, dialogOptions)
            : dialog.showMessageBox(dialogOptions));
          return { allowed: Boolean(result && result.response === 1) };
        } catch (_) {
          return { allowed: false };
        }
      },
      logger: {
        info: (message) => console.info(message),
        warn: (message) => console.warn(message),
      },
    });
  }

  function resolveEmbeddedResourceDir() {
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'enterprise');
    }
    return path.join(__dirname, '..', 'resources');
  }

  function resolveAssetPath(filename) {
    const candidates = app.isPackaged
      ? [
          path.join(process.resourcesPath, 'assets', filename),
          path.join(__dirname, '..', 'build', filename),
        ]
      : [
          path.join(__dirname, '..', 'build', filename),
          path.join(__dirname, '..', '..', 'desktop', 'resources', filename),
        ];

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return '';
  }

  function refreshRuntimeConfig(userServerUrlOverride) {
    const prefs = preferencesStore ? preferencesStore.load() : {};
    const override =
      typeof userServerUrlOverride === 'string'
        ? userServerUrlOverride
        : prefs.serverUrlOverride || '';

    runtimeConfig = loadRuntimeConfig({
      embeddedResourceDir: resolveEmbeddedResourceDir(),
      execDir: app.isPackaged ? path.dirname(process.execPath) : path.join(__dirname, '..'),
      userServerUrlOverride: override,
      env: process.env,
    });
    return runtimeConfig;
  }

  function getRuntimeConfig() {
    if (!runtimeConfig) {
      refreshRuntimeConfig();
    }
    return runtimeConfig;
  }

  function showAndFocusMainWindow() {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createMainWindow();
      return;
    }
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.show();
    mainWindow.focus();
  }

  function loadLoginView(noticeMessage = '') {
    pendingLoginNotice = noticeMessage || '';
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.loadFile(LOGIN_HTML_PATH).catch((err) => {
      console.error('[win7-client] Failed to load login view:', err);
    });
  }

  function getUpdaterMenuLabel() {
    const snapshot = updaterManager ? updaterManager.getSnapshot() : null;
    if (
      snapshot
      && snapshot.release
      && ['available', 'downloading', 'verifying', 'ready'].includes(snapshot.state)
    ) {
      const prefix = snapshot.state === 'ready' ? '已就绪' : '发现新版本';
      return `检查更新（${prefix} v${snapshot.release.displayVersion || snapshot.release.appVersion}）…`;
    }
    return '检查更新…';
  }

  function showAboutDialog() {
    const detail = [
      `版本 v${app.getVersion()}`,
      '',
      'Windows 7 SP1 专版企业智能工作台桌面客户端，内置企业私有根证书与严格双向信任校验，',
      '支持安全接入企业工作区、自动维护托管会话与绿色便携运行。',
    ].join('\n');
    Promise.resolve(
      dialog.showMessageBox(mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined, {
        type: 'info',
        title: '关于 机载Harness办公助手',
        message: APP_TITLE,
        detail,
        buttons: ['确定'],
        noLink: true,
      }),
    ).catch(() => {});
  }

  function isMainWindowShowingLocalLogin() {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    try {
      return isTrustedLocalFileUrl(mainWindow.webContents.getURL(), LOGIN_FILE_URL);
    } catch (_) {
      return false;
    }
  }

  function broadcastUpdaterState(snapshot) {
    const safeSnapshot = toRendererUpdaterSnapshot(snapshot);
    const nextUpdaterLabel = getUpdaterMenuLabel();
    if (nextUpdaterLabel !== lastTrayUpdaterLabel) {
      updateTrayMenu();
    }
    if (updaterWindow && !updaterWindow.isDestroyed()) {
      updaterWindow.webContents.send('win7:updater-state', safeSnapshot);
    }
    if (isMainWindowShowingLocalLogin()) {
      mainWindow.webContents.send('win7:updater-state', safeSnapshot);
    }
  }

  function openUpdaterWindow(check) {
    if (updaterWindow && !updaterWindow.isDestroyed()) {
      if (updaterWindow.isMinimized()) updaterWindow.restore();
      updaterWindow.show();
      updaterWindow.focus();
      if (check && updaterManager) {
        updaterManager.check({ silent: false }).catch(() => {});
      }
      return;
    }
    const windowIconPath = resolveAssetPath('icon.ico') || resolveAssetPath('tray-windows.ico');
    updaterWindow = new BrowserWindow({
      width: 480,
      height: 340,
      resizable: false,
      maximizable: false,
      title: `客户端更新 - ${APP_TITLE}`,
      icon: windowIconPath || undefined,
      backgroundColor: '#f1f5f9',
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: PRELOAD_UPDATER_PATH,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
        devTools: !app.isPackaged,
      },
    });

    updaterWindow.webContents.on('will-navigate', (event) => {
      event.preventDefault();
    });
    updaterWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    updaterWindow.once('ready-to-show', () => {
      if (updaterWindow && !updaterWindow.isDestroyed()) {
        updaterWindow.show();
      }
    });
    updaterWindow.on('closed', () => {
      updaterWindow = null;
    });
    updaterWindow.loadFile(UPDATER_HTML_PATH).catch((err) => {
      console.error('[win7-updater] Failed to load updater view:', err);
    });

    if (check && updaterManager) {
      updaterManager.check({ silent: false }).catch(() => {});
    }
  }

  function updateTrayMenu() {
    if (!tray) return;
    const state = sessionManager ? sessionManager.getPublicState() : { authenticated: false };
    const statusLabel = state.authenticated
      ? `当前账号：${state.username || state.userId || '已登录'}`
      : '当前状态：未登录';
    const updaterLabel = getUpdaterMenuLabel();
    lastTrayUpdaterLabel = updaterLabel;

    const menu = Menu.buildFromTemplate([
      { label: statusLabel, enabled: false },
      { type: 'separator' },
      {
        label: '打开主窗口',
        click: () => showAndFocusMainWindow(),
      },
      {
        label: updaterLabel,
        click: () => openUpdaterWindow(true),
      },
      {
        label: '关于 机载Harness办公助手',
        click: () => showAboutDialog(),
      },
      {
        label: '重置自定义模型连接授权',
        click: () => {
          let serverOrigin = '';
          try {
            serverOrigin = new URL(getRuntimeConfig().serverUrl).origin;
          } catch (_) {
            serverOrigin = '';
          }
          if (preferencesStore) {
            try {
              preferencesStore.clearTrustedTunnelOrigins(serverOrigin);
            } catch (_) {
              // Best-effort reset of persisted trusted tunnel origins
            }
          }
          if (localLlmTunnel && typeof localLlmTunnel.resetAuthorizationState === 'function') {
            try {
              localLlmTunnel.resetAuthorizationState(serverOrigin);
            } catch (_) {
              // Best-effort reset of in-memory deny cooldowns
            }
          }
          Promise.resolve(dialog.showMessageBox(
            mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
            {
              type: 'info',
              title: '自定义模型连接授权',
              message: '已重置自定义模型连接授权',
              detail: '已清除当前企业服务器的本机/内网模型连接授权记录，后续连接将重新向您确认。',
              buttons: ['确定'],
              noLink: true,
            },
          )).catch(() => {});
        },
      },
      {
        label: '切换账号 / 退出登录',
        enabled: state.authenticated,
        click: () => {
          if (sessionManager) {
            sessionManager.logout().finally(() => {
              showAndFocusMainWindow();
              updateTrayMenu();
            });
          }
        },
      },
      { type: 'separator' },
      {
        label: '退出程序',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);

    tray.setContextMenu(menu);
  }

  function createTray() {
    try {
      const iconPath = resolveAssetPath('tray-windows.ico') || resolveAssetPath('icon.ico');
      const icon = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
      tray = new Tray(icon);
      tray.setToolTip(APP_TITLE);
      tray.on('double-click', () => showAndFocusMainWindow());
      tray.on('click', () => showAndFocusMainWindow());
      updateTrayMenu();
    } catch (err) {
      tray = null;
      console.warn('[win7-tray] Tray unavailable, falling back to taskbar minimize:', err && err.message ? err.message : err);
    }
  }

  function attachContextMenu(webContents) {
    webContents.on('context-menu', (_event, params) => {
      const template = [];
      if (params.isEditable) {
        template.push(
          { label: '撤销', role: 'undo', enabled: params.editFlags.canUndo },
          { label: '重做', role: 'redo', enabled: params.editFlags.canRedo },
          { type: 'separator' },
          { label: '剪切', role: 'cut', enabled: params.editFlags.canCut },
          { label: '复制', role: 'copy', enabled: params.editFlags.canCopy },
          { label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste },
          { type: 'separator' },
          { label: '全选', role: 'selectAll', enabled: params.editFlags.canSelectAll },
        );
      } else if (params.selectionText && params.selectionText.trim().length > 0) {
        template.push(
          { label: '复制', role: 'copy' },
          { label: '全选', role: 'selectAll' },
        );
      } else {
        template.push(
          { label: '重新加载页面', click: () => webContents.reload() },
          { label: '全选', role: 'selectAll' },
        );
      }

      template.push(
        { type: 'separator' },
        { label: '检查更新…', click: () => openUpdaterWindow(true) },
      );
      if (template.length > 0) {
        Menu.buildFromTemplate(template).popup({ window: mainWindow || undefined });
      }
    });
  }

  function configureSessionSecurityAndHandlers() {
    const defaultSession = session.defaultSession;

    // Strict X509 verification against embedded CA (target hosts only; -3 for non-target hosts)
    defaultSession.setCertificateVerifyProc(
      createElectronCertVerifyProc({
        getTargetHostnames: () => getRuntimeConfig().targetHostnames,
        getCaPem: () => getRuntimeConfig().caPem,
        logger: (message, meta) => {
          console.warn(`[win7-cert] ${message}`, meta || '');
        },
      }),
    );

    // Record the token generation and start time when each request starts so late 401s
    // from an older token can be distinguished from a real refresh loop.
    const requestTokenGenerations = new Map();
    defaultSession.webRequest.onBeforeRequest((details, callback) => {
      if (sessionManager && typeof sessionManager.getCurrentTokenGeneration === 'function') {
        if (requestTokenGenerations.size >= 2048) {
          const oldestKey = requestTokenGenerations.keys().next().value;
          requestTokenGenerations.delete(oldestKey);
        }
        requestTokenGenerations.set(details.id, {
          tokenGeneration: sessionManager.getCurrentTokenGeneration(),
          startedAt: Date.now(),
        });
      }
      callback({});
    });

    // Watch /app/ and /app/api/ for 401 responses -> single-flight refresh
    defaultSession.webRequest.onCompleted((details) => {
      if (!sessionManager) return;
      const requestContext = requestTokenGenerations.get(details.id);
      requestTokenGenerations.delete(details.id);
      if (
        sessionManager.isHostedAppUnauthorized({
          url: details.url,
          statusCode: details.statusCode,
          responseHeaders: details.responseHeaders,
        })
      ) {
        sessionManager.handleUnauthorized({
          requestStartedAt: requestContext ? requestContext.startedAt : undefined,
          tokenGeneration: requestContext ? requestContext.tokenGeneration : undefined,
        }).catch((err) => {
          console.error('[win7-session] Unauthorized recovery failed:', err);
        });
      }
    });

    // Re-sync the local model tunnel whenever the hosted session cookie changes.
    defaultSession.cookies.on('changed', (_event, cookie) => {
      if (!cookie || cookie.name !== 'dsh_hosted_session') return;
      setImmediate(() => { syncLocalLlmTunnelSession(); });
    });

    // Native Save-As dialog for file downloads
    defaultSession.on('will-download', (_event, item) => {
      const defaultPath = path.join(app.getPath('downloads'), item.getFilename());
      const savePath = dialog.showSaveDialogSync(mainWindow || undefined, {
        title: '保存文件',
        defaultPath,
      });
      if (!savePath) {
        item.cancel();
        return;
      }
      item.setSavePath(savePath);
    });
  }

  function createMainWindow() {
    const windowIconPath = resolveAssetPath('icon.ico') || resolveAssetPath('tray-windows.ico');
    mainWindow = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 960,
      minHeight: 640,
      title: APP_TITLE,
      icon: windowIconPath || undefined,
      backgroundColor: '#0b1628',
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: PRELOAD_PATH,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
        devTools: !app.isPackaged,
      },
    });

    const win = mainWindow;
    const controller = createWindowCloseController({
      isQuitting: () => isQuitting,
      isSessionEnding: () => isSessionEnding,
      isInstallerQuitting: () => Boolean(updaterManager && updaterManager.getSnapshot().installerLaunched),
      isWindowDestroyed: () => !win || win.isDestroyed(),
      isWindowMinimized: () => !win.isDestroyed() && win.isMinimized(),
      hasTray: () => Boolean(tray && !tray.isDestroyed()),
      showMessageBox: (options) => dialog.showMessageBox(win, options),
      focusWindow: () => showAndFocusMainWindow(),
      hideWindow: () => { if (win && !win.isDestroyed()) win.hide(); },
      minimizeWindow: () => { if (win && !win.isDestroyed()) win.minimize(); },
      quitApp: () => { isQuitting = true; app.quit(); },
      reportError: (err) => { console.error('[win7-close-choice] Dialog failed:', err && err.message ? err.message : err); },
    });
    activeCloseChoiceController = controller;
    win.on('session-end', () => { isSessionEnding = true; });
    win.on('close', (event) => { controller.handleClose(event); });

    Menu.setApplicationMenu(null);
    attachContextMenu(mainWindow.webContents);

    // Restrict top-level navigations and redirects strictly to local login or enterprise /app*
    const enforceAllowedNavigation = (event, targetUrl) => {
      const serverOrigin = new URL(getRuntimeConfig().serverUrl).origin;
      if (!isAllowedNavigationUrl(targetUrl, { loginFileUrl: LOGIN_FILE_URL, serverOrigin })) {
        console.warn('[win7-security] Blocked disallowed navigation/redirect:', targetUrl);
        event.preventDefault();
      }
    };
    mainWindow.webContents.on('will-navigate', enforceAllowedNavigation);
    mainWindow.webContents.on('will-redirect', enforceAllowedNavigation);
    mainWindow.webContents.on('did-navigate', () => {
      syncLocalLlmTunnelSession();
    });

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const parsed = new URL(url);
        const serverOrigin = new URL(getRuntimeConfig().serverUrl).origin;
        if (parsed.origin === serverOrigin && parsed.pathname.startsWith('/app')) {
          mainWindow.loadURL(url).catch(() => {});
          return { action: 'deny' };
        }
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          shell.openExternal(url).catch(() => {});
        }
      } catch (_) {
        // Ignore malformed external URLs
      }
      return { action: 'deny' };
    });

    mainWindow.once('ready-to-show', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show();
      }
    });

    win.on('closed', () => {
      controller.dispose();
      if (activeCloseChoiceController === controller) activeCloseChoiceController = null;
      if (mainWindow === win) mainWindow = null;
    });

    loadLoginView();
  }

  function assertTrustedLoginIpc(event) {
    if (!isTrustedLoginIpcEvent(event, LOGIN_FILE_URL)) {
      throw new Error('拒绝来自非内置登录页或子框架的受限 IPC 调用');
    }
  }

  function assertTrustedUpdateIpc(event) {
    if (
      !isTrustedLoginIpcEvent(event, LOGIN_FILE_URL)
      && !isTrustedLoginIpcEvent(event, UPDATER_FILE_URL)
    ) {
      throw new Error('拒绝来自非内置页面或子框架的更新控制 IPC 调用');
    }
  }

  function registerUpdaterIpcHandlers() {
    ipcMain.handle('win7:updater-get-state', async (event) => {
      assertTrustedUpdateIpc(event);
      return updaterManager ? toRendererUpdaterSnapshot(updaterManager.getSnapshot()) : null;
    });

    ipcMain.handle('win7:updater-check', async (event, payload) => {
      assertTrustedUpdateIpc(event);
      if (!updaterManager) throw new Error('更新管理器尚未初始化');
      const silent = Boolean(payload && payload.silent);
      return toRendererUpdaterSnapshot(await updaterManager.check({ silent }));
    });

    ipcMain.handle('win7:updater-download', async (event) => {
      assertTrustedUpdateIpc(event);
      if (!updaterManager) throw new Error('更新管理器尚未初始化');
      return toRendererUpdaterSnapshot(await updaterManager.download());
    });

    ipcMain.handle('win7:updater-cancel-download', async (event) => {
      assertTrustedUpdateIpc(event);
      if (!updaterManager) return { cancelled: false };
      return { cancelled: updaterManager.cancelDownload() };
    });

    ipcMain.handle('win7:updater-install', async (event) => {
      assertTrustedUpdateIpc(event);
      if (!updaterManager) return { ok: false, error: maskLocalPaths('更新管理器尚未初始化') };
      try {
        const snapshot = await updaterManager.install();
        return { ok: true, snapshot: toRendererUpdaterSnapshot(snapshot) };
      } catch (err) {
        return {
          ok: false,
          error: maskLocalPaths((err && err.message) || '安装更新失败'),
          snapshot: toRendererUpdaterSnapshot(updaterManager.getSnapshot()),
        };
      }
    });

    ipcMain.handle('win7:updater-open-package-dir', async (event) => {
      assertTrustedUpdateIpc(event);
      if (!updaterManager) return { ok: false };
      return updaterManager.openUpdatePackageDir();
    });

    ipcMain.handle('win7:updater-open-window', async (event, payload) => {
      assertTrustedUpdateIpc(event);
      openUpdaterWindow(Boolean(payload && payload.check));
      return { ok: true };
    });

    ipcMain.handle('win7:updater-close', async (event) => {
      assertTrustedUpdateIpc(event);
      const senderWindow = BrowserWindow.fromWebContents(event.sender);
      if (senderWindow && !senderWindow.isDestroyed()) {
        senderWindow.close();
      }
      return { ok: true };
    });
  }

  function registerIpcHandlers() {
    ipcMain.handle('win7:get-bootstrap', async (event) => {
      assertTrustedLoginIpc(event);
      const cfg = getRuntimeConfig();
      const prefs = preferencesStore.load();
      const logoPath = resolveAssetPath('logo.png');
      let logoDataUrl = '';
      if (logoPath) {
        try {
          const b64 = fs.readFileSync(logoPath).toString('base64');
          logoDataUrl = `data:image/png;base64,${b64}`;
        } catch (_) {
          logoDataUrl = '';
        }
      }
      const notice = pendingLoginNotice;
      pendingLoginNotice = '';

      return {
        appVersion: app.getVersion(),
        electronVersion: process.versions.electron,
        serverUrl: cfg.serverUrl,
        hasEmbeddedCa: cfg.hasEmbeddedCa,
        hasClientKey: cfg.hasClientKey,
        isPortable: portableInfo.isPortable,
        rememberUsername: prefs.rememberUsername,
        username: prefs.username,
        companyId: prefs.companyId,
        logoDataUrl,
        notice,
      };
    });

    ipcMain.handle('win7:update-server-url', async (event, rawServerUrl) => {
      assertTrustedLoginIpc(event);
      const checked = parseAndValidateServerUrl(rawServerUrl, process.env);
      if (!checked.ok) {
        return {
          ok: false,
          error: checked.error,
          serverUrl: getRuntimeConfig().serverUrl,
        };
      }
      preferencesStore.save({ serverUrlOverride: checked.origin });
      const cfg = refreshRuntimeConfig(checked.origin);
      syncLocalLlmTunnelSession();
      return {
        ok: true,
        serverUrl: cfg.serverUrl,
        hasEmbeddedCa: cfg.hasEmbeddedCa,
        hasClientKey: cfg.hasClientKey,
      };
    });

    ipcMain.handle('win7:fetch-companies', async (event, payload) => {
      assertTrustedLoginIpc(event);
      if (payload && typeof payload.serverUrl === 'string' && payload.serverUrl.trim()) {
        const checked = parseAndValidateServerUrl(payload.serverUrl, process.env);
        if (!checked.ok) {
          return {
            ok: false,
            companies: [],
            error: checked.error,
            serverUrl: getRuntimeConfig().serverUrl,
          };
        }
        preferencesStore.save({ serverUrlOverride: checked.origin });
        refreshRuntimeConfig(checked.origin);
        syncLocalLlmTunnelSession();
      }
      try {
        const companies = await apiClient.fetchCompanies();
        return { ok: true, companies, serverUrl: getRuntimeConfig().serverUrl };
      } catch (err) {
        return {
          ok: false,
          companies: [],
          error: (err && err.message) || '无法连接企业服务器，请检查网络或地址配置',
        };
      }
    });

    ipcMain.handle('win7:login', async (event, payload) => {
      assertTrustedLoginIpc(event);
      const username = payload && typeof payload.username === 'string' ? payload.username.trim() : '';
      const password = payload && typeof payload.password === 'string' ? payload.password : '';
      const companyId = payload && typeof payload.companyId === 'string' ? payload.companyId.trim() : '';
      const serverUrl = payload && typeof payload.serverUrl === 'string' ? payload.serverUrl.trim() : '';

      if (!username || !password) {
        return { ok: false, error: '请输入账号和密码' };
      }

      if (serverUrl) {
        const checked = parseAndValidateServerUrl(serverUrl, process.env);
        if (!checked.ok) {
          return { ok: false, error: checked.error };
        }
        preferencesStore.save({ serverUrlOverride: checked.origin });
        refreshRuntimeConfig(checked.origin);
      }

      try {
        const result = await sessionManager.login({ username, password, companyId });
        if (result && result.authenticated === false && result.reason === 'session_superseded') {
          return { ok: false, error: '登录会话已变更，请重新登录' };
        }
        if (result.mustChangePassword) {
          return {
            ok: true,
            mustChangePassword: true,
            username: result.username,
            passwordChangeReason: result.passwordChangeReason,
          };
        }
        updateTrayMenu();
        syncLocalLlmTunnelSession();
        if (mainWindow && !mainWindow.isDestroyed()) {
          await mainWindow.loadURL(result.appUrl);
        }
        return { ok: true, mustChangePassword: false, appUrl: result.appUrl };
      } catch (err) {
        return {
          ok: false,
          error: (err && err.message) || '登录失败，请检查账号密码或网络连接',
        };
      }
    });

    ipcMain.handle('win7:change-password', async (event, payload) => {
      assertTrustedLoginIpc(event);
      const oldPassword = payload && typeof payload.oldPassword === 'string' ? payload.oldPassword : '';
      const newPassword = payload && typeof payload.newPassword === 'string' ? payload.newPassword : '';

      if (!oldPassword || !newPassword) {
        return { ok: false, error: '请输入当前密码和新密码' };
      }
      if (oldPassword === newPassword) {
        return { ok: false, error: '新密码不能与初始密码相同' };
      }

      try {
        const result = await sessionManager.completePasswordChange({ oldPassword, newPassword });
        updateTrayMenu();
        syncLocalLlmTunnelSession();
        if (mainWindow && !mainWindow.isDestroyed()) {
          await mainWindow.loadURL(result.appUrl);
        }
        return { ok: true, appUrl: result.appUrl };
      } catch (err) {
        return {
          ok: false,
          error: (err && err.message) || '修改密码失败，请重试',
        };
      }
    });

    ipcMain.handle('win7:cancel-password-change', async (event) => {
      assertTrustedLoginIpc(event);
      sessionManager.cancelPasswordChange();
      return { ok: true };
    });

    registerUpdaterIpcHandlers();
  }

  app.on('second-instance', () => {
    showAndFocusMainWindow();
  });

  async function clearResidualHostedCookies() {
    try {
      const cookies = await session.defaultSession.cookies.get({ name: 'dsh_hosted_session' });
      if (Array.isArray(cookies)) {
        for (const cookie of cookies) {
          const url = buildCookieRemovalUrl(cookie, '');
          if (!url) continue;
          await session.defaultSession.cookies.remove(url, cookie.name);
        }
      }
      await session.defaultSession.cookies.flushStore().catch(() => {});
    } catch (_) {
      // Best-effort cleanup of residual cookies from previous crashes or forced exits
    }
  }

  app.on('before-quit', (event) => {
    if (quitCleanupDone) return;
    event.preventDefault();
    if (quitCleanupRunning) return;
    quitCleanupRunning = true;
    isQuitting = true;
    if (activeCloseChoiceController) activeCloseChoiceController.dispose();
    if (localLlmTunnel) {
      try {
        localLlmTunnel.stop();
      } catch (_) {
        // Ignore tunnel stop errors during shutdown
      }
    }

    const updaterSnapshot = updaterManager ? updaterManager.getSnapshot() : null;
    const skipLogoutForUpdate = Boolean(updaterSnapshot && updaterSnapshot.installerLaunched);

    const cleanup = async () => {
      try {
        if (!skipLogoutForUpdate) {
          const logoutPromise = sessionManager ? sessionManager.logout() : Promise.resolve();
          await Promise.race([
            logoutPromise,
            new Promise((resolve) => {
              const timer = setTimeout(resolve, 3000);
              if (timer && typeof timer.unref === 'function') timer.unref();
            }),
          ]);
        }
      } catch (_) {
        // Bounded logout must never block or crash quitting
      }
      try {
        await session.defaultSession.cookies.flushStore().catch(() => {});
      } catch (_) {
        // Best-effort cookie flush
      }
    };

    cleanup().finally(() => {
      quitCleanupDone = true;
      app.quit();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.whenReady().then(async () => {
    preferencesStore = new UserPreferencesStore(app.getPath('userData'));
    refreshRuntimeConfig();

    const cookieAdapter = {
      async setHostedCookie(cookie) {
        await session.defaultSession.cookies.set(cookie);
      },
      async clearHostedCookies(serverUrl) {
        try {
          const cookies = await session.defaultSession.cookies.get({ name: 'dsh_hosted_session' });
          for (const item of cookies) {
            const url = buildCookieRemovalUrl(item, serverUrl);
            if (!url) continue;
            await session.defaultSession.cookies.remove(url, item.name);
          }
        } catch (_) {
          // Best-effort cleanup
        }
      },
    };

    apiClient = new EnterpriseApiClient(() => getRuntimeConfig());
    sessionManager = new SessionManager({
      apiClient,
      cookieAdapter,
      getServerUrl: () => getRuntimeConfig().serverUrl,
      onSessionRefreshed: async (appUrl) => {
        updateTrayMenu();
        syncLocalLlmTunnelSession();
        if (mainWindow && !mainWindow.isDestroyed()) {
          const currentUrl = mainWindow.webContents.getURL();
          let isSameServerOrigin = false;
          try {
            isSameServerOrigin = new URL(currentUrl).origin === new URL(getRuntimeConfig().serverUrl).origin;
          } catch (_) {
            isSameServerOrigin = false;
          }
          if (isSameServerOrigin) {
            mainWindow.webContents.reload();
          } else {
            await mainWindow.loadURL(appUrl);
          }
        }
      },
      onRequireLogin: async (reason) => {
        updateTrayMenu();
        syncLocalLlmTunnelSession();
        const reasonMap = {
          logged_out: '已安全退出当前账号，请重新登录。',
          refresh_failed: '登录状态已过期，请重新输入密码登录。',
          refresh_loop_detected: '会话校验异常，请重新登录。',
          session_missing: '请先登录企业账号后访问工作区。',
        };
        loadLoginView(reasonMap[reason] || '');
      },
    });

    updaterManager = new UpdateManager({
      app,
      getRuntimeConfig: () => getRuntimeConfig(),
      portableInfo,
      appVersion: app.getVersion(),
      revision: 0,
      isQuitting: () => isQuitting,
      userDataDir: app.getPath('userData'),
      execDir: portableInfo.isPortable ? portableInfo.execDir : path.dirname(process.execPath),
      exeName: path.basename(process.execPath),
      shell,
      logger: {
        info: (message) => console.info(message),
        warn: (message) => console.warn(message),
        error: (message) => console.error(message),
      },
      onStateChange: (snapshot) => broadcastUpdaterState(snapshot),
    });
    updaterManager.startupCleanup().catch((err) => {
      console.warn('[win7-updater] Startup cleanup failed:', err && err.message ? err.message : err);
    });

    initLocalLlmTunnel();
    configureSessionSecurityAndHandlers();
    registerIpcHandlers();
    await clearResidualHostedCookies();
    createTray();
    createMainWindow();
    syncLocalLlmTunnelSession();
    setTimeout(() => {
      if (!updaterManager) return;
      updaterManager.check({ silent: true }).catch(() => {});
    }, 50);
  });
}
