'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  isTrustedLocalFileUrl,
  isTrustedLoginIpcEvent,
  maskLocalPaths,
  toRendererUpdaterSnapshot,
} = require('../src/security-guards');

test('isTrustedLoginIpcEvent accepts local login main frame and rejects subframes/remote pages', () => {
  const loginFileUrl = 'file:///D:/app/src/renderer/login.html';
  assert.equal(isTrustedLoginIpcEvent({ senderFrame: { url: loginFileUrl } }, loginFileUrl), true);
  assert.equal(
    isTrustedLoginIpcEvent({ senderFrame: { url: loginFileUrl, parent: null } }, loginFileUrl),
    true,
  );
  assert.equal(
    isTrustedLoginIpcEvent(
      { senderFrame: { url: 'file:///D:/app/src/renderer/./login.html' } },
      loginFileUrl,
    ),
    true,
  );
  assert.equal(
    isTrustedLoginIpcEvent({ senderFrame: { url: loginFileUrl, parent: { url: loginFileUrl } } }, loginFileUrl),
    false,
  );
  assert.equal(
    isTrustedLoginIpcEvent({ senderFrame: { url: loginFileUrl, parent: {} } }, loginFileUrl),
    false,
  );
  assert.equal(
    isTrustedLoginIpcEvent({ senderFrame: { url: 'https://harness.jz/app/' } }, loginFileUrl),
    false,
  );
  assert.equal(isTrustedLoginIpcEvent(null, loginFileUrl), false);
  assert.equal(isTrustedLocalFileUrl('file:///D:/app/src/renderer/login.html', loginFileUrl), true);
  assert.equal(isTrustedLocalFileUrl('file:///D:/app/src/renderer/updater.html', loginFileUrl), false);
});

test('toRendererUpdaterSnapshot strips host-local absolute paths while retaining UI fields', () => {
  const snapshot = {
    state: 'ready',
    targetKey: 'win-x64-nsis',
    isPortable: false,
    currentVersion: { appVersion: '0.1.1', revision: 0, displayVersion: '0.1.1' },
    updateAvailable: true,
    isRollback: true,
    release: {
      releaseId: 'rel_1',
      displayVersion: '0.1.2',
      artifact: { artifactId: 'art_1', filename: 'setup.exe', sizeBytes: 100 },
    },
    progress: { receivedBytes: 100, totalBytes: 100, percent: 100 },
    sha256Verified: true,
    cachedPath: 'C:\\Users\\employee\\AppData\\Roaming\\app\\updates\\setup.exe',
    installerLaunched: true,
    error: '',
    updatedAt: 1700000000000,
    lastApplyResult: {
      ok: true,
      execDir: 'C:\\Program Files\\Harness',
      error: 'previous error',
    },
    autoDownload: false,
    autoInstallOnAppQuit: false,
  };
  const safe = toRendererUpdaterSnapshot(snapshot);
  assert.equal(Object.prototype.hasOwnProperty.call(safe, 'cachedPath'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(safe, 'lastApplyResult'), true);
  assert.deepEqual(safe.lastApplyResult, {
    ok: true,
    phase: '',
    rolledBack: false,
    partialRollback: false,
    oldDirectoryUntouched: false,
    version: '',
    error: 'previous error',
  });
  assert.equal(safe.hasCachedPackage, true);
  assert.equal(safe.state, 'ready');
  assert.equal(safe.targetKey, 'win-x64-nsis');
  assert.equal(safe.isPortable, false);
  assert.deepEqual(safe.currentVersion, snapshot.currentVersion);
  assert.equal(safe.updateAvailable, true);
  assert.equal(safe.isRollback, true);
  assert.equal(safe.release.artifact.artifactId, 'art_1');
  assert.deepEqual(safe.progress, snapshot.progress);
  assert.equal(safe.sha256Verified, true);
  assert.equal(safe.installerLaunched, true);
  assert.equal(safe.error, '');
  assert.equal(safe.updatedAt, 1700000000000);
  assert.equal(JSON.stringify(safe).includes('C:\\\\'), false);
  assert.equal(JSON.stringify(safe).includes('execDir'), false);

  assert.equal(toRendererUpdaterSnapshot(null), null);
  const emptyCache = toRendererUpdaterSnapshot({ state: 'idle', cachedPath: '' });
  assert.equal(emptyCache.hasCachedPackage, false);
  assert.equal(emptyCache.currentVersion, null);
  assert.deepEqual(emptyCache.progress, { receivedBytes: 0, totalBytes: 0, percent: 0 });
  assert.equal(emptyCache.lastApplyResult, null);
});

test('toRendererUpdaterSnapshot exposes sanitized lastApplyResult failure/rollback state without Windows drive or UNC paths', () => {
  const snapshot = {
    state: 'idle',
    cachedPath: '',
    lastApplyResult: {
      ok: false,
      phase: 'C_launch',
      rolledBack: false,
      partialRollback: true,
      version: '0.1.2',
      error: '启动失败: EACCES C:\\\\Users\\\\alice\\\\AppData\\\\Local\\\\Temp\\\\app.exe and \\\\fileserver\\\\share\\\\media\\\\model.asar',
      execDir: 'C:\\\\Program Files\\\\Harness',
      failedRestoreEntries: ['TestApp.exe'],
    },
  };
  const safe = toRendererUpdaterSnapshot(snapshot);
  assert.equal(safe.lastApplyResult.ok, false);
  assert.equal(safe.lastApplyResult.phase, 'C_launch');
  assert.equal(safe.lastApplyResult.rolledBack, false);
  assert.equal(safe.lastApplyResult.partialRollback, true);
  assert.equal(safe.lastApplyResult.version, '0.1.2');
  assert.match(safe.lastApplyResult.error, /EACCES/);
  assert.match(safe.lastApplyResult.error, /<path>/);
  assert.equal(safe.lastApplyResult.error.includes('C:\\\\'), false);
  assert.equal(safe.lastApplyResult.error.includes('\\Users\\'), false);
  assert.equal(safe.lastApplyResult.error.includes('fileserver'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(safe.lastApplyResult, 'execDir'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(safe.lastApplyResult, 'failedRestoreEntries'), false);
  const serialized = JSON.stringify(safe);
  assert.equal(serialized.includes('Program Files'), false);
});

test('toRendererUpdaterSnapshot passes oldDirectoryUntouched through without leaking local paths', () => {
  const safe = toRendererUpdaterSnapshot({
    state: 'error',
    cachedPath: '',
    lastApplyResult: {
      ok: false,
      phase: 'prepare',
      rolledBack: false,
      partialRollback: false,
      oldDirectoryUntouched: true,
      version: '0.1.2',
      error: 'staging missing at C:\\Users\\bob\\AppData\\Local\\Temp\\app\\TestApp.exe',
      execDir: 'C:\\Program Files\\Harness',
      failedRestoreEntries: ['TestApp.exe'],
    },
  });
  assert.equal(safe.lastApplyResult.oldDirectoryUntouched, true);
  assert.equal(safe.lastApplyResult.phase, 'prepare');
  assert.match(safe.lastApplyResult.error, /<path>/);
  assert.equal(JSON.stringify(safe).includes('Program Files'), false);
  assert.equal(JSON.stringify(safe).includes('bob'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(safe.lastApplyResult, 'execDir'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(safe.lastApplyResult, 'failedRestoreEntries'), false);
});

test('maskLocalPaths masks Windows drive and UNC paths including directory names with spaces', () => {
  assert.equal(maskLocalPaths('C:\\Program Files\\App\\file.exe'), '<path>');
  assert.equal(maskLocalPaths('D:\\Git Project\\foo\\bar.zip'), '<path>');
  assert.equal(
    maskLocalPaths('启动失败: EACCES C:\\Program Files\\App\\file.exe: 拒绝访问'),
    '启动失败: EACCES <path>: 拒绝访问',
  );
  assert.equal(
    maskLocalPaths('open D:\\Git Project\\foo\\bar.zip failed'),
    'open <path> failed',
  );
  assert.equal(
    maskLocalPaths('failed: \\\\fileserver\\Shared Folder\\sub dir\\model.asar and EACCES'),
    'failed: <path> and EACCES',
  );
  const spaced = maskLocalPaths('C:\\Program Files\\App\\file.exe and D:\\Git Project\\foo\\bar.zip');
  assert.equal(spaced, '<path> and <path>');
  assert.equal(spaced.includes('Program Files'), false);
  assert.equal(spaced.includes('Git Project'), false);
  assert.equal(maskLocalPaths(42), '');

  const safe = toRendererUpdaterSnapshot({
    state: 'idle',
    cachedPath: '',
    error: 'EACCES C:\\Program Files\\App\\file.exe',
    lastApplyResult: {
      ok: false,
      phase: 'C_launch',
      error: '失败 D:\\Git Project\\foo\\bar.zip',
    },
  });
  assert.equal(safe.error, 'EACCES <path>');
  assert.equal(safe.lastApplyResult.error, '失败 <path>');
});

test('main.js reuses security-guards updater snapshot and exposes tray authorization reset plus loopback warning marker', () => {
  const root = path.join(__dirname, '..');
  const main = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
  const updater = fs.readFileSync(path.join(root, 'src', 'renderer', 'updater.js'), 'utf8');
  const guardExports = require('../src/security-guards');
  assert.equal(typeof guardExports.toRendererUpdaterSnapshot, 'function');
  assert.ok(main.includes('toRendererUpdaterSnapshot'));
  assert.equal((main.match(/function toRendererUpdaterSnapshot\(/g) || []).length, 0);
  assert.ok(main.includes("label: '重置自定义模型连接授权'"));
  assert.ok(main.includes("【注意：目标为您的本机回环服务】"));
  assert.ok(main.includes('getCurrentTokenGeneration'));
  assert.ok(main.includes('requestTokenGenerations'));
  assert.ok(main.includes('maskLocalPaths,'));
  assert.ok(main.includes('error: maskLocalPaths('));
  assert.ok(updater.includes('lastApplyResult'));
  assert.ok(updater.includes('const hasCached = Boolean(state && (state.hasCachedPackage || state.cachedPath));'));
  assert.ok(updater.includes('const hasCurrentCached = Boolean(currentState && (currentState.hasCachedPackage || currentState.cachedPath));'));
  assert.ok(updater.includes("installBtn.textContent = '安装向导已启动'"));
  assert.ok(updater.includes('result.oldDirectoryUntouched'));
  assert.ok(updater.includes('上次更新已中止，原程序未受影响'));
});

test('main.js masks updater IPC/broadcast and only pushes updater state to local login page', () => {
  const root = path.join(__dirname, '..');
  const main = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'src', 'preload.js'), 'utf8');
  const preloadUpdater = fs.readFileSync(path.join(root, 'src', 'preload-updater.js'), 'utf8');

  assert.ok(main.includes('toRendererUpdaterSnapshot'));
  assert.ok(main.includes('isMainWindowShowingLocalLogin'));
  assert.ok(main.includes('new URL(currentUrl).origin === new URL(getRuntimeConfig().serverUrl).origin'));
  assert.ok(main.includes('if (mainWindow.isMinimized()) mainWindow.restore();'));
  assert.ok(main.includes('mainWindow.focus();'));
  assert.ok(main.includes("isTrustedLocalFileUrl(mainWindow.webContents.getURL(), LOGIN_FILE_URL)"));
  assert.equal(main.includes("mainWindow.webContents.send('win7:updater-state', snapshot)"), false);
  assert.ok(main.includes("updaterWindow.webContents.send('win7:updater-state', safeSnapshot)"));
  assert.ok(main.includes("mainWindow.webContents.send('win7:updater-state', safeSnapshot)"));
  assert.ok(main.includes('toRendererUpdaterSnapshot(updaterManager.getSnapshot())'));
  assert.ok(main.includes('toRendererUpdaterSnapshot(await updaterManager.check({ silent }))'));
  assert.ok(main.includes('toRendererUpdaterSnapshot(await updaterManager.download())'));
  assert.ok(main.includes('snapshot: toRendererUpdaterSnapshot(snapshot)'));
  assert.ok(main.includes('assertTrustedLoginIpc(event)'));
  assert.ok(main.includes('assertTrustedUpdateIpc(event)'));

  for (const source of [preload, preloadUpdater]) {
    assert.ok(source.includes("window.location.protocol === 'file:'"));
  }
});
