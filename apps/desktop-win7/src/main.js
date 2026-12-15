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
  isTrustedLoginIpcEvent,
} = require('./security-guards');
const { EnterpriseApiClient } = require('./api-client');
const { SessionManager } = require('./session-manager');

const APP_TITLE = '机载Harness办公助手';
const LOGIN_HTML_PATH = path.join(__dirname, 'renderer', 'login.html');
const LOGIN_FILE_URL = pathToFileURL(LOGIN_HTML_PATH).href;
const PRELOAD_PATH = path.join(__dirname, 'preload.js');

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
  let pendingLoginNotice = '';
  let runtimeConfig = null;
  let preferencesStore = null;
  let apiClient = null;
  let sessionManager = null;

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

  function updateTrayMenu() {
    if (!tray) return;
    const state = sessionManager ? sessionManager.getPublicState() : { authenticated: false };
    const statusLabel = state.authenticated
      ? `当前账号：${state.username || state.userId || '已登录'}`
      : '当前状态：未登录';

    const menu = Menu.buildFromTemplate([
      { label: statusLabel, enabled: false },
      { type: 'separator' },
      {
        label: '打开主窗口',
        click: () => showAndFocusMainWindow(),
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
    const iconPath = resolveAssetPath('tray-windows.ico') || resolveAssetPath('icon.ico');
    const icon = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
    tray = new Tray(icon);
    tray.setToolTip(APP_TITLE);
    tray.on('double-click', () => showAndFocusMainWindow());
    tray.on('click', () => showAndFocusMainWindow());
    updateTrayMenu();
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

    // Watch /app/ and /app/api/ for 401 responses -> single-flight refresh
    defaultSession.webRequest.onCompleted((details) => {
      if (!sessionManager) return;
      if (
        sessionManager.isHostedAppUnauthorized({
          url: details.url,
          statusCode: details.statusCode,
          responseHeaders: details.responseHeaders,
        })
      ) {
        sessionManager.handleUnauthorized().catch((err) => {
          console.error('[win7-session] Unauthorized recovery failed:', err);
        });
      }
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
      },
    });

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

    mainWindow.on('close', (event) => {
      if (!isQuitting && tray) {
        event.preventDefault();
        mainWindow.hide();
      }
    });

    mainWindow.on('closed', () => {
      mainWindow = null;
    });

    loadLoginView();
  }

  function assertTrustedLoginIpc(event) {
    if (!isTrustedLoginIpcEvent(event, LOGIN_FILE_URL)) {
      throw new Error('拒绝来自非内置登录页或子框架的受限 IPC 调用');
    }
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
      const rememberUsername = Boolean(payload && payload.rememberUsername);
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

      // Persist only non-sensitive convenience fields (never password)
      preferencesStore.save({
        rememberUsername,
        username: rememberUsername ? username : '',
        companyId,
      });

      try {
        const result = await sessionManager.login({ username, password, companyId });
        if (result.mustChangePassword) {
          return {
            ok: true,
            mustChangePassword: true,
            username: result.username,
          };
        }
        updateTrayMenu();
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
  }

  app.on('second-instance', () => {
    showAndFocusMainWindow();
  });

  app.on('before-quit', () => {
    isQuitting = true;
  });

  app.on('window-all-closed', () => {
    if (isQuitting) {
      app.quit();
    }
  });

  app.whenReady().then(() => {
    preferencesStore = new UserPreferencesStore(app.getPath('userData'));
    refreshRuntimeConfig();

    const cookieAdapter = {
      async setHostedCookie(cookie) {
        await session.defaultSession.cookies.set(cookie);
      },
      async clearHostedCookies(serverUrl) {
        try {
          const cookies = await session.defaultSession.cookies.get({
            url: serverUrl,
            name: 'dsh_hosted_session',
          });
          for (const item of cookies) {
            await session.defaultSession.cookies.remove(serverUrl, item.name);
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
        if (mainWindow && !mainWindow.isDestroyed()) {
          const currentUrl = mainWindow.webContents.getURL();
          if (currentUrl && currentUrl.startsWith(getRuntimeConfig().serverUrl)) {
            mainWindow.webContents.reload();
          } else {
            await mainWindow.loadURL(appUrl);
          }
        }
      },
      onRequireLogin: async (reason) => {
        updateTrayMenu();
        const reasonMap = {
          logged_out: '已安全退出当前账号，请重新登录。',
          refresh_failed: '登录状态已过期，请重新输入密码登录。',
          refresh_loop_detected: '会话校验异常，请重新登录。',
          session_missing: '请先登录企业账号后访问工作区。',
        };
        loadLoginView(reasonMap[reason] || '');
      },
    });

    configureSessionSecurityAndHandlers();
    registerIpcHandlers();
    createTray();
    createMainWindow();
  });
}
