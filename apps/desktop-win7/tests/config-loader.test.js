'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  detectPortableMode,
  loadRuntimeConfig,
  normalizeServerUrl,
  parseAndValidateServerUrl,
  UserPreferencesStore,
} = require('../src/config-loader');
const {
  isAllowedNavigationUrl,
  isTrustedLoginIpcEvent,
} = require('../src/security-guards');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'win7-client-cfg-'));
}

test('detectPortableMode detects portable.flag next to executable', () => {
  const dir = makeTempDir();
  const fakeExe = path.join(dir, '机载Harness.exe');
  fs.writeFileSync(fakeExe, '');

  const nonPortable = detectPortableMode(fakeExe);
  assert.equal(nonPortable.isPortable, false);
  assert.equal(nonPortable.userDataDir, null);

  fs.writeFileSync(path.join(dir, 'portable.flag'), 'portable');
  const portable = detectPortableMode(fakeExe);
  assert.equal(portable.isPortable, true);
  assert.equal(portable.userDataDir, path.join(dir, 'userData'));

  fs.rmSync(dir, { recursive: true, force: true });
});

test('loadRuntimeConfig merges embedded config with adjacent win7-client.config.json override', () => {
  const dir = makeTempDir();
  const embeddedDir = path.join(dir, 'embedded');
  const execDir = path.join(dir, 'app');
  fs.mkdirSync(embeddedDir, { recursive: true });
  fs.mkdirSync(execDir, { recursive: true });

  fs.writeFileSync(
    path.join(embeddedDir, 'config.json'),
    JSON.stringify({ serverUrl: 'https://harness.jz', clientKey: 'embedded-key' }),
  );
  fs.writeFileSync(
    path.join(embeddedDir, 'ca.pem'),
    '-----BEGIN CERTIFICATE-----\nEMBEDDED\n-----END CERTIFICATE-----\n',
  );

  const baseCfg = loadRuntimeConfig({
    embeddedResourceDir: embeddedDir,
    execDir,
    env: {},
  });
  assert.equal(baseCfg.serverUrl, 'https://harness.jz');
  assert.equal(baseCfg.clientKey, 'embedded-key');
  assert.equal(baseCfg.hasEmbeddedCa, true);
  assert.deepEqual(baseCfg.targetHostnames, ['harness.jz']);

  fs.writeFileSync(
    path.join(execDir, 'win7-client.config.json'),
    JSON.stringify({ serverUrl: 'https://intranet.avic.local:8443/', clientKey: 'override-key' }),
  );

  const overridden = loadRuntimeConfig({
    embeddedResourceDir: embeddedDir,
    execDir,
    env: {},
  });
  assert.equal(overridden.serverUrl, 'https://intranet.avic.local:8443');
  assert.equal(overridden.clientKey, 'override-key');
  assert.equal(overridden.overrideConfigFound, true);
  assert.deepEqual(overridden.targetHostnames, ['intranet.avic.local']);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('UserPreferencesStore remembers username without ever storing passwords or tokens', () => {
  const dir = makeTempDir();
  const store = new UserPreferencesStore(dir);

  store.save({
    rememberUsername: true,
    username: 'zhangsan',
    companyId: 'comp-01',
    password: 'super-secret-password',
    refreshToken: 'secret-refresh-token',
  });

  const rawFile = fs.readFileSync(path.join(dir, 'preferences.json'), 'utf8');
  assert.equal(rawFile.includes('super-secret-password'), false);
  assert.equal(rawFile.includes('secret-refresh-token'), false);

  const loaded = store.load();
  assert.equal(loaded.rememberUsername, true);
  assert.equal(loaded.username, 'zhangsan');
  assert.equal(loaded.companyId, 'comp-01');

  store.save({ rememberUsername: false, username: 'zhangsan' });
  const cleared = store.load();
  assert.equal(cleared.rememberUsername, false);
  assert.equal(cleared.username, '');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('B4: enforces https-only serverUrl and only allows loopback http when explicitly opted in', () => {
  assert.equal(parseAndValidateServerUrl('https://harness.jz', {}).ok, true);
  assert.equal(parseAndValidateServerUrl('http://harness.jz', {}).ok, false);
  assert.equal(parseAndValidateServerUrl('http://127.0.0.1:18088', {}).ok, false);
  assert.equal(normalizeServerUrl('http://harness.jz', {}), 'https://harness.jz');

  const debugEnv = { DSH_WIN7_ALLOW_INSECURE_LOOPBACK: '1' };
  assert.equal(parseAndValidateServerUrl('http://127.0.0.1:18088', debugEnv).ok, true);
  assert.equal(parseAndValidateServerUrl('http://localhost:18088', debugEnv).ok, true);
  assert.equal(parseAndValidateServerUrl('http://harness.jz', debugEnv).ok, false);
});

test('B4: security guards restrict navigation/redirect URLs and IPC senderFrame strictly', () => {
  const loginFileUrl = 'file:///D:/app/src/renderer/login.html';
  const serverOrigin = 'https://harness.jz';

  assert.equal(isAllowedNavigationUrl(loginFileUrl, { loginFileUrl, serverOrigin }), true);
  assert.equal(isAllowedNavigationUrl('https://harness.jz/app', { loginFileUrl, serverOrigin }), true);
  assert.equal(isAllowedNavigationUrl('https://harness.jz/app/chat/1', { loginFileUrl, serverOrigin }), true);
  assert.equal(isAllowedNavigationUrl('https://harness.jz/admin', { loginFileUrl, serverOrigin }), false);
  assert.equal(isAllowedNavigationUrl('https://evil.example/app/', { loginFileUrl, serverOrigin }), false);
  assert.equal(isAllowedNavigationUrl('file:///C:/Windows/win.ini', { loginFileUrl, serverOrigin }), false);

  assert.equal(isTrustedLoginIpcEvent({ senderFrame: { url: loginFileUrl } }, loginFileUrl), true);
  assert.equal(isTrustedLoginIpcEvent({ senderFrame: { url: 'https://harness.jz/app/' } }, loginFileUrl), false);
  assert.equal(isTrustedLoginIpcEvent({ senderFrame: { url: 'about:blank' } }, loginFileUrl), false);
  assert.equal(isTrustedLoginIpcEvent(null, loginFileUrl), false);
});
