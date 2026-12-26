'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const vm = require('vm');
const childProcess = require('child_process');
const { EventEmitter } = require('events');

const downloader = require('../src/update-downloader');
const { crc32, extractZip } = require('../src/zip-extractor');
const { toRendererUpdaterSnapshot } = require('../src/security-guards');
const {
  UpdateManager,
  UPDATE_STATES,
  TARGET_KEYS,
  cleanupStaleUpdaterDirs,
  readLastApplyResult,
} = require('../src/update-manager');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {
    // Best-effort test cleanup
  }
}

function startHttpServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function readRequestBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ''), 'utf8');
    const method = entry.method === 8 ? 8 : 0;
    const compressed = method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    const checksum = crc32(rawData);
    const flags = 0x0800;
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x031e, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(entry.externalAttrs || 0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compressed.length;
  }
  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

function makeUpdatePayload({ artifactId, filename, targetKey, bytes, sha256 }) {
  return {
    updateAvailable: true,
    isRollback: false,
    targetKey,
    currentVersion: { appVersion: '0.1.1', revision: 0, displayVersion: '0.1.1' },
    release: {
      releaseId: 'rel_test',
      appVersion: '0.2.1',
      revision: 0,
      displayVersion: '0.2.1',
      releaseNotes: '测试更新说明',
      publishedAt: 1766000000000,
      artifact: {
        artifactId,
        targetKey,
        filename,
        sizeBytes: bytes.length,
        sha256: sha256 || sha256Hex(bytes),
        downloadPath: `/updates/artifacts/${artifactId}/download`,
      },
    },
  };
}

test('checkForUpdate sends X-Dsh-Client-Key and validates query parameters', async (t) => {
  const captured = [];
  const server = await startHttpServer((req, res) => {
    captured.push({ url: req.url, headers: req.headers });
    const targetKey = 'win-x64-portable-zip';
    const release = makeUpdatePayload({
      artifactId: 'art_check',
      filename: 'app.zip',
      targetKey,
      bytes: Buffer.from('payload'),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(release));
  });
  t.after(() => server.close());

  const result = await downloader.checkForUpdate({
    serverUrl: server.url,
    clientKey: 'k-test-client-key-123',
    caPem: null,
    targetKey: 'win-x64-portable-zip',
    appVersion: '0.1.1',
    revision: 0,
  });

  assert.equal(result.updateAvailable, true);
  assert.equal(result.release.displayVersion, '0.2.1');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].headers['x-dsh-client-key'], 'k-test-client-key-123');
  const parsed = new URL(captured[0].url, server.url);
  assert.equal(parsed.pathname, '/updates/check');
  assert.equal(parsed.searchParams.get('targetKey'), 'win-x64-portable-zip');
  assert.equal(parsed.searchParams.get('appVersion'), '0.1.1');
  assert.equal(parsed.searchParams.get('revision'), '0');

  await assert.rejects(
    () => downloader.checkForUpdate({
      serverUrl: 'http://example.com',
      clientKey: 'k-fixture',
      caPem: null,
      targetKey: 'win-x64-portable-zip',
      appVersion: '0.1.1',
    }),
    /https:\/\//,
  );
});

test('downloadArtifact streams with progress, hashes, reuses cache and rejects SHA mismatch', async (t) => {
  const tempRoot = makeTempDir('dsh-updater-dl-');
  t.after(() => removeDirSafe(tempRoot));

  const payload = Buffer.concat([
    Buffer.from('first-chunk-'),
    crypto.randomBytes(1024),
    Buffer.from('-last-chunk'),
  ]);
  const wrongPayload = Buffer.from('wrong-payload');
  let downloadRequests = 0;
  const capturedHeaders = [];

  const server = await startHttpServer((req, res) => {
    if (req.url.startsWith('/updates/artifacts/art_ok/download')) {
      downloadRequests += 1;
      capturedHeaders.push(req.headers['x-dsh-client-key']);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(payload.length),
      });
      const chunkSize = Math.ceil(payload.length / 4);
      let offset = 0;
      const sendNext = () => {
        if (offset >= payload.length) {
          res.end();
          return;
        }
        const nextOffset = Math.min(payload.length, offset + chunkSize);
        res.write(payload.slice(offset, nextOffset));
        offset = nextOffset;
        setTimeout(sendNext, 10);
      };
      sendNext();
      return;
    }
    if (req.url.startsWith('/updates/artifacts/art_bad/download')) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(wrongPayload.length),
      });
      res.end(wrongPayload);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }));
  });
  t.after(() => server.close());

  const artifactOk = {
    artifactId: 'art_ok',
    filename: 'app-0.2.1.zip',
    sizeBytes: payload.length,
    sha256: sha256Hex(payload),
    downloadPath: '/updates/artifacts/art_ok/download',
  };

  const progressEvents = [];
  const verifyingEvents = [];
  const first = await downloader.downloadArtifact({
    serverUrl: server.url,
    clientKey: 'k-dl-key',
    caPem: null,
    targetKey: 'win-x64-portable-zip',
    artifact: artifactOk,
    userDataDir: tempRoot,
    displayVersion: '0.2.1',
    onProgress: (p) => progressEvents.push(p),
    onVerifying: (v) => verifyingEvents.push(v),
  });

  assert.equal(first.reused, false);
  assert.equal(first.verified, true);
  assert.equal(first.sha256, artifactOk.sha256);
  assert.ok(fs.existsSync(first.cachedPath));
  assert.ok(fs.existsSync(first.metaPath));
  assert.equal(sha256Hex(fs.readFileSync(first.cachedPath)), artifactOk.sha256);
  assert.ok(progressEvents.length >= 2);
  assert.equal(progressEvents[progressEvents.length - 1].receivedBytes, payload.length);
  assert.equal(progressEvents[progressEvents.length - 1].percent, 100);
  assert.equal(verifyingEvents.length, 1);
  assert.equal(verifyingEvents[0].sha256, artifactOk.sha256);
  assert.equal(downloadRequests, 1);
  assert.equal(capturedHeaders[0], 'k-dl-key');
  assert.equal(path.basename(path.dirname(first.cachedPath)), 'win-x64-portable-zip');

  const second = await downloader.downloadArtifact({
    serverUrl: server.url,
    clientKey: 'k-dl-key',
    caPem: null,
    targetKey: 'win-x64-portable-zip',
    artifact: artifactOk,
    userDataDir: tempRoot,
    displayVersion: '0.2.1',
  });
  assert.equal(second.reused, true);
  assert.equal(second.cachedPath, first.cachedPath);
  assert.equal(second.verified, true);
  assert.equal(downloadRequests, 1);

  const artifactBad = {
    artifactId: 'art_bad',
    filename: 'bad.zip',
    sizeBytes: wrongPayload.length,
    sha256: sha256Hex(Buffer.from('expected-other')),
    downloadPath: '/updates/artifacts/art_bad/download',
  };
  await assert.rejects(
    () => downloader.downloadArtifact({
      serverUrl: server.url,
      clientKey: 'k-dl-key',
      caPem: null,
      targetKey: 'win-x64-portable-zip',
      artifact: artifactBad,
      userDataDir: tempRoot,
    }),
    (err) => err && err.code === 'checksum_mismatch',
  );
  const badPaths = downloader.resolveCachePaths({
    userDataDir: tempRoot,
    targetKey: 'win-x64-portable-zip',
    artifactId: 'art_bad',
    filename: 'bad.zip',
  });
  assert.equal(fs.existsSync(badPaths.filePath), false);
  assert.equal(fs.existsSync(badPaths.partPath), false);
});

test('downloadArtifact rejects cross-origin downloadPath and invalid artifactId', async (t) => {
  const tempRoot = makeTempDir('dsh-updater-samesite-');
  t.after(() => removeDirSafe(tempRoot));
  const baseArtifact = {
    artifactId: 'art_safe',
    filename: 'app.zip',
    sizeBytes: 4,
    sha256: sha256Hex(Buffer.from('good')),
    downloadPath: '/updates/artifacts/art_safe/download',
  };

  await assert.rejects(
    () => downloader.downloadArtifact({
      serverUrl: 'http://127.0.0.1:9',
      clientKey: 'k-secret-key',
      caPem: null,
      targetKey: 'win-x64-portable-zip',
      artifact: Object.assign({}, baseArtifact, { artifactId: '../evil' }),
      userDataDir: tempRoot,
    }),
    /更新制品标识无效/,
  );

  const badPaths = [
    '//evil.example/steal',
    'https://evil.example/steal',
    'http://127.0.0.1:10/steal',
    '/\\evil.example/steal',
    '/updates//artifacts/art_safe/download',
  ];
  for (const downloadPath of badPaths) {
    await assert.rejects(
      () => downloader.downloadArtifact({
        serverUrl: 'http://127.0.0.1:9',
        clientKey: 'k-secret-key',
        caPem: null,
        targetKey: 'win-x64-portable-zip',
        artifact: Object.assign({}, baseArtifact, { downloadPath }),
        userDataDir: tempRoot,
      }),
      (err) => err && err.code === 'invalid_download_path',
      `expected invalid_download_path for ${downloadPath}`,
    );
  }
});

test('downloadArtifact rejects non-regular cached files and refuses to follow an existing .part path', async (t) => {
  const tempRoot = makeTempDir('dsh-updater-lstat-');
  t.after(() => removeDirSafe(tempRoot));
  const userDataDir = path.join(tempRoot, 'userData');
  const targetKey = 'win-x64-portable-zip';
  const payload = Buffer.from('safe-download-payload');
  const payloadSha = sha256Hex(payload);

  const artifact = {
    artifactId: 'art_regular',
    filename: 'app.zip',
    sizeBytes: payload.length,
    sha256: payloadSha,
    downloadPath: '/updates/artifacts/art_regular/download',
  };
  const paths = downloader.resolveCachePaths({
    userDataDir,
    targetKey,
    artifactId: artifact.artifactId,
    filename: artifact.filename,
  });
  fs.mkdirSync(paths.cacheDir, { recursive: true });

  // A directory at the cache path must be rejected by lstat (only regular files are reusable).
  fs.mkdirSync(paths.filePath, { recursive: true });
  const dirCheck = await downloader.verifyCachedArtifact({
    userDataDir,
    targetKey,
    artifactId: artifact.artifactId,
    filename: artifact.filename,
    expectedSha256: payloadSha,
  });
  assert.equal(dirCheck.valid, false);

  // Symlinks must also be rejected when the platform permits creating them.
  fs.rmSync(paths.filePath, { recursive: true, force: true });
  let symlinkSupported = false;
  try {
    const victimTarget = path.join(tempRoot, 'victim-cache-target.bin');
    fs.writeFileSync(victimTarget, payload);
    fs.symlinkSync(victimTarget, paths.filePath, 'file');
    symlinkSupported = true;
  } catch (_) {
    symlinkSupported = false;
  }
  if (symlinkSupported) {
    const linkCheck = await downloader.verifyCachedArtifact({
      userDataDir,
      targetKey,
      artifactId: artifact.artifactId,
      filename: artifact.filename,
      expectedSha256: payloadSha,
    });
    assert.equal(linkCheck.valid, false);
    assert.equal(linkCheck.rejected, 'not_regular_file');
  }
  fs.rmSync(paths.filePath, { recursive: true, force: true });

  // Occupied .part path must be detected and never overwritten/followed.
  fs.mkdirSync(paths.partPath, { recursive: true });
  const server = await startHttpServer((req, res) => {
    if (req.url.startsWith('/updates/artifacts/art_regular/download')) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(payload.length),
      });
      res.end(payload);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }));
  });
  t.after(() => server.close());
  await assert.rejects(
    () => downloader.downloadArtifact({
      serverUrl: server.url,
      clientKey: 'k-fixture',
      caPem: null,
      targetKey,
      artifact,
      userDataDir,
    }),
    (err) => err && err.code === 'unsafe_part_path',
  );
  assert.equal(fs.statSync(paths.partPath).isDirectory(), true);
  fs.rmSync(paths.partPath, { recursive: true, force: true });
});

test('updater renderer keeps cancel button clickable while downloading and invokes cancelDownload', async (t) => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'updater.js'), 'utf8');
  const elements = {};
  const makeClassList = (element) => {
    const classes = new Set(['hidden']);
    return {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        if (force === undefined) {
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) classes.add(name);
        else classes.delete(name);
        return Boolean(force);
      },
    };
  };
  const document = {
    getElementById: (id) => {
      if (!elements[id]) {
        elements[id] = {
          id,
          textContent: '',
          disabled: false,
          style: {},
          listeners: {},
          classList: null,
          addEventListener(type, handler) {
            if (!this.listeners[type]) this.listeners[type] = [];
            this.listeners[type].push(handler);
          },
        };
        elements[id].classList = makeClassList(elements[id]);
      }
      return elements[id];
    },
  };

  const makeState = (overrides) => Object.assign({
    state: 'available',
    targetKey: 'win-x64-portable-zip',
    isPortable: true,
    currentVersion: { appVersion: '0.1.1', revision: 0, displayVersion: '0.1.1' },
    updateAvailable: true,
    isRollback: false,
    release: {
      displayVersion: '0.2.1',
      releaseNotes: 'test notes',
      artifact: { artifactId: 'art_ok', sizeBytes: 200 },
    },
    progress: { receivedBytes: 0, totalBytes: 200, percent: 0 },
    sha256Verified: false,
    cachedPath: '',
    installerLaunched: false,
    error: '',
  }, overrides || {});

  const availableState = makeState();
  const downloadingState = makeState({
    state: 'downloading',
    progress: { receivedBytes: 50, totalBytes: 200, percent: 25 },
  });

  let stateListener = null;
  let cancelCalls = 0;
  let downloadResolve = null;
  const fakeUpdater = {
    getState: () => Promise.resolve(availableState),
    onState: (callback) => {
      stateListener = callback;
    },
    download: () => new Promise((resolve) => {
      downloadResolve = resolve;
      if (stateListener) stateListener(downloadingState);
    }),
    cancelDownload: () => {
      cancelCalls += 1;
      return Promise.resolve({ cancelled: true });
    },
    install: () => Promise.resolve({ ok: true, snapshot: availableState }),
    openPackageDir: () => Promise.resolve({ ok: true }),
    close: () => Promise.resolve({ ok: true }),
  };

  vm.runInNewContext(source, {
    window: { win7Updater: fakeUpdater },
    document,
    console,
  });
  await new Promise((resolve) => setImmediate(resolve));

  const downloadBtn = elements['download-btn'];
  assert.ok(downloadBtn);
  assert.equal(downloadBtn.textContent, '下载更新');
  assert.equal(downloadBtn.disabled, false);

  // First click starts a long-running download and leaves its promise pending.
  const firstClickPromise = downloadBtn.listeners.click[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(downloadBtn.textContent, '取消下载');
  assert.equal(downloadBtn.disabled, false, 'cancel button must stay clickable during download');

  // Second click must cancel immediately even though the first click is still busy.
  await downloadBtn.listeners.click[0]();
  assert.equal(cancelCalls, 1);
  assert.equal(downloadBtn.disabled, false);

  downloadResolve(availableState);
  await firstClickPromise;
  assert.equal(downloadBtn.textContent, '下载更新');
  assert.equal(downloadBtn.disabled, false);
});

test('UpdateManager NSIS flow launches installer wizard without quitting main process', async (t) => {
  const tempRoot = makeTempDir('dsh-updater-nsis-');
  t.after(() => removeDirSafe(tempRoot));
  const userDataDir = path.join(tempRoot, 'userData');
  const execDir = path.join(tempRoot, 'install');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(execDir, { recursive: true });

  const exeBytes = Buffer.from('MZ-fake-nsis-installer-payload');
  const exeSha = sha256Hex(exeBytes);
  let artifactId = 'art_nsis';
  let filename = 'jizai-harness-win7-0.2.1-setup-x64.exe';
  const requests = [];

  const server = await startHttpServer(async (req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    if (req.url.startsWith('/updates/check')) {
      const parsed = new URL(req.url, 'http://127.0.0.1');
      assert.equal(parsed.searchParams.get('targetKey'), 'win-x64-nsis');
      const payload = makeUpdatePayload({
        artifactId,
        filename,
        targetKey: 'win-x64-nsis',
        bytes: exeBytes,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    if (req.url.startsWith(`/updates/artifacts/${artifactId}/download`)) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(exeBytes.length),
      });
      res.end(exeBytes);
      return;
    }
    await readRequestBody(req);
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }));
  });
  t.after(() => server.close());

  const spawns = [];
  let quitCalls = 0;
  const fakeApp = {
    isPackaged: true,
    getVersion: () => '0.1.1',
    getPath: (name) => {
      if (name === 'userData') return userDataDir;
      if (name === 'exe') return path.join(execDir, 'Harness.exe');
      return userDataDir;
    },
    quit: () => {
      quitCalls += 1;
    },
  };

  const states = [];
  const manager = new UpdateManager({
    app: fakeApp,
    getRuntimeConfig: () => ({ serverUrl: server.url, clientKey: 'k-nsis-key', caPem: null }),
    portableInfo: { isPortable: false, execDir, userDataDir: null },
    userDataDir,
    execDir,
    exeName: 'Harness.exe',
    spawnImpl: (command, args, options) => {
      spawns.push({ command, args, options });
      return { unref: () => {} };
    },
    onStateChange: (snapshot) => states.push(snapshot),
  });

  assert.equal(manager.autoDownload, false);
  assert.equal(manager.autoInstallOnAppQuit, false);
  assert.equal(manager.targetKey, TARGET_KEYS.WIN_NSIS);

  const afterCheck = await manager.check();
  assert.equal(afterCheck.state, UPDATE_STATES.AVAILABLE);
  assert.equal(afterCheck.updateAvailable, true);
  assert.equal(afterCheck.isRollback, false);
  assert.equal(requests[0].headers['x-dsh-client-key'], 'k-nsis-key');

  const afterDownload = await manager.download();
  assert.equal(afterDownload.state, UPDATE_STATES.READY);
  assert.equal(afterDownload.sha256Verified, true);
  assert.ok(afterDownload.cachedPath && fs.existsSync(afterDownload.cachedPath));

  const afterInstall = await manager.install();
  assert.equal(afterInstall.state, UPDATE_STATES.INSTALLING);
  assert.equal(afterInstall.installerLaunched, true);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].command, afterDownload.cachedPath);
  assert.deepEqual(spawns[0].args, []);
  assert.equal(spawns[0].options.detached, true);
  assert.equal(spawns[0].options.stdio, 'ignore');
  assert.equal(quitCalls, 0);
  assert.ok(fs.existsSync(afterDownload.cachedPath));
  assert.ok(states.some((item) => item.state === UPDATE_STATES.VERIFYING));
});

test('UpdateManager portable flow stages zip, copies helper and quits after detached spawn', async (t) => {
  const tempRoot = makeTempDir('dsh-updater-portable-');
  t.after(() => removeDirSafe(tempRoot));
  const userDataDir = path.join(tempRoot, 'userData');
  const execDir = path.join(tempRoot, 'portable');
  const tempUpdaterRoot = path.join(tempRoot, 'updater-tmp');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(execDir, { recursive: true });
  fs.mkdirSync(tempUpdaterRoot, { recursive: true });
  fs.writeFileSync(path.join(execDir, 'portable.flag'), '');
  const fakeHostExe = path.join(tempRoot, 'fake-host.exe');
  fs.writeFileSync(fakeHostExe, 'fake-host-binary');
  const runtimeSourceDir = path.join(tempRoot, 'electron-dist');
  fs.mkdirSync(runtimeSourceDir, { recursive: true });
  fs.mkdirSync(path.join(runtimeSourceDir, 'locales'), { recursive: true });
  fs.writeFileSync(path.join(runtimeSourceDir, 'ffmpeg.dll'), 'dll');
  fs.writeFileSync(path.join(runtimeSourceDir, 'icudtl.dat'), 'dat');
  fs.writeFileSync(path.join(runtimeSourceDir, 'snapshot_blob.bin'), 'bin');
  fs.writeFileSync(path.join(runtimeSourceDir, 'resources.pak'), 'pak');
  fs.writeFileSync(path.join(runtimeSourceDir, 'should-not-copy.exe'), 'exe');
  fs.writeFileSync(path.join(runtimeSourceDir, 'ca.pem'), 'ca');
  fs.writeFileSync(path.join(runtimeSourceDir, 'locales', 'zh-CN.pak'), 'nested-pak');

  const zipBytes = buildZipBuffer([
    { name: 'Harness.exe', data: Buffer.from('NEW-EXE'), method: 0 },
    { name: 'resources/app.asar', data: Buffer.from('NEW-ASAR'), method: 8 },
    { name: 'locales/zh.pak', data: Buffer.from('NEW-LOCALE'), method: 8 },
  ]);
  const zipSha = sha256Hex(zipBytes);
  let checkQuery = null;

  const server = await startHttpServer((req, res) => {
    if (req.url.startsWith('/updates/check')) {
      checkQuery = new URL(req.url, 'http://127.0.0.1');
      const payload = makeUpdatePayload({
        artifactId: 'art_zip',
        filename: 'jizai-harness-win7-0.2.1-portable-x64.zip',
        targetKey: 'win-x64-portable-zip',
        bytes: zipBytes,
        sha256: zipSha,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    if (req.url.startsWith('/updates/artifacts/art_zip/download')) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(zipBytes.length),
      });
      res.end(zipBytes);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }));
  });
  t.after(() => server.close());

  const spawns = [];
  let quitCalls = 0;
  const fakeApp = {
    isPackaged: true,
    getVersion: () => '0.1.1',
    getPath: (name) => {
      if (name === 'userData') return userDataDir;
      if (name === 'exe') return path.join(execDir, 'Harness.exe');
      return userDataDir;
    },
    quit: () => {
      quitCalls += 1;
    },
  };

  let extractOptions = null;
  const manager = new UpdateManager({
    app: fakeApp,
    getRuntimeConfig: () => ({ serverUrl: server.url, clientKey: 'k-portable-key', caPem: null }),
    portableInfo: { isPortable: true, execDir, userDataDir },
    userDataDir,
    execDir,
    exeName: 'Harness.exe',
    execPath: fakeHostExe,
    runtimeSourceDir,
    helperSourcePath: path.join(__dirname, '..', 'src', 'portable-apply.js'),
    extractZip: (zipPath, destDir, options) => {
      extractOptions = options;
      return extractZip(zipPath, destDir, options);
    },
    tempRoot: tempUpdaterRoot,
    spawnImpl: (command, args, options) => {
      spawns.push({ command, args, options });
      return { unref: () => {} };
    },
  });

  assert.equal(manager.targetKey, TARGET_KEYS.WIN_PORTABLE_ZIP);
  const afterCheck = await manager.check();
  assert.equal(afterCheck.state, UPDATE_STATES.AVAILABLE);
  assert.equal(checkQuery.searchParams.get('targetKey'), 'win-x64-portable-zip');
  assert.equal(checkQuery.searchParams.get('appVersion'), '0.1.1');
  assert.equal(checkQuery.searchParams.get('revision'), '0');

  const afterDownload = await manager.download();
  assert.equal(afterDownload.state, UPDATE_STATES.READY);
  assert.equal(afterDownload.sha256Verified, true);

  const afterInstall = await manager.install();
  assert.equal(afterInstall.state, UPDATE_STATES.INSTALLING);
  assert.equal(afterInstall.installerLaunched, true);
  assert.ok(extractOptions && Number(extractOptions.maxTotalBytes) > 0);
  assert.equal(quitCalls, 1);
  assert.equal(spawns.length, 1);
  assert.equal(path.basename(spawns[0].command), 'updater-host.exe');
  assert.deepEqual(spawns[0].args, ['portable-apply.js', 'apply-plan.json']);
  assert.equal(spawns[0].options.detached, true);
  assert.equal(spawns[0].options.stdio, 'ignore');
  assert.equal(spawns[0].options.env.ELECTRON_RUN_AS_NODE, '1');

  const updaterDir = path.dirname(spawns[0].command);
  assert.ok(path.basename(updaterDir).startsWith('dsh-win7-updater-'));
  assert.ok(fs.existsSync(path.join(updaterDir, 'updater-host.exe')));
  assert.ok(fs.existsSync(path.join(updaterDir, 'portable-apply.js')));
  for (const runtimeFile of ['ffmpeg.dll', 'icudtl.dat', 'snapshot_blob.bin', 'resources.pak']) {
    assert.ok(fs.existsSync(path.join(updaterDir, runtimeFile)), `expected runtime file ${runtimeFile}`);
  }
  assert.equal(fs.existsSync(path.join(updaterDir, 'should-not-copy.exe')), false);
  assert.equal(fs.existsSync(path.join(updaterDir, 'ca.pem')), false);
  assert.equal(fs.existsSync(path.join(updaterDir, 'locales')), false);
  const plan = JSON.parse(fs.readFileSync(path.join(updaterDir, 'apply-plan.json'), 'utf8'));
  assert.equal(plan.execDir, execDir);
  assert.equal(plan.exeName, 'Harness.exe');
  assert.equal(plan.pid, process.pid);
  assert.equal(plan.stagingDir, path.join(execDir, '.update-staging'));
  assert.equal(plan.backupDir, path.join(execDir, '.update-backup'));
  assert.equal(plan.resultPath, path.join(userDataDir, 'updates', 'last-apply-result.json'));

  const stagingDir = path.join(execDir, '.update-staging');
  assert.equal(fs.readFileSync(path.join(stagingDir, 'Harness.exe'), 'utf8'), 'NEW-EXE');
  assert.equal(fs.readFileSync(path.join(stagingDir, 'resources', 'app.asar'), 'utf8'), 'NEW-ASAR');
  assert.equal(fs.readFileSync(path.join(stagingDir, 'locales', 'zh.pak'), 'utf8'), 'NEW-LOCALE');
  assert.ok(fs.existsSync(path.join(execDir, 'portable.flag')));
});

test('UpdateManager startupCleanup removes stale updater temp dirs and reads last apply result', async (t) => {
  const tempRoot = makeTempDir('dsh-updater-cleanup-');
  t.after(() => removeDirSafe(tempRoot));
  const userDataDir = path.join(tempRoot, 'userData');
  fs.mkdirSync(path.join(userDataDir, 'updates'), { recursive: true });
  fs.writeFileSync(
    path.join(userDataDir, 'updates', 'last-apply-result.json'),
    JSON.stringify({ ok: true, phase: 'C', version: '0.2.1' }),
    'utf8',
  );

  const tempUpdaterRoot = path.join(tempRoot, 'tmp');
  fs.mkdirSync(tempUpdaterRoot, { recursive: true });
  const staleDir = path.join(tempUpdaterRoot, 'dsh-win7-updater-stale1');
  const unrelatedDir = path.join(tempUpdaterRoot, 'other-folder');
  fs.mkdirSync(staleDir, { recursive: true });
  fs.mkdirSync(unrelatedDir, { recursive: true });
  fs.writeFileSync(path.join(staleDir, 'updater-host.exe'), 'stale');

  const removedDirect = await cleanupStaleUpdaterDirs(tempUpdaterRoot);
  assert.equal(removedDirect.length, 1);
  assert.equal(fs.existsSync(staleDir), false);
  assert.equal(fs.existsSync(unrelatedDir), true);
  assert.deepEqual(readLastApplyResult(userDataDir), { ok: true, phase: 'C', version: '0.2.1' });

  const secondStale = path.join(tempUpdaterRoot, 'dsh-win7-updater-stale2');
  fs.mkdirSync(secondStale, { recursive: true });
  const manager = new UpdateManager({
    app: { getVersion: () => '0.1.1', getPath: () => userDataDir, quit: () => {} },
    getRuntimeConfig: () => ({ serverUrl: 'https://127.0.0.1', clientKey: 'k-fixture', caPem: null }),
    portableInfo: { isPortable: false, execDir: tempRoot, userDataDir: null },
    userDataDir,
    execDir: tempRoot,
    exeName: 'Harness.exe',
    tempRoot: tempUpdaterRoot,
  });
  const cleanupResult = await manager.startupCleanup();
  assert.equal(cleanupResult.removed.length, 1);
  assert.equal(fs.existsSync(secondStale), false);
  assert.equal(manager.getSnapshot().lastApplyResult.ok, true);
});

test('UpdateManager NSIS spawn error and non-zero exit recover state without crashing main process', async (t) => {
  const tempRoot = makeTempDir('dsh-updater-nsis-recover-');
  t.after(() => removeDirSafe(tempRoot));
  const userDataDir = path.join(tempRoot, 'userData');
  const execDir = path.join(tempRoot, 'install');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(execDir, { recursive: true });
  const installerBytes = Buffer.from('MZ-fake-nsis-installer-recover');
  const installerPath = path.join(tempRoot, 'setup.exe');
  fs.writeFileSync(installerPath, installerBytes);
  const installerSha = sha256Hex(installerBytes);
  const release = {
    releaseId: 'rel_nsis_recover',
    appVersion: '0.2.1',
    revision: 0,
    displayVersion: '0.2.1',
    releaseNotes: 'recover',
    artifact: {
      artifactId: 'art_nsis_recover',
      targetKey: 'win-x64-nsis',
      filename: 'setup.exe',
      sizeBytes: installerBytes.length,
      sha256: installerSha,
      downloadPath: '/updates/artifacts/art_nsis_recover/download',
    },
  };
  let quitCalls = 0;
  const fakeApp = {
    isPackaged: true,
    getVersion: () => '0.1.1',
    getPath: (name) => {
      if (name === 'userData') return userDataDir;
      if (name === 'exe') return path.join(execDir, 'Harness.exe');
      return userDataDir;
    },
    quit: () => { quitCalls += 1; },
  };
  const spawnChildren = [];
  let spawnCalls = 0;
  const makeManager = () => new UpdateManager({
    app: fakeApp,
    getRuntimeConfig: () => ({ serverUrl: 'https://example.invalid', clientKey: 'k-fixture', caPem: null }),
    portableInfo: { isPortable: false, execDir, userDataDir: null },
    userDataDir,
    execDir,
    exeName: 'Harness.exe',
    appVersion: '0.1.1',
    checkForUpdate: async () => ({ updateAvailable: true, isRollback: false, release }),
    downloadArtifact: async () => ({
      cachedPath: installerPath,
      metaPath: `${installerPath}.meta.json`,
      sha256: installerSha,
      sizeBytes: installerBytes.length,
      reused: true,
      verified: true,
    }),
    spawnImpl: () => {
      spawnCalls += 1;
      const child = new EventEmitter();
      child.unref = () => {};
      spawnChildren.push(child);
      return child;
    },
  });

  // Non-zero exit (user cancelled NSIS wizard) -> READY, installerLaunched=false, can relaunch.
  const cancelManager = makeManager();
  await cancelManager.check();
  await cancelManager.download();
  const installing = await cancelManager.install();
  assert.equal(installing.state, UPDATE_STATES.INSTALLING);
  assert.equal(installing.installerLaunched, true);
  assert.equal(spawnCalls, 1);
  spawnChildren[0].emit('exit', 1, null);
  const afterCancel = cancelManager.getSnapshot();
  assert.equal(afterCancel.state, UPDATE_STATES.READY);
  assert.equal(afterCancel.installerLaunched, false);
  assert.equal(afterCancel.sha256Verified, true);
  assert.equal(quitCalls, 0);
  const relaunched = await cancelManager.install();
  assert.equal(relaunched.state, UPDATE_STATES.INSTALLING);
  assert.equal(relaunched.installerLaunched, true);
  assert.equal(spawnCalls, 2);

  // Async spawn error must be caught (no uncaught 'error' crash) and expose ERROR state.
  const errorManager = makeManager();
  await errorManager.check();
  await errorManager.download();
  await errorManager.install();
  spawnChildren[spawnChildren.length - 1].emit('error', new Error('EACCES antivirus blocked'));
  const afterError = errorManager.getSnapshot();
  assert.equal(afterError.state, UPDATE_STATES.ERROR);
  assert.equal(afterError.installerLaunched, false);
  assert.match(afterError.error, /无法启动安装向导/);
});

async function preparePortableManager(t, spawnImpl, extraOptions = {}) {
  const tempRoot = makeTempDir('dsh-updater-portable-handshake-');
  t.after(() => removeDirSafe(tempRoot));
  const userDataDir = path.join(tempRoot, 'userData');
  const execDir = path.join(tempRoot, 'portable');
  const tempUpdaterRoot = path.join(tempRoot, 'updater-tmp');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(execDir, { recursive: true });
  fs.mkdirSync(tempUpdaterRoot, { recursive: true });
  fs.writeFileSync(path.join(execDir, 'portable.flag'), '');
  const fakeHostExe = path.join(tempRoot, 'fake-host.exe');
  fs.writeFileSync(fakeHostExe, 'fake-host-binary');
  const runtimeSourceDir = path.join(tempRoot, 'electron-dist');
  fs.mkdirSync(runtimeSourceDir, { recursive: true });
  const zipBytes = buildZipBuffer([
    { name: 'Harness.exe', data: Buffer.from('NEW-EXE'), method: 0 },
    { name: 'resources/app.asar', data: Buffer.from('NEW-ASAR'), method: 8 },
  ]);
  const zipPath = path.join(tempRoot, 'update.zip');
  fs.writeFileSync(zipPath, zipBytes);
  const zipSha = sha256Hex(zipBytes);
  const release = {
    releaseId: 'rel_portable_handshake',
    appVersion: '0.2.1',
    revision: 0,
    displayVersion: '0.2.1',
    releaseNotes: 'handshake',
    artifact: {
      artifactId: 'art_portable_handshake',
      targetKey: 'win-x64-portable-zip',
      filename: 'portable.zip',
      sizeBytes: zipBytes.length,
      sha256: zipSha,
      downloadPath: '/updates/artifacts/art_portable_handshake/download',
    },
  };
  const spawns = [];
  let quitCalls = 0;
  const fakeApp = {
    isPackaged: true,
    getVersion: () => '0.1.1',
    getPath: (name) => {
      if (name === 'userData') return userDataDir;
      if (name === 'exe') return path.join(execDir, 'Harness.exe');
      return userDataDir;
    },
    quit: () => { quitCalls += 1; },
  };
  const manager = new UpdateManager(Object.assign({
    app: fakeApp,
    getRuntimeConfig: () => ({ serverUrl: 'https://example.invalid', clientKey: 'k-fixture', caPem: null }),
    portableInfo: { isPortable: true, execDir, userDataDir },
    userDataDir,
    execDir,
    exeName: 'Harness.exe',
    appVersion: '0.1.1',
    execPath: fakeHostExe,
    runtimeSourceDir,
    helperSourcePath: path.join(__dirname, '..', 'src', 'portable-apply.js'),
    tempRoot: tempUpdaterRoot,
    checkForUpdate: async () => ({ updateAvailable: true, isRollback: false, release }),
    downloadArtifact: async () => ({
      cachedPath: zipPath,
      metaPath: `${zipPath}.meta.json`,
      sha256: zipSha,
      sizeBytes: zipBytes.length,
      reused: true,
      verified: true,
    }),
    extractZip: (z, dest, options) => extractZip(z, dest, options),
    spawnImpl: (command, args, options) => {
      const child = spawnImpl(command, args, options, spawns.length);
      spawns.push({ command, args, options });
      return child;
    },
  }, extraOptions));
  await manager.check();
  await manager.download();
  return {
    manager,
    spawns,
    execDir,
    getQuitCalls: () => quitCalls,
    readPlan() {
      const updaterDir = spawns[spawns.length - 1].options.cwd;
      return JSON.parse(fs.readFileSync(path.join(updaterDir, 'apply-plan.json'), 'utf8'));
    },
  };
}

async function waitUntil(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('UpdateManager portable waits for helper.ready handshake before quitting main process', async (t) => {
  const children = [];
  const fixture = await preparePortableManager(t, () => {
    const child = new EventEmitter();
    child.unref = () => {};
    children.push(child);
    return child;
  });
  assert.equal(fixture.manager.helperReadyTimeoutMs, 15000);
  const installPromise = fixture.manager.install();
  await waitUntil(() => fixture.spawns.length === 1, 2000, 'helper spawn');
  const plan = fixture.readPlan();
  const updaterDir = fixture.spawns[0].options.cwd;
  assert.equal(plan.readyPath, path.join(updaterDir, 'helper.ready'));
  assert.equal(fixture.getQuitCalls(), 0, 'must not quit before helper handshake');
  const beforeReady = fixture.manager.getSnapshot();
  assert.equal(beforeReady.state, UPDATE_STATES.INSTALLING);
  assert.equal(beforeReady.installerLaunched, false);

  fs.writeFileSync(plan.readyPath, JSON.stringify({ pid: process.pid, readyAt: Date.now() }), 'utf8');
  const afterInstall = await installPromise;
  assert.equal(afterInstall.state, UPDATE_STATES.INSTALLING);
  assert.equal(afterInstall.installerLaunched, true);
  assert.equal(fixture.getQuitCalls(), 1);
  assert.equal(children.length, 1);
});

test('UpdateManager portable aborts without quitting when helper emits error or times out before ready', async (t) => {
  const children = [];
  const errorFixture = await preparePortableManager(t, () => {
    const child = new EventEmitter();
    child.unref = () => {};
    children.push(child);
    return child;
  });
  const errorInstall = errorFixture.manager.install();
  await waitUntil(() => errorFixture.spawns.length === 1, 2000, 'error helper spawn');
  const errorUpdaterDir = errorFixture.spawns[0].options.cwd;
  children[0].emit('error', new Error('EACCES blocked helper'));
  await assert.rejects(() => errorInstall, /无法启动更新辅助程序/);
  assert.equal(errorFixture.getQuitCalls(), 0);
  const errorSnapshot = errorFixture.manager.getSnapshot();
  assert.equal(errorSnapshot.state, UPDATE_STATES.ERROR);
  assert.equal(errorSnapshot.installerLaunched, false);
  assert.equal(fs.existsSync(errorUpdaterDir), false, 'updater temp dir must be cleaned on helper error');

  const timeoutFixture = await preparePortableManager(t, () => {
    const child = new EventEmitter();
    child.unref = () => {};
    return child;
  }, { helperReadyTimeoutMs: 120 });
  const timeoutInstall = timeoutFixture.manager.install();
  await waitUntil(() => timeoutFixture.spawns.length === 1, 2000, 'timeout helper spawn');
  const timeoutUpdaterDir = timeoutFixture.spawns[0].options.cwd;
  await assert.rejects(() => timeoutInstall, /等待更新辅助程序就绪超时/);
  assert.equal(timeoutFixture.getQuitCalls(), 0);
  const timeoutSnapshot = timeoutFixture.manager.getSnapshot();
  assert.equal(timeoutSnapshot.state, UPDATE_STATES.ERROR);
  assert.equal(timeoutSnapshot.installerLaunched, false);
  assert.equal(fs.existsSync(timeoutUpdaterDir), false, 'updater temp dir must be cleaned on handshake timeout');
  assert.equal(
    fs.existsSync(path.join(timeoutFixture.execDir, '.update-staging')),
    false,
    '.update-staging must be cleaned on handshake timeout',
  );
  assert.equal(
    fs.existsSync(path.join(errorFixture.execDir, '.update-staging')),
    false,
    '.update-staging must be cleaned on helper launch error',
  );
});

test('gap 9: portable helper timeout writes helper.cancel, kills helper pid, confirms exit before cleaning staging/updater dirs', async (t) => {
  const realHelper = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  t.after(() => {
    try { process.kill(realHelper.pid); } catch (_) {}
  });
  const killEvents = [];
  let capturedCancelPath = '';
  const fixture = await preparePortableManager(t, (command, args, options) => {
    capturedCancelPath = path.join(options.cwd, 'helper.cancel');
    const child = new EventEmitter();
    child.pid = realHelper.pid;
    child.unref = () => {};
    return child;
  }, {
    helperReadyTimeoutMs: 120,
    killProcess: (pid) => {
      killEvents.push({
        pid,
        cancelExists: fs.existsSync(capturedCancelPath),
        cancelContent: fs.existsSync(capturedCancelPath)
          ? fs.readFileSync(capturedCancelPath, 'utf8')
          : '',
        stagingExists: fs.existsSync(path.join(fixture.execDir, '.update-staging')),
      });
      process.kill(pid);
    },
  });
  const installPromise = fixture.manager.install();
  await waitUntil(() => fixture.spawns.length === 1, 2000, 'cancel helper spawn');
  const plan = fixture.readPlan();
  const updaterDir = fixture.spawns[0].options.cwd;
  assert.equal(plan.cancelPath, path.join(updaterDir, 'helper.cancel'));
  await assert.rejects(() => installPromise, /等待更新辅助程序就绪超时/);
  assert.equal(killEvents.length, 1);
  assert.equal(killEvents[0].pid, realHelper.pid);
  assert.equal(killEvents[0].cancelExists, true, 'helper.cancel must exist before kill(pid)');
  assert.match(killEvents[0].cancelContent, /helper_aborted/);
  assert.equal(killEvents[0].stagingExists, true, 'staging cleanup must happen after kill');
  assert.equal(fs.existsSync(updaterDir), false);
  assert.equal(fs.existsSync(path.join(fixture.execDir, '.update-staging')), false);
  await new Promise((resolve) => {
    if (realHelper.exitCode !== null) { resolve(); return; }
    const timer = setTimeout(resolve, 1000);
    realHelper.once('exit', () => { clearTimeout(timer); resolve(); });
  });
});

test('gap 9: NSIS install ignores repeated clicks while installerLaunched is true and concurrent install calls', async (t) => {
  const tempRoot = makeTempDir('dsh-updater-nsis-reentry-');
  t.after(() => removeDirSafe(tempRoot));
  const userDataDir = path.join(tempRoot, 'userData');
  const execDir = path.join(tempRoot, 'install');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(execDir, { recursive: true });
  const installerBytes = Buffer.from('MZ-fake-nsis-reentry-installer');
  const installerPath = path.join(tempRoot, 'setup-reentry.exe');
  fs.writeFileSync(installerPath, installerBytes);
  const installerSha = sha256Hex(installerBytes);
  const release = {
    releaseId: 'rel_nsis_reentry',
    appVersion: '0.2.1',
    revision: 0,
    displayVersion: '0.2.1',
    releaseNotes: 'reentry',
    artifact: {
      artifactId: 'art_nsis_reentry',
      targetKey: 'win-x64-nsis',
      filename: 'setup-reentry.exe',
      sizeBytes: installerBytes.length,
      sha256: installerSha,
      downloadPath: '/updates/artifacts/art_nsis_reentry/download',
    },
  };
  let spawnCalls = 0;
  const children = [];
  const fakeApp = {
    isPackaged: true,
    getVersion: () => '0.1.1',
    getPath: (name) => {
      if (name === 'userData') return userDataDir;
      if (name === 'exe') return path.join(execDir, 'Harness.exe');
      return userDataDir;
    },
    quit: () => {},
  };
  let verifyDelayMs = 0;
  const manager = new UpdateManager({
    app: fakeApp,
    getRuntimeConfig: () => ({ serverUrl: 'https://example.invalid', clientKey: 'k-fixture', caPem: null }),
    portableInfo: { isPortable: false, execDir, userDataDir: null },
    userDataDir,
    execDir,
    exeName: 'Harness.exe',
    appVersion: '0.1.1',
    checkForUpdate: async () => ({ updateAvailable: true, isRollback: false, release }),
    downloadArtifact: async () => ({
      cachedPath: installerPath,
      metaPath: `${installerPath}.meta.json`,
      sha256: installerSha,
      sizeBytes: installerBytes.length,
      reused: true,
      verified: true,
    }),
    sha256File: async () => {
      if (verifyDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, verifyDelayMs));
      return installerSha;
    },
    spawnImpl: () => {
      spawnCalls += 1;
      const child = new EventEmitter();
      child.unref = () => {};
      children.push(child);
      return child;
    },
  });
  await manager.check();
  await manager.download();

  verifyDelayMs = 30;
  const [first, second] = await Promise.all([manager.install(), manager.install()]);
  assert.equal(spawnCalls, 1, 'concurrent double click must spawn only one NSIS wizard');
  assert.equal(manager.getSnapshot().state, UPDATE_STATES.INSTALLING);
  assert.equal(manager.getSnapshot().installerLaunched, true);
  assert.ok(first && second);

  verifyDelayMs = 0;
  const third = await manager.install();
  assert.equal(spawnCalls, 1, 'repeated install while wizard is launched must not spawn again');
  assert.equal(third.state, UPDATE_STATES.INSTALLING);
  assert.equal(third.installerLaunched, true);

  // Only after the wizard exits/cancels and state returns to READY can a new wizard launch.
  children[0].emit('exit', 1, null);
  assert.equal(manager.getSnapshot().state, UPDATE_STATES.READY);
  assert.equal(manager.getSnapshot().installerLaunched, false);
  await manager.install();
  assert.equal(spawnCalls, 2);
});

test('updater renderer displays sanitized last apply failure/rollback status and disables NSIS launch button', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'updater.js'), 'utf8');
  const elements = {};
  const makeClassList = () => {
    const classes = new Set(['hidden']);
    return {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        if (force === undefined) {
          if (classes.has(name)) { classes.delete(name); return false; }
          classes.add(name);
          return true;
        }
        if (force) classes.add(name);
        else classes.delete(name);
        return Boolean(force);
      },
    };
  };
  const document = {
    getElementById: (id) => {
      if (!elements[id]) {
        elements[id] = {
          id,
          textContent: '',
          disabled: false,
          style: {},
          listeners: {},
          classList: makeClassList(),
          addEventListener(type, handler) {
            if (!this.listeners[type]) this.listeners[type] = [];
            this.listeners[type].push(handler);
          },
        };
      }
      return elements[id];
    },
  };
  const state = {
    state: 'installing',
    targetKey: 'win-x64-nsis',
    isPortable: false,
    currentVersion: { displayVersion: '0.1.1' },
    updateAvailable: true,
    isRollback: false,
    release: { displayVersion: '0.2.1', releaseNotes: 'notes', artifact: { sizeBytes: 10 } },
    progress: { receivedBytes: 10, totalBytes: 10, percent: 100 },
    sha256Verified: true,
    cachedPath: 'setup.exe',
    installerLaunched: true,
    error: '',
    lastApplyResult: {
      ok: false,
      phase: 'C_launch',
      rolledBack: true,
      partialRollback: false,
      version: '0.2.1',
      error: '新版本启动失败，已自动回滚至旧版本：EACCES <path>',
    },
  };
  const fakeUpdater = {
    getState: () => Promise.resolve(state),
    onState: () => {},
    download: () => Promise.resolve(state),
    cancelDownload: () => Promise.resolve({ cancelled: false }),
    install: () => Promise.resolve({ ok: true }),
    openPackageDir: () => Promise.resolve({ ok: true }),
    close: () => Promise.resolve({ ok: true }),
  };
  vm.runInNewContext(source, {
    window: { win7Updater: fakeUpdater },
    document,
    console,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const installBtn = elements['install-btn'];
  assert.equal(installBtn.disabled, true, 'NSIS installing button must stay disabled');
  assert.equal(installBtn.textContent, '安装向导已启动');
  assert.match(elements['state-banner'].textContent, /上次更新失败/);
  assert.match(elements['state-banner'].textContent, /已自动回滚至旧版本/);
  assert.match(elements['error-message'].textContent, /新版本启动失败/);
  assert.equal(elements['error-message'].classList.contains('hidden'), false);
});

test('GB-4: updater renderer works with real masked snapshot using hasCachedPackage and never reads stripped cachedPath', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'updater.js'), 'utf8');
  const makeRawState = (overrides) => Object.assign({
    state: 'ready',
    targetKey: 'win-x64-nsis',
    isPortable: false,
    currentVersion: { appVersion: '0.1.1', revision: 0, displayVersion: '0.1.1' },
    updateAvailable: true,
    isRollback: false,
    release: {
      displayVersion: '0.2.1',
      releaseNotes: 'notes',
      artifact: { artifactId: 'art_snapshot', filename: 'setup.exe', sizeBytes: 100 },
    },
    progress: { receivedBytes: 100, totalBytes: 100, percent: 100 },
    sha256Verified: true,
    cachedPath: 'C:\\Program Files\\Harness\\updates\\setup.exe',
    installerLaunched: false,
    error: '',
    updatedAt: 1700000000000,
  }, overrides || {});

  const runRenderer = async (rawState, overrides) => {
    const snapshot = toRendererUpdaterSnapshot(rawState);
    assert.equal(snapshot.cachedPath, undefined, 'masked snapshot must not expose cachedPath');
    assert.equal(snapshot.hasCachedPackage, Boolean(rawState.cachedPath));
    assert.equal(JSON.stringify(snapshot).includes('Program Files'), false);
    const elements = {};
    const makeClassList = () => {
      const classes = new Set(['hidden']);
      return {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        contains: (name) => classes.has(name),
        toggle: (name, force) => {
          if (force === undefined) {
            if (classes.has(name)) { classes.delete(name); return false; }
            classes.add(name);
            return true;
          }
          if (force) classes.add(name);
          else classes.delete(name);
          return Boolean(force);
        },
      };
    };
    const document = {
      getElementById: (id) => {
        if (!elements[id]) {
          elements[id] = {
            id,
            textContent: '',
            disabled: false,
            style: {},
            listeners: {},
            classList: makeClassList(),
            addEventListener(type, handler) {
              if (!this.listeners[type]) this.listeners[type] = [];
              this.listeners[type].push(handler);
            },
          };
        }
        return elements[id];
      },
    };
    let installCalls = 0;
    let openDirCalls = 0;
    let stateListener = null;
    const fakeUpdater = Object.assign({
      getState: () => Promise.resolve(snapshot),
      onState: (callback) => { stateListener = callback; },
      download: () => Promise.resolve(snapshot),
      cancelDownload: () => Promise.resolve({ cancelled: false }),
      install: () => {
        installCalls += 1;
        return Promise.resolve({ ok: true, snapshot });
      },
      openPackageDir: () => {
        openDirCalls += 1;
        return Promise.resolve({ ok: true });
      },
      close: () => Promise.resolve({ ok: true }),
    }, overrides || {});
    vm.runInNewContext(source, {
      window: { win7Updater: fakeUpdater },
      document,
      console,
    });
    await new Promise((resolve) => setImmediate(resolve));
    return {
      elements,
      snapshot,
      emit: (next) => { if (stateListener) stateListener(next); },
      getInstallCalls: () => installCalls,
      getOpenDirCalls: () => openDirCalls,
    };
  };

  // (a) ready with real masked snapshot exposes install + open-dir and install actually invokes IPC.
  const ready = await runRenderer(makeRawState({ state: 'ready' }));
  assert.equal(ready.elements['install-btn'].classList.contains('hidden'), false);
  assert.equal(ready.elements['install-btn'].disabled, false);
  assert.equal(ready.elements['install-btn'].textContent, '启动安装向导');
  assert.equal(ready.elements['open-dir-btn'].classList.contains('hidden'), false);
  assert.equal(ready.elements['open-dir-btn'].disabled, false);
  await ready.elements['install-btn'].listeners.click[0]();
  assert.equal(ready.getInstallCalls(), 1, 'clicking install on ready masked snapshot must invoke win7Updater.install');
  assert.equal(ready.elements['install-btn'].disabled, false, 'button re-enables after install IPC resolves');
  await ready.elements['open-dir-btn'].listeners.click[0]();
  assert.equal(ready.getOpenDirCalls(), 1);

  // (b) error with cached package: download hidden (no re-download), install hidden, open-dir visible.
  const errorCached = await runRenderer(makeRawState({
    state: 'error',
    error: '安装失败，请重试',
    sha256Verified: true,
  }));
  assert.equal(errorCached.snapshot.hasCachedPackage, true);
  assert.equal(errorCached.elements['download-btn'].classList.contains('hidden'), true);
  assert.equal(errorCached.elements['install-btn'].classList.contains('hidden'), true);
  assert.equal(errorCached.elements['open-dir-btn'].classList.contains('hidden'), false);
  assert.equal(errorCached.elements['open-dir-btn'].disabled, false);
  assert.match(errorCached.elements['error-message'].textContent, /安装失败，请重试/);

  // (b2) error without cached package still offers re-download.
  const errorNoCache = await runRenderer(makeRawState({
    state: 'error',
    error: '下载失败，请重试',
    cachedPath: '',
    sha256Verified: false,
  }));
  assert.equal(errorNoCache.snapshot.hasCachedPackage, false);
  assert.equal(errorNoCache.elements['download-btn'].classList.contains('hidden'), false);
  assert.equal(errorNoCache.elements['download-btn'].disabled, false);
  assert.equal(errorNoCache.elements['download-btn'].textContent, '重新下载更新');
  assert.equal(errorNoCache.elements['install-btn'].classList.contains('hidden'), true);
  assert.equal(errorNoCache.elements['open-dir-btn'].classList.contains('hidden'), true);

  // (c) NSIS installing with masked snapshot: install button visible but disabled and cannot re-trigger IPC.
  const nsisInstalling = await runRenderer(makeRawState({
    state: 'installing',
    installerLaunched: true,
  }));
  assert.equal(nsisInstalling.elements['install-btn'].classList.contains('hidden'), false);
  assert.equal(nsisInstalling.elements['install-btn'].disabled, true);
  assert.equal(nsisInstalling.elements['install-btn'].textContent, '安装向导已启动');
  await nsisInstalling.elements['install-btn'].listeners.click[0]();
  assert.equal(nsisInstalling.getInstallCalls(), 0, 'NSIS installing button must not trigger a second install IPC');
  assert.equal(nsisInstalling.elements['open-dir-btn'].classList.contains('hidden'), false);
});
