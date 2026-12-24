'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { buildCookieRemovalUrl } = require('../src/cookie-utils');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('main.js close-choice wiring contract: per-window controller, session-end bypass, bounded logout and cookie flush', () => {
  const main = read('src/main.js');
  assert.ok(main.includes("const { createWindowCloseController } = require('./close-choice');"));
  assert.ok(main.includes('const controller = createWindowCloseController({'));
  assert.ok(main.includes('activeCloseChoiceController = controller;'));
  assert.ok(main.includes('isInstallerQuitting: () => Boolean(updaterManager && updaterManager.getSnapshot().installerLaunched),'));
  assert.ok(main.includes('isWindowMinimized: () => !win.isDestroyed() && win.isMinimized(),'));
  assert.ok(main.includes('showMessageBox: (options) => dialog.showMessageBox(win, options),'));
  assert.ok(main.includes('quitApp: () => { isQuitting = true; app.quit(); },'));
  assert.ok(main.includes("win.on('closed', () => {"));
  assert.ok(main.includes("win.on('session-end', () => { isSessionEnding = true; });"));
  assert.ok(main.includes("win.on('close', (event) => { controller.handleClose(event); });"));
  assert.ok(main.includes('controller.dispose();'));
  assert.ok(main.includes('if (activeCloseChoiceController) activeCloseChoiceController.dispose();'));
  assert.ok(main.includes('[win7-tray] Tray unavailable, falling back to taskbar minimize:'));
  assert.ok(main.includes("label: '退出程序'"));
  assert.equal(main.includes("mainWindow.on('close'"), false);
  assert.equal(main.includes('mainWindow.hide()'), false);
  assert.equal(main.includes('if (!isQuitting && tray)'), false);
  assert.ok(main.includes('quitCleanupDone'));
  assert.ok(main.includes('quitCleanupRunning'));
  assert.ok(main.includes("app.on('before-quit', (event) => {"));
  assert.ok(main.includes("event.preventDefault();"));
  assert.ok(main.includes('await Promise.race(['));
  assert.ok(main.includes('sessionManager.logout()'));
  assert.ok(main.includes('setTimeout(resolve, 3000)'));
  assert.ok(main.includes('session.defaultSession.cookies.flushStore()'));
  assert.ok(main.includes("if (process.platform !== 'darwin')"));
  assert.ok(main.includes('app.quit();'));
  assert.ok(main.includes("cookies.get({ name: 'dsh_hosted_session' })"));
  assert.ok(main.includes('cookies.remove(url, cookie.name)'));
  assert.ok(main.includes('clearResidualHostedCookies'));
  assert.ok(main.includes('passwordChangeReason: result.passwordChangeReason'));
});

test('buildCookieRemovalUrl preserves host-only and IP domains and strips only a single leading dot', () => {
  assert.equal(
    buildCookieRemovalUrl(
      { domain: 'harness.jz', path: '/app', secure: true },
      'https://fallback.example',
    ),
    'https://harness.jz/app',
  );
  assert.equal(
    buildCookieRemovalUrl({ domain: '127.0.0.1', path: '/', secure: false }, 'https://fallback.example'),
    'http://127.0.0.1/',
  );
  assert.equal(
    buildCookieRemovalUrl({ domain: '.example.com', path: '/app/', secure: true }, 'https://fallback.example'),
    'https://example.com/app/',
  );
  assert.equal(
    buildCookieRemovalUrl({ domain: '::1', path: '/app', secure: false }, 'https://fallback.example'),
    'http://[::1]/app',
  );
  assert.equal(buildCookieRemovalUrl({}, 'https://fallback.example'), 'https://fallback.example');
  assert.equal(buildCookieRemovalUrl({}, ''), '');
});

test('host-only cookie removal URL accurately hits and removes the stored hosted session cookie', async () => {
  const storedCookie = {
    domain: 'harness.jz',
    path: '/app',
    secure: true,
    httpOnly: true,
    name: 'dsh_hosted_session',
    value: 'hosted-cookie-value',
  };
  const cookieStore = new Map([['https://harness.jz/app', storedCookie]]);
  const removeCalls = [];
  const fakeCookies = {
    async get(filter) {
      if (filter && filter.name === 'dsh_hosted_session') return [storedCookie];
      return [];
    },
    async remove(url, name) {
      removeCalls.push({ url, name });
      if (cookieStore.get(url) && cookieStore.get(url).name === name) {
        cookieStore.delete(url);
      }
    },
  };

  const cookies = await fakeCookies.get({ name: 'dsh_hosted_session' });
  for (const cookie of cookies) {
    const url = buildCookieRemovalUrl(cookie, 'https://fallback.example');
    await fakeCookies.remove(url, cookie.name);
  }

  assert.deepEqual(removeCalls, [
    { url: 'https://harness.jz/app', name: 'dsh_hosted_session' },
  ]);
  assert.equal(cookieStore.size, 0);
});

test('api-client logout and deleteHostedSession use 2500ms bounded timeouts', () => {
  const apiClient = read('src/api-client.js');
  const matches = apiClient.match(/timeoutMs: 2500/g) || [];
  assert.equal(matches.length, 2);
  const logoutBlock = apiClient.slice(apiClient.indexOf('async logout('), apiClient.indexOf('async createHostedSession('));
  assert.ok(logoutBlock.includes('timeoutMs: 2500'));
  assert.ok(mainHasDeleteTimeout(apiClient));

  function mainHasDeleteTimeout(source) {
    const block = source.slice(source.indexOf('async deleteHostedSession('));
    return block.includes('timeoutMs: 2500');
  }
});

test('login renderer distinguishes expired vs initial password change and removes default company fallback', () => {
  const loginJs = read('src/renderer/login.js');
  const loginHtml = read('src/renderer/login.html');

  // No hardcoded "默认单位" fallback option anywhere in the login renderer.
  assert.equal(loginJs.includes('默认单位'), false);
  assert.equal(loginHtml.includes('默认单位'), false);
  assert.ok(loginJs.includes('暂无可选单位（管理员可直接登录，普通用户请联系管理员）'));

  // Password change reason copy.
  assert.ok(loginJs.includes("reason === 'expired'"));
  assert.ok(loginJs.includes('密码已到期，请修改密码'));
  assert.ok(loginJs.includes('您的密码已超过有效期，为保障企业账号安全，请设置新密码。'));
  assert.ok(loginJs.includes('首次登录请修改初始密码'));
  assert.ok(loginJs.includes('为保障企业账号安全，请先修改您的初始密码。'));
  assert.ok(loginJs.includes('result.passwordChangeReason'));
  assert.ok(loginJs.includes('function switchToPasswordChangeMode(username, initialPassword, reason)'));

  // Remember-account checkbox removed; no cross-start prefill.
  assert.equal(loginHtml.includes('remember-checkbox'), false);
  assert.equal(loginHtml.includes('记住账号'), false);
  assert.equal(loginJs.includes('rememberCheckbox'), false);
  assert.equal(loginJs.includes('rememberUsername'), false);
});

test('changed text files stay pure LF (0 CR bytes)', () => {
  const files = [
    'src/api-client.js',
    'src/close-choice.js',
    'src/config-loader.js',
    'src/cookie-utils.js',
    'src/main.js',
    'src/preload.js',
    'src/session-manager.js',
    'src/renderer/login.html',
    'src/renderer/login.js',
    'tests/close-choice.test.js',
    'tests/config-loader.test.js',
    'tests/preload-zoom.test.js',
    'tests/session-manager.test.js',
    'tests/window-lifecycle.test.js',
  ];
  for (const rel of files) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    let crCount = 0;
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] === 13) crCount += 1;
    }
    assert.equal(crCount, 0, rel + ' contains CR bytes');
  }
});
