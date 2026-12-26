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
    JSON.stringify({ serverUrl: 'https://harness.jz', clientKey: 'k-embedded-key' }),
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
  assert.equal(baseCfg.clientKey, 'k-embedded-key');
  assert.equal(baseCfg.hasEmbeddedCa, true);
  assert.deepEqual(baseCfg.targetHostnames, ['harness.jz']);

  fs.writeFileSync(
    path.join(execDir, 'win7-client.config.json'),
    JSON.stringify({ serverUrl: 'https://intranet.avic.local:8443/', clientKey: 'k-override-key' }),
  );

  const overridden = loadRuntimeConfig({
    embeddedResourceDir: embeddedDir,
    execDir,
    env: {},
  });
  assert.equal(overridden.serverUrl, 'https://intranet.avic.local:8443');
  assert.equal(overridden.clientKey, 'k-override-key');
  assert.equal(overridden.overrideConfigFound, true);
  assert.deepEqual(overridden.targetHostnames, ['intranet.avic.local']);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('UserPreferencesStore persists only serverUrlOverride and never pre-fills legacy accounts', () => {
  const dir = makeTempDir();
  const store = new UserPreferencesStore(dir);
  const overrideUrl = 'https://intranet.example.local:8443';

  store.save({
    rememberUsername: true,
    username: 'legacy-user',
    companyId: 'legacy-company',
    password: 'super-secret-password',
    refreshToken: 'secret-refresh-token',
    serverUrlOverride: overrideUrl,
  });

  const rawText = fs.readFileSync(path.join(dir, 'preferences.json'), 'utf8');
  const raw = JSON.parse(rawText);
  assert.deepEqual(Object.keys(raw), ['serverUrlOverride', 'trustedTunnelOriginsByServer']);
  assert.equal(raw.serverUrlOverride, overrideUrl);
  assert.deepEqual(raw.trustedTunnelOriginsByServer, {});
  assert.equal(rawText.includes('legacy-user'), false);
  assert.equal(rawText.includes('legacy-company'), false);
  assert.equal(rawText.includes('super-secret-password'), false);
  assert.equal(rawText.includes('secret-refresh-token'), false);

  const loaded = store.load();
  assert.deepEqual(loaded, {
    rememberUsername: false,
    username: '',
    companyId: '',
    serverUrlOverride: overrideUrl,
    trustedTunnelOriginsByServer: {},
  });

  // Legacy preferences.json files containing remembered account/company are ignored.
  fs.writeFileSync(
    path.join(dir, 'preferences.json'),
    JSON.stringify({
      rememberUsername: true,
      username: 'old-user',
      companyId: 'old-company',
      serverUrlOverride: 'https://old.example.local',
    }),
    'utf8',
  );
  const legacyLoaded = store.load();
  assert.deepEqual(legacyLoaded, {
    rememberUsername: false,
    username: '',
    companyId: '',
    serverUrlOverride: 'https://old.example.local',
    trustedTunnelOriginsByServer: {},
  });

  // Loading legacy preferences opportunistically scrubs remembered account fields on disk.
  const scrubbed = JSON.parse(fs.readFileSync(path.join(dir, 'preferences.json'), 'utf8'));
  assert.deepEqual(Object.keys(scrubbed), ['serverUrlOverride', 'trustedTunnelOriginsByServer']);
  assert.equal(scrubbed.serverUrlOverride, 'https://old.example.local');
  assert.deepEqual(scrubbed.trustedTunnelOriginsByServer, {});

  store.save({ rememberUsername: true, username: 'ignored', companyId: 'ignored' });
  const savedAgain = JSON.parse(fs.readFileSync(path.join(dir, 'preferences.json'), 'utf8'));
  assert.deepEqual(Object.keys(savedAgain), ['serverUrlOverride', 'trustedTunnelOriginsByServer']);
  assert.equal(savedAgain.serverUrlOverride, 'https://old.example.local');
  assert.deepEqual(savedAgain.trustedTunnelOriginsByServer, {});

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

test('UserPreferencesStore migrates legacy whitelist into server-bucketed tlsMode entries and filters malformed entries', () => {
  const dir = makeTempDir();
  const store = new UserPreferencesStore(dir);
  const filePath = path.join(dir, 'preferences.json');
  const serverOrigin = 'https://harness.jz';
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      serverUrlOverride: serverOrigin,
      trustedTunnelOrigins: [
        { origin: 'http://127.0.0.1:11434', allowInsecureTls: false, grantedAt: 1000 },
        { origin: 'https://192.168.10.5:8443', allowInsecureTls: true, grantedAt: 2000 },
        { origin: 'not-a-url', allowInsecureTls: false, grantedAt: 3000 },
        { origin: 'ftp://10.0.0.1', allowInsecureTls: false, grantedAt: 3000 },
        { origin: 'http://10.0.0.2:8000', allowInsecureTls: 'yes', grantedAt: 3000 },
        { origin: 'http://10.0.0.3:8000', allowInsecureTls: false, grantedAt: 'bad' },
        { origin: 'http://10.1.2.3:8000/path', allowInsecureTls: false, grantedAt: 3000 },
        null,
      ],
    }),
    'utf8',
  );

  const loaded = store.load();
  assert.deepEqual(loaded.trustedTunnelOriginsByServer[serverOrigin], [
    { origin: 'http://127.0.0.1:11434', tlsMode: 'strict', grantedAt: 1000 },
    { origin: 'https://192.168.10.5:8443', tlsMode: 'insecure-allowed', grantedAt: 2000 },
  ]);
  const migratedRaw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.deepEqual(Object.keys(migratedRaw), ['serverUrlOverride', 'trustedTunnelOriginsByServer']);
  assert.equal(Object.prototype.hasOwnProperty.call(migratedRaw, 'trustedTunnelOrigins'), false);
  assert.deepEqual(store.getTrustedTunnelEntry('http://127.0.0.1:11434', serverOrigin), {
    origin: 'http://127.0.0.1:11434',
    tlsMode: 'strict',
    grantedAt: 1000,
  });
  assert.equal(store.getTrustedTunnelEntry('http://127.0.0.1:9999', serverOrigin), null);

  // Saving only serverUrlOverride must preserve previously granted tunnel origins.
  store.save({ serverUrlOverride: serverOrigin });
  assert.equal(store.load().trustedTunnelOriginsByServer[serverOrigin].length, 2);

  // Grants are bound to the supplied enterprise server origin and explicit tlsMode.
  const serverB = 'https://ops.example.local:8443';
  const granted = store.grantTrustedTunnelOrigin('http://10.20.30.40:11434', {
    serverOrigin,
    tlsMode: 'strict',
    now: 5000,
  });
  assert.deepEqual(granted, {
    origin: 'http://10.20.30.40:11434',
    tlsMode: 'strict',
    grantedAt: 5000,
  });
  assert.equal(store.getTrustedTunnelEntry('http://10.20.30.40:11434', serverB), null,
    'whitelist entries must be isolated per enterprise server origin');

  // Explicit tlsMode rewrite can upgrade or downgrade without silent monotonic locking.
  const upgraded = store.grantTrustedTunnelOrigin('http://10.20.30.40:11434', {
    serverOrigin,
    tlsMode: 'insecure-allowed',
    now: 6000,
  });
  assert.equal(upgraded.tlsMode, 'insecure-allowed');
  assert.equal(upgraded.grantedAt, 6000);
  const downgraded = store.grantTrustedTunnelOrigin('http://10.20.30.40:11434', {
    serverOrigin,
    tlsMode: 'strict',
    now: 7000,
  });
  assert.equal(downgraded.tlsMode, 'strict');
  assert.equal(downgraded.grantedAt, 7000);

  const serverBGrant = store.grantTrustedTunnelOrigin('http://10.20.30.40:11434', {
    serverOrigin: serverB,
    allowInsecureTls: true,
    now: 7100,
  });
  assert.equal(serverBGrant.tlsMode, 'insecure-allowed');

  // Revoke removes only one server bucket entry.
  assert.equal(store.revokeTrustedTunnelOrigin('http://10.20.30.40:11434', serverOrigin), true);
  assert.equal(store.getTrustedTunnelEntry('http://10.20.30.40:11434', serverOrigin), null);
  assert.equal(store.getTrustedTunnelEntry('http://10.20.30.40:11434', serverB).tlsMode, 'insecure-allowed');
  assert.equal(store.revokeTrustedTunnelOrigin('http://10.20.30.40:11434', serverOrigin), false);

  // Clear removes all origins for one server bucket only.
  assert.equal(store.clearTrustedTunnelOrigins(serverB), true);
  assert.equal(store.getTrustedTunnelEntry('http://10.20.30.40:11434', serverB), null);
  assert.equal(store.load().trustedTunnelOriginsByServer[serverOrigin].length, 2);
  assert.equal(store.clearTrustedTunnelOrigins(serverB), false);

  // The whitelist is bounded to 100 entries.
  for (let i = 0; i < 120; i += 1) {
    store.grantTrustedTunnelOrigin(`http://10.0.${Math.floor(i / 250)}.${(i % 250) + 1}:8000`, {
      serverOrigin,
      tlsMode: 'strict',
      now: 8000 + i,
    });
  }
  assert.equal(store.load().trustedTunnelOriginsByServer[serverOrigin].length, 100);
  assert.throws(() => store.grantTrustedTunnelOrigin('not-a-url', {}), /无效/);

  fs.rmSync(dir, { recursive: true, force: true });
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
