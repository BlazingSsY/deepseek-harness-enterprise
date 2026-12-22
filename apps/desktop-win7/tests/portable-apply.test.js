'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const childProcess = require('child_process');
const { EventEmitter } = require('events');

const { crc32, extractZip, extractZipBuffer, parseZipEntries } = require('../src/zip-extractor');
const {
  PRESERVE_SET,
  isPreservedName,
  applyPlan,
} = require('../src/portable-apply');
const { copyUpdaterHostRuntime } = require('../src/update-manager');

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
    const externalAttrs = entry.externalAttrs || 0;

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
    centralHeader.writeUInt32LE(externalAttrs, 38);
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

function createOldInstall(execDir) {
  fs.mkdirSync(path.join(execDir, 'resources'), { recursive: true });
  fs.mkdirSync(path.join(execDir, 'locales'), { recursive: true });
  fs.mkdirSync(path.join(execDir, 'userData'), { recursive: true });
  fs.mkdirSync(path.join(execDir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(execDir, 'TestApp.exe'), 'OLD-EXE');
  fs.writeFileSync(path.join(execDir, 'resources', 'app.asar'), 'OLD-ASAR');
  fs.writeFileSync(path.join(execDir, 'locales', 'zh.pak'), 'OLD-LOCALE');
  fs.writeFileSync(path.join(execDir, 'old-only.txt'), 'OLD-ONLY');
  fs.writeFileSync(path.join(execDir, 'portable.flag'), 'OLD-FLAG');
  fs.writeFileSync(path.join(execDir, 'userData', 'settings.json'), '{"theme":"dark"}');
  fs.writeFileSync(path.join(execDir, 'data', 'cache.txt'), 'user-data-content');
  fs.writeFileSync(path.join(execDir, 'win7-client.config.json'), '{"serverUrl":"https://old.example"}');
  fs.writeFileSync(path.join(execDir, 'ca.pem'), '-----BEGIN CERTIFICATE-----OLD');
}

function createStaging(stagingDir, includePortableFlag) {
  fs.mkdirSync(path.join(stagingDir, 'resources'), { recursive: true });
  fs.mkdirSync(path.join(stagingDir, 'locales'), { recursive: true });
  fs.writeFileSync(path.join(stagingDir, 'TestApp.exe'), 'NEW-EXE');
  fs.writeFileSync(path.join(stagingDir, 'resources', 'app.asar'), 'NEW-ASAR');
  fs.writeFileSync(path.join(stagingDir, 'locales', 'zh.pak'), 'NEW-LOCALE');
  fs.writeFileSync(path.join(stagingDir, 'new-only.txt'), 'NEW-ONLY');
  if (includePortableFlag) {
    fs.writeFileSync(path.join(stagingDir, 'portable.flag'), 'NEW-FLAG');
  }
}

test('zip-extractor supports Store and Deflate entries plus UTF-8 nested names', (t) => {
  const tempRoot = makeTempDir('dsh-zip-extract-');
  t.after(() => removeDirSafe(tempRoot));
  const binaryData = Buffer.concat([
    Buffer.from('deflate-data-'),
    Buffer.alloc(4096, 7),
    Buffer.from('-end'),
  ]);
  const zipBuffer = buildZipBuffer([
    { name: 'hello.txt', data: Buffer.from('hello store'), method: 0 },
    { name: 'nested/data.bin', data: binaryData, method: 8 },
    { name: '中文目录/说明.txt', data: Buffer.from('UTF-8 文件名内容', 'utf8'), method: 8 },
    { name: 'empty-dir/', data: Buffer.alloc(0), method: 0 },
  ]);

  const entries = parseZipEntries(zipBuffer);
  assert.equal(entries.length, 4);
  assert.equal(entries[1].method, 8);
  assert.equal(entries[1].isUtf8, true);

  const destDir = path.join(tempRoot, 'out');
  const extracted = extractZipBuffer(zipBuffer, destDir);
  assert.ok(extracted.includes('hello.txt'));
  assert.ok(extracted.includes('nested/data.bin'));
  assert.equal(fs.readFileSync(path.join(destDir, 'hello.txt'), 'utf8'), 'hello store');
  assert.deepEqual(fs.readFileSync(path.join(destDir, 'nested', 'data.bin')), binaryData);
  assert.equal(fs.readFileSync(path.join(destDir, '中文目录', '说明.txt'), 'utf8'), 'UTF-8 文件名内容');
  assert.equal(fs.statSync(path.join(destDir, 'empty-dir')).isDirectory(), true);

  const zipPath = path.join(tempRoot, 'package.zip');
  fs.writeFileSync(zipPath, zipBuffer);
  const destDir2 = path.join(tempRoot, 'out2');
  const extractedFromFile = extractZip(zipPath, destDir2);
  assert.ok(extractedFromFile.includes('nested/data.bin'));
  assert.equal(fs.readFileSync(path.join(destDir2, 'hello.txt'), 'utf8'), 'hello store');
});

test('zip-extractor blocks Zip-Slip traversal, absolute paths, drive paths and symlinks', (t) => {
  const tempRoot = makeTempDir('dsh-zip-slip-');
  t.after(() => removeDirSafe(tempRoot));
  const destDir = path.join(tempRoot, 'dest');
  const maliciousNames = [
    '../evil.txt',
    'nested/../../evil.txt',
    '/abs-evil.txt',
    '\\abs-evil.txt',
    'C:\\evil.txt',
    '..\\evil.txt',
  ];

  for (const name of maliciousNames) {
    const buffer = buildZipBuffer([{ name, data: Buffer.from('evil'), method: 0 }]);
    assert.throws(
      () => extractZipBuffer(buffer, destDir),
      /路径穿越|不安全的 ZIP 条目路径/,
      `expected rejection for ${name}`,
    );
  }

  const symlinkZip = buildZipBuffer([
    {
      name: 'link-to-evil',
      data: Buffer.from('../outside'),
      method: 0,
      externalAttrs: (0o120777 << 16) >>> 0,
    },
  ]);
  assert.throws(
    () => extractZipBuffer(symlinkZip, destDir),
    /符号链接/,
  );
  assert.equal(fs.existsSync(path.join(tempRoot, 'evil.txt')), false);
  assert.equal(fs.existsSync(path.join(tempRoot, 'dest', 'evil.txt')), false);
  assert.equal(fs.existsSync(path.join(tempRoot, 'abs-evil.txt')), false);
});

test('zip-extractor rejects Windows reserved device names and illegal colon segments', (t) => {
  const tempRoot = makeTempDir('dsh-zip-device-');
  t.after(() => removeDirSafe(tempRoot));
  const destDir = path.join(tempRoot, 'dest');
  const blockedNames = [
    'CON',
    'con.txt',
    'nested/NUL',
    'nested/aux.log',
    'PRN',
    'COM1',
    'nested/LPT9.txt',
    'dir/a:b.txt',
    'a:b',
  ];
  for (const name of blockedNames) {
    const buffer = buildZipBuffer([{ name, data: Buffer.from('blocked'), method: 0 }]);
    assert.throws(
      () => extractZipBuffer(buffer, destDir),
      /保留设备名|非法冒号|不安全的 ZIP 条目路径/,
      `expected rejection for reserved/colon name ${name}`,
    );
  }
  const allowedZip = buildZipBuffer([
    { name: 'console.txt', data: Buffer.from('ok-console'), method: 0 },
    { name: 'nested/com10.txt', data: Buffer.from('ok-com10'), method: 0 },
  ]);
  const allowedDest = path.join(tempRoot, 'allowed');
  extractZipBuffer(allowedZip, allowedDest);
  assert.equal(fs.readFileSync(path.join(allowedDest, 'console.txt'), 'utf8'), 'ok-console');
  assert.equal(fs.readFileSync(path.join(allowedDest, 'nested', 'com10.txt'), 'utf8'), 'ok-com10');
});

test('zip-extractor rejects Zip64 sentinels and enforces maxTotalBytes Zip-Bomb limit', (t) => {
  const tempRoot = makeTempDir('dsh-zip-bomb-');
  t.after(() => removeDirSafe(tempRoot));
  const destDir = path.join(tempRoot, 'dest');

  const normalZip = buildZipBuffer([
    { name: 'a.txt', data: Buffer.alloc(300, 65), method: 0 },
    { name: 'b.txt', data: Buffer.alloc(300, 66), method: 0 },
  ]);
  assert.throws(
    () => extractZipBuffer(normalZip, destDir, { maxTotalBytes: 500 }),
    (err) => err && err.code === 'zip_bomb_limit',
  );
  assert.equal(fs.existsSync(path.join(destDir, 'a.txt')), false);

  const deflatedBomb = buildZipBuffer([
    { name: 'zeros.bin', data: Buffer.alloc(8192, 0), method: 8 },
  ]);
  assert.throws(
    () => extractZipBuffer(deflatedBomb, path.join(tempRoot, 'dest2'), { maxTotalBytes: 1024 }),
    (err) => err && err.code === 'zip_bomb_limit',
  );

  const zip64Eocd = Buffer.from(buildZipBuffer([{ name: 'x.txt', data: Buffer.from('x'), method: 0 }]));
  zip64Eocd.writeUInt16LE(0xffff, zip64Eocd.length - 22 + 10);
  assert.throws(
    () => extractZipBuffer(zip64Eocd, path.join(tempRoot, 'dest3')),
    /Zip64/,
  );

  const zip64Central = Buffer.from(buildZipBuffer([{ name: 'y.txt', data: Buffer.from('y'), method: 0 }]));
  const centralOffset = zip64Central.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(centralOffset > 0);
  zip64Central.writeUInt32LE(0xffffffff, centralOffset + 20);
  assert.throws(
    () => extractZipBuffer(zip64Central, path.join(tempRoot, 'dest4')),
    /Zip64/,
  );
});

test('PRESERVE_SET protects user data and configuration files case-insensitively', () => {
  const expected = [
    'portable.flag',
    'userData',
    'data',
    'win7-client.config.json',
    'ca.pem',
    '.update-staging',
    '.update-backup',
  ];
  for (const name of expected) {
    assert.equal(PRESERVE_SET.has(name.toLowerCase()), true);
    assert.equal(isPreservedName(name), true);
    assert.equal(isPreservedName(name.toUpperCase()), true);
  }
  assert.equal(isPreservedName('Harness.exe'), false);
  assert.equal(isPreservedName('resources'), false);
});

test('portable-apply atomically replaces program files while preserving user data and config', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-apply-');
  t.after(() => removeDirSafe(tempRoot));
  const execDir = path.join(tempRoot, 'app');
  fs.mkdirSync(execDir, { recursive: true });
  createOldInstall(execDir);
  createStaging(path.join(execDir, '.update-staging'), true);

  const spawns = [];
  const hooks = {
    spawn: (command, args, options) => {
      spawns.push({ command, args, options });
      return { unref: () => {} };
    },
  };
  const previousRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
  process.env.ELECTRON_RUN_AS_NODE = '1';
  let result;
  try {
    result = await applyPlan(
      {
        execDir,
        exeName: 'TestApp.exe',
        pid: 999999999,
        timeoutMs: 2000,
        pollIntervalMs: 10,
        launch: true,
      },
      hooks,
    );
  } finally {
    if (previousRunAsNode === undefined) {
      delete process.env.ELECTRON_RUN_AS_NODE;
    } else {
      process.env.ELECTRON_RUN_AS_NODE = previousRunAsNode;
    }
  }

  assert.equal(result.ok, true);
  assert.equal(result.phase, 'C');
  assert.equal(result.launched, true);
  assert.equal(fs.readFileSync(path.join(execDir, 'TestApp.exe'), 'utf8'), 'NEW-EXE');
  assert.equal(fs.readFileSync(path.join(execDir, 'resources', 'app.asar'), 'utf8'), 'NEW-ASAR');
  assert.equal(fs.readFileSync(path.join(execDir, 'locales', 'zh.pak'), 'utf8'), 'NEW-LOCALE');
  assert.equal(fs.readFileSync(path.join(execDir, 'new-only.txt'), 'utf8'), 'NEW-ONLY');
  assert.equal(fs.existsSync(path.join(execDir, 'old-only.txt')), false);

  // Preserved entries stay intact (including the original portable.flag).
  assert.equal(fs.readFileSync(path.join(execDir, 'portable.flag'), 'utf8'), 'OLD-FLAG');
  assert.equal(fs.readFileSync(path.join(execDir, 'userData', 'settings.json'), 'utf8'), '{"theme":"dark"}');
  assert.equal(fs.readFileSync(path.join(execDir, 'data', 'cache.txt'), 'utf8'), 'user-data-content');
  assert.equal(
    fs.readFileSync(path.join(execDir, 'win7-client.config.json'), 'utf8'),
    '{"serverUrl":"https://old.example"}',
  );
  assert.equal(fs.readFileSync(path.join(execDir, 'ca.pem'), 'utf8'), '-----BEGIN CERTIFICATE-----OLD');

  assert.equal(fs.existsSync(path.join(execDir, '.update-backup')), false);
  assert.equal(fs.existsSync(path.join(execDir, '.update-staging')), false);

  const resultPath = path.join(execDir, 'userData', 'updates', 'last-apply-result.json');
  assert.ok(fs.existsSync(resultPath));
  const resultRecord = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  assert.equal(resultRecord.ok, true);
  assert.equal(resultRecord.phase, 'C');

  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].command, path.join(execDir, 'TestApp.exe'));
  assert.deepEqual(spawns[0].args, []);
  assert.equal(spawns[0].options.detached, true);
  assert.equal(spawns[0].options.stdio, 'ignore');
  assert.equal(spawns[0].options.env.ELECTRON_RUN_AS_NODE, undefined);
});

test('portable-apply cleans up updater temp directory after launching new version', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-updater-clean-');
  t.after(() => removeDirSafe(tempRoot));
  const execDir = path.join(tempRoot, 'app');
  fs.mkdirSync(execDir, { recursive: true });
  createOldInstall(execDir);
  createStaging(path.join(execDir, '.update-staging'), true);
  const updaterDir = path.join(tempRoot, 'dsh-win7-updater-cleanme');
  fs.mkdirSync(updaterDir, { recursive: true });
  fs.writeFileSync(path.join(updaterDir, 'updater-host.exe'), 'host');
  fs.writeFileSync(path.join(updaterDir, 'portable-apply.js'), 'helper');
  fs.writeFileSync(path.join(updaterDir, 'apply-plan.json'), '{}');
  fs.writeFileSync(path.join(updaterDir, 'ffmpeg.dll'), 'dll');

  const result = await applyPlan(
    {
      execDir,
      exeName: 'TestApp.exe',
      pid: 999999999,
      timeoutMs: 2000,
      pollIntervalMs: 10,
      launch: true,
      updaterDir,
    },
    { spawn: () => ({ unref: () => {} }) },
  );
  assert.equal(result.ok, true);
  assert.equal(result.launched, true);
  assert.equal(fs.existsSync(updaterDir), false);
});

test('portable-apply moves new portable.flag only when the original is missing', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-flag-');
  t.after(() => removeDirSafe(tempRoot));
  const execDir = path.join(tempRoot, 'app');
  fs.mkdirSync(execDir, { recursive: true });
  fs.writeFileSync(path.join(execDir, 'TestApp.exe'), 'OLD-EXE');
  fs.mkdirSync(path.join(execDir, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(execDir, 'resources', 'app.asar'), 'OLD-ASAR');
  createStaging(path.join(execDir, '.update-staging'), true);

  const result = await applyPlan(
    {
      execDir,
      exeName: 'TestApp.exe',
      pid: 999999999,
      timeoutMs: 2000,
      pollIntervalMs: 10,
      launch: false,
    },
    { spawn: () => ({ unref: () => {} }) },
  );
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(path.join(execDir, 'portable.flag'), 'utf8'), 'NEW-FLAG');
});

test('portable-apply rolls back 100% when Phase B fails and relaunches old version', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-rollback-');
  t.after(() => removeDirSafe(tempRoot));
  const execDir = path.join(tempRoot, 'app');
  fs.mkdirSync(execDir, { recursive: true });
  createOldInstall(execDir);
  createStaging(path.join(execDir, '.update-staging'), true);
  // Add deterministic entries that sort after the ones that succeed first.
  fs.writeFileSync(path.join(execDir, '.update-staging', 'aaa-new.txt'), 'NEW-A');
  fs.writeFileSync(path.join(execDir, '.update-staging', 'zzz-fail.txt'), 'NEW-Z');

  const spawns = [];
  const realRenameSync = fs.renameSync;
  const hooks = {
    renameSync: (from, to) => {
      if (path.basename(from) === 'zzz-fail.txt') {
        throw new Error('simulated Phase B rename failure');
      }
      realRenameSync(from, to);
    },
    spawn: (command, args, options) => {
      spawns.push({ command, args, options });
      return { unref: () => {} };
    },
  };

  const result = await applyPlan(
    {
      execDir,
      exeName: 'TestApp.exe',
      pid: 999999999,
      timeoutMs: 2000,
      pollIntervalMs: 10,
      launch: true,
    },
    hooks,
  );

  assert.equal(result.ok, false);
  assert.equal(result.phase, 'B');
  assert.equal(result.rolledBack, true);
  assert.equal(result.failedEntry, 'zzz-fail.txt');

  // Original directory content is fully restored.
  assert.equal(fs.readFileSync(path.join(execDir, 'TestApp.exe'), 'utf8'), 'OLD-EXE');
  assert.equal(fs.readFileSync(path.join(execDir, 'resources', 'app.asar'), 'utf8'), 'OLD-ASAR');
  assert.equal(fs.readFileSync(path.join(execDir, 'locales', 'zh.pak'), 'utf8'), 'OLD-LOCALE');
  assert.equal(fs.readFileSync(path.join(execDir, 'old-only.txt'), 'utf8'), 'OLD-ONLY');
  assert.equal(fs.readFileSync(path.join(execDir, 'portable.flag'), 'utf8'), 'OLD-FLAG');
  assert.equal(fs.readFileSync(path.join(execDir, 'userData', 'settings.json'), 'utf8'), '{"theme":"dark"}');
  assert.equal(fs.readFileSync(path.join(execDir, 'data', 'cache.txt'), 'utf8'), 'user-data-content');
  assert.equal(
    fs.readFileSync(path.join(execDir, 'win7-client.config.json'), 'utf8'),
    '{"serverUrl":"https://old.example"}',
  );
  assert.equal(fs.readFileSync(path.join(execDir, 'ca.pem'), 'utf8'), '-----BEGIN CERTIFICATE-----OLD');

  // New files are retracted out of execDir; no partial new version remains.
  assert.equal(fs.existsSync(path.join(execDir, 'new-only.txt')), false);
  assert.equal(fs.existsSync(path.join(execDir, 'aaa-new.txt')), false);
  assert.equal(fs.existsSync(path.join(execDir, '.update-backup')), false);

  const resultPath = path.join(execDir, 'userData', 'updates', 'last-apply-result.json');
  const record = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  assert.equal(record.ok, false);
  assert.equal(record.phase, 'B');
  assert.equal(record.rolledBack, true);
  assert.match(record.error, /simulated Phase B rename failure/);

  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].command, path.join(execDir, 'TestApp.exe'));
  assert.equal(spawns[0].options.detached, true);
});

test('real Electron 22 host runtime copy lets ELECTRON_RUN_AS_NODE helper apply portable update', async (t) => {
  const electronExe = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
  assert.ok(fs.existsSync(electronExe), 'local Electron 22.3.27 binary must exist');

  const tempRoot = makeTempDir('dsh-electron-helper-');
  t.after(() => removeDirSafe(tempRoot));
  const updaterDir = path.join(tempRoot, 'updater');
  const execDir = path.join(tempRoot, 'app');
  fs.mkdirSync(execDir, { recursive: true });
  createOldInstall(execDir);
  createStaging(path.join(execDir, '.update-staging'), true);

  const { hostExePath } = copyUpdaterHostRuntime({ execPath: electronExe, updaterDir });
  for (const runtimeFile of [
    'ffmpeg.dll',
    'libEGL.dll',
    'libGLESv2.dll',
    'd3dcompiler_47.dll',
    'vulkan-1.dll',
    'vk_swiftshader.dll',
    'icudtl.dat',
    'v8_context_snapshot.bin',
    'snapshot_blob.bin',
  ]) {
    assert.ok(fs.existsSync(path.join(updaterDir, runtimeFile)), `runtime dependency missing: ${runtimeFile}`);
  }
  assert.equal(fs.existsSync(path.join(updaterDir, 'portable.flag')), false);
  assert.equal(fs.existsSync(path.join(updaterDir, 'ca.pem')), false);
  assert.equal(fs.existsSync(path.join(updaterDir, 'win7-client.config.json')), false);

  fs.copyFileSync(
    path.join(__dirname, '..', 'src', 'portable-apply.js'),
    path.join(updaterDir, 'portable-apply.js'),
  );

  const shortLived = childProcess.spawn(
    process.execPath,
    ['-e', 'setTimeout(() => process.exit(0), 100);'],
    { stdio: 'ignore' },
  );
  const childExitPromise = new Promise((resolve) => shortLived.on('exit', () => resolve()));
  shortLived.on('error', () => {});

  const resultPath = path.join(execDir, 'userData', 'updates', 'last-apply-result.json');
  const plan = {
    execDir,
    exeName: 'TestApp.exe',
    pid: shortLived.pid,
    timeoutMs: 15000,
    pollIntervalMs: 50,
    stagingDir: path.join(execDir, '.update-staging'),
    backupDir: path.join(execDir, '.update-backup'),
    userDataDir: path.join(execDir, 'userData'),
    resultPath,
    updaterDir,
    version: '0.1.2',
    artifactId: 'art_electron',
    launch: false,
  };
  fs.writeFileSync(path.join(updaterDir, 'apply-plan.json'), JSON.stringify(plan, null, 2), 'utf8');

  const helper = childProcess.spawn(
    hostExePath,
    ['portable-apply.js', 'apply-plan.json'],
    {
      cwd: updaterDir,
      env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  helper.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  helper.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const helperExit = await new Promise((resolve, reject) => {
    helper.on('error', reject);
    helper.on('exit', (code, signal) => resolve({ code, signal }));
  });
  await childExitPromise;

  assert.equal(
    helperExit.code,
    0,
    `real Electron helper failed (signal=${helperExit.signal}): stdout=${stdout} stderr=${stderr}`,
  );

  assert.equal(fs.readFileSync(path.join(execDir, 'TestApp.exe'), 'utf8'), 'NEW-EXE');
  assert.equal(fs.readFileSync(path.join(execDir, 'resources', 'app.asar'), 'utf8'), 'NEW-ASAR');
  assert.equal(fs.readFileSync(path.join(execDir, 'locales', 'zh.pak'), 'utf8'), 'NEW-LOCALE');
  assert.equal(fs.readFileSync(path.join(execDir, 'new-only.txt'), 'utf8'), 'NEW-ONLY');
  assert.equal(fs.existsSync(path.join(execDir, 'old-only.txt')), false);

  // PRESERVE_SET protections stay intact across the real helper replacement.
  assert.equal(fs.readFileSync(path.join(execDir, 'portable.flag'), 'utf8'), 'OLD-FLAG');
  assert.equal(fs.readFileSync(path.join(execDir, 'userData', 'settings.json'), 'utf8'), '{"theme":"dark"}');
  assert.equal(fs.readFileSync(path.join(execDir, 'data', 'cache.txt'), 'utf8'), 'user-data-content');
  assert.equal(
    fs.readFileSync(path.join(execDir, 'win7-client.config.json'), 'utf8'),
    '{"serverUrl":"https://old.example"}',
  );
  assert.equal(fs.readFileSync(path.join(execDir, 'ca.pem'), 'utf8'), '-----BEGIN CERTIFICATE-----OLD');
  assert.equal(fs.existsSync(path.join(execDir, '.update-staging')), false);
  assert.equal(fs.existsSync(path.join(execDir, '.update-backup')), false);

  assert.ok(fs.existsSync(resultPath));
  const resultRecord = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  assert.equal(resultRecord.ok, true);
  assert.equal(resultRecord.phase, 'C');
});

test('real Electron 22 main process with asar fs wrapper runs UpdateManager portable install prep via withNoAsar', async (t) => {
  const electronExe = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'electron.exe');
  assert.ok(fs.existsSync(electronExe), 'local Electron 22.3.27 binary must exist');
  const asarLib = require('@electron/asar');

  const tempRoot = makeTempDir('dsh-electron-main-asar-');
  let electronChild = null;
  try {
    const updateManagerPath = path.join(__dirname, '..', 'src', 'update-manager.js');
    const portableApplySource = fs.readFileSync(path.join(__dirname, '..', 'src', 'portable-apply.js'));

    const asarSourceDir = path.join(tempRoot, 'asar-src');
    fs.mkdirSync(asarSourceDir, { recursive: true });
    fs.writeFileSync(path.join(asarSourceDir, 'portable-apply.js'), portableApplySource);
    const packedAsarPath = path.join(tempRoot, 'probe-app.asar');
    await asarLib.createPackage(asarSourceDir, packedAsarPath);
    const helperSourcePathInsideAsar = path.join(packedAsarPath, 'portable-apply.js');

    const execDir = path.join(tempRoot, 'app');
    fs.mkdirSync(execDir, { recursive: true });
    createOldInstall(execDir);

    const zipBytes = buildZipBuffer([
      { name: 'TestApp.exe', data: Buffer.from('NEW-EXE'), method: 0 },
      { name: 'resources/app.asar', data: Buffer.from('SIMULATED-ASAR-PAYLOAD'), method: 8 },
      { name: 'locales/zh.pak', data: Buffer.from('NEW-LOCALE'), method: 8 },
    ]);
    const zipPath = path.join(tempRoot, 'probe-update.zip');
    fs.writeFileSync(zipPath, zipBytes);

    const baselineDir = path.join(tempRoot, 'baseline');
    fs.mkdirSync(baselineDir, { recursive: true });
    const baselineAsarPath = path.join(baselineDir, 'bad.asar');
    fs.writeFileSync(baselineAsarPath, 'NOT-A-VALID-ASAR');

    const userDataDir = path.join(tempRoot, 'userData');
    fs.mkdirSync(userDataDir, { recursive: true });
    const updaterTempRoot = path.join(tempRoot, 'updater-tmp');
    fs.mkdirSync(updaterTempRoot, { recursive: true });
    const probeResultPath = path.join(tempRoot, 'probe-result.json');
    const probeScriptPath = path.join(tempRoot, 'electron-main-probe.js');

    const probeSource = `'use strict';
const { app } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { UpdateManager } = require(process.env.DSH_PROBE_UPDATE_MANAGER);
if (process.env.DSH_PROBE_USER_DATA) {
  app.setPath('userData', process.env.DSH_PROBE_USER_DATA);
}
function writeResult(payload) {
  try { fs.writeFileSync(process.env.DSH_PROBE_RESULT, JSON.stringify(payload, null, 2), 'utf8'); } catch (_) {}
}
app.whenReady().then(async () => {
  const result = { ok: false };
  try {
    result.noAsarBefore = process.noAsar;
    result.defaultAsarEnabled = !process.noAsar;
    try {
      const stat = fs.statSync(process.env.DSH_PROBE_BASELINE_ASAR);
      result.baselineStat = { threw: false, isFile: stat.isFile(), isDirectory: stat.isDirectory() };
    } catch (err) {
      result.baselineStat = { threw: true, message: String((err && err.message) || err) };
    }
    result.baselineAffected = result.baselineStat.threw === true || result.baselineStat.isFile === false;

    const zipPath = process.env.DSH_PROBE_ZIP;
    const zipBytes = fs.readFileSync(zipPath);
    const zipSha = crypto.createHash('sha256').update(zipBytes).digest('hex');
    const execDir = process.env.DSH_PROBE_EXEC_DIR;
    const userDataDir = process.env.DSH_PROBE_USER_DATA;
    const updaterTempRoot = process.env.DSH_PROBE_UPDATER_TEMP;
    const helperSourcePath = process.env.DSH_PROBE_HELPER_ASAR_PATH;
    const helperBytesViaAsar = fs.readFileSync(helperSourcePath);

    let quitCalls = 0;
    let spawnCapture = null;
    const fakeApp = {
      getVersion: () => '0.1.1',
      getPath: (name) => {
        if (name === 'userData') return userDataDir;
        if (name === 'exe') return path.join(execDir, 'TestApp.exe');
        return userDataDir;
      },
      quit: () => { quitCalls += 1; },
    };
    const release = {
      releaseId: 'rel_probe',
      appVersion: '0.1.2',
      revision: 0,
      displayVersion: '0.1.2',
      releaseNotes: 'probe',
      artifact: {
        artifactId: 'art_probe',
        targetKey: 'win-x64-portable-zip',
        filename: 'probe.zip',
        sizeBytes: zipBytes.length,
        sha256: zipSha,
        downloadPath: '/updates/artifacts/art_probe/download',
      },
    };
    const manager = new UpdateManager({
      app: fakeApp,
      getRuntimeConfig: () => ({ serverUrl: 'https://example.invalid', clientKey: 'k', caPem: null }),
      portableInfo: { isPortable: true, execDir, userDataDir },
      userDataDir,
      execDir,
      exeName: 'TestApp.exe',
      appVersion: '0.1.1',
      execPath: process.env.DSH_PROBE_ELECTRON_EXE,
      runtimeSourceDir: process.env.DSH_PROBE_RUNTIME_SOURCE,
      helperSourcePath,
      tempRoot: updaterTempRoot,
      maxExtractBytes: 1024 * 1024 * 1024,
      checkForUpdate: async () => ({ updateAvailable: true, isRollback: false, release }),
      downloadArtifact: async () => ({ cachedPath: zipPath, metaPath: zipPath + '.meta.json', sha256: zipSha, sizeBytes: zipBytes.length, reused: true, verified: true }),
      spawnImpl: (command, args, options) => {
        spawnCapture = {
          command,
          args,
          options: {
            detached: options.detached,
            stdio: options.stdio,
            cwd: options.cwd,
            electronRunAsNode: options.env && options.env.ELECTRON_RUN_AS_NODE,
          },
        };
        return { unref: () => {} };
      },
    });
    const afterCheck = await manager.check();
    const afterDownload = await manager.download();
    const afterInstall = await manager.install();
    result.states = {
      check: afterCheck.state,
      download: afterDownload.state,
      install: afterInstall.state,
      installerLaunched: afterInstall.installerLaunched,
    };
    result.noAsarAfter = process.noAsar;
    result.noAsarRestored = process.noAsar === result.noAsarBefore;
    result.quitCalls = quitCalls;
    result.spawn = spawnCapture;

    const stagingDir = path.join(execDir, '.update-staging');
    const stagedExe = path.join(stagingDir, 'TestApp.exe');
    const stagedAsar = path.join(stagingDir, 'resources', 'app.asar');
    const previousNoAsar = process.noAsar;
    process.noAsar = true;
    try {
      result.stagingExeExists = fs.existsSync(stagedExe) && fs.statSync(stagedExe).isFile();
      result.stagingAsarExists = fs.existsSync(stagedAsar) && fs.statSync(stagedAsar).isFile();
      result.stagingAsarContent = fs.existsSync(stagedAsar) ? fs.readFileSync(stagedAsar, 'utf8') : '';
      result.helperWrittenMatches = false;
      if (spawnCapture && spawnCapture.options && spawnCapture.options.cwd) {
        const updaterDir = spawnCapture.options.cwd;
        const helperWritten = path.join(updaterDir, 'portable-apply.js');
        result.helperWrittenMatches = fs.existsSync(helperWritten) && fs.readFileSync(helperWritten).equals(helperBytesViaAsar);
        result.planPath = path.join(updaterDir, 'apply-plan.json');
        result.planExists = fs.existsSync(result.planPath);
        if (result.planExists) result.plan = JSON.parse(fs.readFileSync(result.planPath, 'utf8'));
        result.hostRuntimeCopied = fs.existsSync(path.join(updaterDir, 'updater-host.exe'))
          && fs.existsSync(path.join(updaterDir, 'ffmpeg.dll'))
          && fs.existsSync(path.join(updaterDir, 'icudtl.dat'));
      }
    } finally {
      process.noAsar = previousNoAsar;
    }

    result.processPid = process.pid;
    result.checks = {
      defaultAsarEnabled: result.defaultAsarEnabled === true,
      baselineAffected: result.baselineAffected === true,
      noAsarRestored: result.noAsarRestored === true,
      installState: result.states.install === 'installing',
      installerLaunched: result.states.installerLaunched === true,
      quitCalls: result.quitCalls === 1,
      spawn: Boolean(result.spawn),
      spawnArgs: Boolean(result.spawn && Array.isArray(result.spawn.args) && result.spawn.args[0] === 'portable-apply.js' && result.spawn.args[1] === 'apply-plan.json'),
      spawnEnv: Boolean(result.spawn && result.spawn.options && result.spawn.options.electronRunAsNode === '1'),
      stagingExe: result.stagingExeExists === true,
      stagingAsar: result.stagingAsarExists === true,
      stagingContent: result.stagingAsarContent === 'SIMULATED-ASAR-PAYLOAD',
      helperWritten: result.helperWrittenMatches === true,
      hostRuntime: result.hostRuntimeCopied === true,
      planExists: result.planExists === true,
      planExecDir: Boolean(result.plan && result.plan.execDir === execDir),
      planPid: Boolean(result.plan && result.plan.pid === process.pid),
    };
    result.ok = Object.keys(result.checks).every((key) => result.checks[key]);
    writeResult(result);
    app.exit(result.ok ? 0 : 2);
  } catch (err) {
    result.error = String((err && err.stack) || err);
    writeResult(result);
    app.exit(1);
  }
}).catch((err) => {
  writeResult({ ok: false, fatal: String((err && err.stack) || err) });
  app.exit(1);
});
`;
    fs.writeFileSync(probeScriptPath, probeSource, 'utf8');

    const env = Object.assign({}, process.env, {
      DSH_PROBE_UPDATE_MANAGER: updateManagerPath,
      DSH_PROBE_RESULT: probeResultPath,
      DSH_PROBE_BASELINE_ASAR: baselineAsarPath,
      DSH_PROBE_ZIP: zipPath,
      DSH_PROBE_EXEC_DIR: execDir,
      DSH_PROBE_USER_DATA: userDataDir,
      DSH_PROBE_UPDATER_TEMP: updaterTempRoot,
      DSH_PROBE_HELPER_ASAR_PATH: helperSourcePathInsideAsar,
      DSH_PROBE_ELECTRON_EXE: electronExe,
      DSH_PROBE_RUNTIME_SOURCE: path.dirname(electronExe),
    });
    delete env.ELECTRON_RUN_AS_NODE;

    electronChild = childProcess.spawn(electronExe, [probeScriptPath], {
      cwd: tempRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    electronChild.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    electronChild.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    const exitInfo = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { electronChild.kill(); } catch (_) {}
        reject(new Error('Electron main probe timed out'));
      }, 30000);
      electronChild.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      electronChild.on('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });

    assert.equal(
      exitInfo.code,
      0,
      `Electron main probe failed (code=${exitInfo.code}, signal=${exitInfo.signal}): stdout=${stdout} stderr=${stderr} result=${fs.existsSync(probeResultPath) ? fs.readFileSync(probeResultPath, 'utf8') : 'missing'}`,
    );
    const probeResult = JSON.parse(fs.readFileSync(probeResultPath, 'utf8'));
    assert.equal(probeResult.ok, true);
    assert.equal(probeResult.defaultAsarEnabled, true);
    assert.equal(probeResult.baselineAffected, true);
    assert.equal(probeResult.noAsarRestored, true);
    assert.equal(probeResult.stagingExeExists, true);
    assert.equal(probeResult.stagingAsarExists, true);
    assert.equal(probeResult.stagingAsarContent, 'SIMULATED-ASAR-PAYLOAD');
    assert.equal(probeResult.helperWrittenMatches, true);
    assert.equal(probeResult.hostRuntimeCopied, true);
    assert.equal(probeResult.planExists, true);
    assert.equal(path.basename(probeResult.spawn.command), 'updater-host.exe');
    assert.deepEqual(probeResult.spawn.args, ['portable-apply.js', 'apply-plan.json']);
    assert.equal(probeResult.spawn.options.electronRunAsNode, '1');
    assert.equal(probeResult.plan.execDir, execDir);
  } finally {
    if (electronChild && electronChild.exitCode === null) {
      try { electronChild.kill(); } catch (_) {}
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        electronChild.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    removeDirSafe(tempRoot);
  }
});

test('portable-apply times out safely without modifying the old directory', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-timeout-');
  t.after(() => removeDirSafe(tempRoot));
  const execDir = path.join(tempRoot, 'app');
  fs.mkdirSync(execDir, { recursive: true });
  createOldInstall(execDir);
  createStaging(path.join(execDir, '.update-staging'), true);

  const spawns = [];
  const result = await applyPlan(
    {
      execDir,
      exeName: 'TestApp.exe',
      pid: process.pid,
      timeoutMs: 120,
      pollIntervalMs: 20,
      launch: true,
    },
    {
      spawn: (command, args, options) => {
        spawns.push({ command, args, options });
        return { unref: () => {} };
      },
    },
  );

  assert.equal(result.ok, false);
  assert.equal(result.phase, 'wait');
  assert.equal(result.rolledBack, false);
  assert.equal(fs.readFileSync(path.join(execDir, 'TestApp.exe'), 'utf8'), 'OLD-EXE');
  assert.equal(fs.readFileSync(path.join(execDir, 'resources', 'app.asar'), 'utf8'), 'OLD-ASAR');
  assert.equal(fs.existsSync(path.join(execDir, '.update-backup')), false);
  assert.equal(fs.existsSync(path.join(execDir, 'new-only.txt')), false);
  assert.equal(spawns.length, 0);

  const resultPath = path.join(execDir, 'userData', 'updates', 'last-apply-result.json');
  const record = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  assert.equal(record.ok, false);
  assert.equal(record.phase, 'wait');
  assert.equal(record.oldDirectoryUntouched, true);
});

test('portable-apply writes helper.ready handshake before waiting for old process release', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-ready-');
  t.after(() => removeDirSafe(tempRoot));
  const execDir = path.join(tempRoot, 'app');
  const updaterDir = path.join(tempRoot, 'updater');
  fs.mkdirSync(execDir, { recursive: true });
  fs.mkdirSync(updaterDir, { recursive: true });
  createOldInstall(execDir);
  createStaging(path.join(execDir, '.update-staging'), true);
  const readyPath = path.join(updaterDir, 'helper.ready');
  let readySeenBeforeWait = false;
  let readyContentAtWait = null;

  const result = await applyPlan(
    {
      execDir,
      exeName: 'TestApp.exe',
      pid: process.pid,
      timeoutMs: 80,
      pollIntervalMs: 10,
      launch: false,
      readyPath,
    },
    {
      isProcessAlive: () => {
        readySeenBeforeWait = fs.existsSync(readyPath);
        if (readySeenBeforeWait && readyContentAtWait === null) {
          readyContentAtWait = JSON.parse(fs.readFileSync(readyPath, 'utf8'));
        }
        return true;
      },
      canOpenExclusively: () => false,
    },
  );

  assert.equal(readySeenBeforeWait, true, 'helper.ready must exist before waitForRelease starts');
  assert.equal(readyContentAtWait.pid, process.pid);
  assert.equal(typeof readyContentAtWait.readyAt, 'number');
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'wait');
});

test('portable-apply wait timeout relaunches intact old version when old process already exited', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-wait-relaunch-');
  t.after(() => removeDirSafe(tempRoot));
  const execDir = path.join(tempRoot, 'app');
  fs.mkdirSync(execDir, { recursive: true });
  createOldInstall(execDir);
  createStaging(path.join(execDir, '.update-staging'), true);
  const spawns = [];
  const result = await applyPlan(
    {
      execDir,
      exeName: 'TestApp.exe',
      pid: 424242,
      timeoutMs: 70,
      pollIntervalMs: 10,
      launch: true,
    },
    {
      isProcessAlive: () => false,
      canOpenExclusively: () => false,
      spawn: (command, args, options) => {
        spawns.push({ command, args, options });
        return { unref: () => {} };
      },
    },
  );

  assert.equal(result.ok, false);
  assert.equal(result.phase, 'wait');
  assert.equal(result.relaunched, true);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].command, path.join(execDir, 'TestApp.exe'));
  assert.equal(fs.readFileSync(path.join(execDir, 'TestApp.exe'), 'utf8'), 'OLD-EXE');
  assert.equal(fs.readFileSync(path.join(execDir, 'resources', 'app.asar'), 'utf8'), 'OLD-ASAR');
  assert.equal(fs.existsSync(path.join(execDir, '.update-backup')), false);
});

test('portable-apply rolls back fully and relaunches old version when new executable fails to launch', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-c-launch-rollback-');
  t.after(() => removeDirSafe(tempRoot));
  const execDir = path.join(tempRoot, 'app');
  fs.mkdirSync(execDir, { recursive: true });
  createOldInstall(execDir);
  createStaging(path.join(execDir, '.update-staging'), true);

  const spawnCalls = [];
  const hooks = {
    spawn: (command, args, options) => {
      spawnCalls.push({ command, args, options });
      if (spawnCalls.length === 1) {
        throw new Error('antivirus blocked new executable');
      }
      return { unref: () => {} };
    },
  };

  const result = await applyPlan(
    {
      execDir,
      exeName: 'TestApp.exe',
      pid: 999999999,
      timeoutMs: 2000,
      pollIntervalMs: 10,
      launch: true,
    },
    hooks,
  );

  assert.equal(result.ok, false);
  assert.equal(result.phase, 'C_launch');
  assert.equal(result.rolledBack, true);
  assert.equal(result.launched, false);

  // New files were retracted and old backup was restored intact.
  assert.equal(fs.readFileSync(path.join(execDir, 'TestApp.exe'), 'utf8'), 'OLD-EXE');
  assert.equal(fs.readFileSync(path.join(execDir, 'resources', 'app.asar'), 'utf8'), 'OLD-ASAR');
  assert.equal(fs.readFileSync(path.join(execDir, 'locales', 'zh.pak'), 'utf8'), 'OLD-LOCALE');
  assert.equal(fs.readFileSync(path.join(execDir, 'old-only.txt'), 'utf8'), 'OLD-ONLY');
  assert.equal(fs.existsSync(path.join(execDir, 'new-only.txt')), false);
  assert.equal(fs.existsSync(path.join(execDir, '.update-backup')), false);
  assert.equal(fs.readFileSync(path.join(execDir, 'userData', 'settings.json'), 'utf8'), '{"theme":"dark"}');

  const resultPath = path.join(execDir, 'userData', 'updates', 'last-apply-result.json');
  const record = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  assert.equal(record.ok, false);
  assert.equal(record.phase, 'C_launch');
  assert.equal(record.rolledBack, true);
  assert.match(record.error, /新版本启动失败，已自动回滚至旧版本/);

  // First launch attempted the new version and failed; second launch relaunches old version.
  assert.equal(spawnCalls.length, 2);
  assert.equal(spawnCalls[0].command, path.join(execDir, 'TestApp.exe'));
  assert.equal(spawnCalls[1].command, path.join(execDir, 'TestApp.exe'));
  assert.equal(spawnCalls[1].options.cwd, execDir);
});

test('gap 10: portable-apply aborts immediately on startup helper.cancel flag with old directory untouched', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-cancel-startup-');
  t.after(() => removeDirSafe(tempRoot));
  const execDir = path.join(tempRoot, 'app');
  const updaterDir = path.join(tempRoot, 'updater');
  fs.mkdirSync(execDir, { recursive: true });
  fs.mkdirSync(updaterDir, { recursive: true });
  createOldInstall(execDir);
  createStaging(path.join(execDir, '.update-staging'), true);
  const cancelPath = path.join(updaterDir, 'helper.cancel');
  const readyPath = path.join(updaterDir, 'helper.ready');
  fs.writeFileSync(cancelPath, JSON.stringify({ reason: 'cancelled-before-start' }), 'utf8');
  const spawns = [];
  const result = await applyPlan(
    {
      execDir,
      exeName: 'TestApp.exe',
      pid: 999999999,
      timeoutMs: 2000,
      pollIntervalMs: 10,
      launch: true,
      cancelPath,
      readyPath,
    },
    {
      spawn: (command, args, options) => {
        spawns.push({ command, args, options });
        return { unref: () => {} };
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'cancelled');
  assert.equal(result.rolledBack, false);
  assert.equal(result.oldDirectoryUntouched, true);
  assert.equal(fs.existsSync(readyPath), false, 'cancelled helper must not write helper.ready');
  assert.equal(fs.existsSync(path.join(execDir, '.update-backup')), false);
  assert.equal(fs.existsSync(path.join(execDir, 'new-only.txt')), false);
  assert.equal(fs.readFileSync(path.join(execDir, 'TestApp.exe'), 'utf8'), 'OLD-EXE');
  assert.equal(fs.readFileSync(path.join(execDir, 'old-only.txt'), 'utf8'), 'OLD-ONLY');
  assert.equal(fs.existsSync(cancelPath), true);
  const record = JSON.parse(fs.readFileSync(path.join(execDir, 'userData', 'updates', 'last-apply-result.json'), 'utf8'));
  assert.equal(record.ok, false);
  assert.equal(record.phase, 'cancelled');
  assert.equal(record.rolledBack, false);
  assert.equal(record.oldDirectoryUntouched, true);
  assert.equal(spawns.length, 0);
});

test('gap 10: portable-apply re-checks helper.cancel and staging integrity right before Phase A', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-cancel-pre-a-');
  t.after(() => removeDirSafe(tempRoot));
  const execDir = path.join(tempRoot, 'app');
  const updaterDir = path.join(tempRoot, 'updater');
  fs.mkdirSync(execDir, { recursive: true });
  fs.mkdirSync(updaterDir, { recursive: true });
  createOldInstall(execDir);
  createStaging(path.join(execDir, '.update-staging'), true);
  const cancelPath = path.join(updaterDir, 'helper.cancel');
  let checks = 0;
  const result = await applyPlan(
    {
      execDir,
      exeName: 'TestApp.exe',
      pid: 424242,
      timeoutMs: 100,
      pollIntervalMs: 10,
      launch: false,
      cancelPath,
    },
    {
      isProcessAlive: () => {
        checks += 1;
        if (checks === 1) fs.writeFileSync(cancelPath, 'cancel', 'utf8');
        return false;
      },
      canOpenExclusively: () => true,
      now: () => 1000,
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'cancelled');
  assert.equal(result.rolledBack, false);
  assert.equal(result.oldDirectoryUntouched, true);
  assert.equal(fs.existsSync(path.join(execDir, '.update-backup')), false);
  assert.equal(fs.readFileSync(path.join(execDir, 'TestApp.exe'), 'utf8'), 'OLD-EXE');
  const record = JSON.parse(fs.readFileSync(path.join(execDir, 'userData', 'updates', 'last-apply-result.json'), 'utf8'));
  assert.equal(record.phase, 'cancelled');
  assert.equal(record.oldDirectoryUntouched, true);

  // Separate: missing resources/app.asar in staging is rejected before any modification.
  const tempRoot2 = makeTempDir('dsh-portable-incomplete-staging-');
  t.after(() => removeDirSafe(tempRoot2));
  const execDir2 = path.join(tempRoot2, 'app');
  fs.mkdirSync(execDir2, { recursive: true });
  createOldInstall(execDir2);
  const staging2 = path.join(execDir2, '.update-staging');
  fs.mkdirSync(staging2, { recursive: true });
  fs.writeFileSync(path.join(staging2, 'TestApp.exe'), 'NEW-EXE');
  const incompleteResult = await applyPlan({
    execDir: execDir2,
    exeName: 'TestApp.exe',
    pid: 999999999,
    timeoutMs: 50,
    pollIntervalMs: 10,
    launch: false,
  });
  assert.equal(incompleteResult.ok, false);
  assert.equal(incompleteResult.phase, 'prepare');
  assert.equal(incompleteResult.rolledBack, false);
  assert.equal(incompleteResult.oldDirectoryUntouched, true);
  assert.match(incompleteResult.error, /不完整|暂存/);
  assert.equal(fs.readFileSync(path.join(execDir2, 'TestApp.exe'), 'utf8'), 'OLD-EXE');
  assert.equal(fs.existsSync(path.join(execDir2, '.update-backup')), false);
});

test('gap 10: backup directory mkdirSync failure aborts in prepare and relaunches old version', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-prepare-mkdir-fail-');
  t.after(() => removeDirSafe(tempRoot));
  const execDir = path.join(tempRoot, 'app');
  fs.mkdirSync(execDir, { recursive: true });
  createOldInstall(execDir);
  createStaging(path.join(execDir, '.update-staging'), true);
  const backupDir = path.join(execDir, '.update-backup');
  const spawns = [];
  const result = await applyPlan(
    {
      execDir,
      exeName: 'TestApp.exe',
      pid: 999999999,
      timeoutMs: 2000,
      pollIntervalMs: 10,
      launch: true,
    },
    {
      mkdirSync: (dir, options) => {
        if (path.resolve(dir) === path.resolve(backupDir)) {
          throw new Error('simulated backup mkdirSync failure');
        }
        return fs.mkdirSync(dir, options);
      },
      spawn: (command, args, options) => {
        spawns.push({ command, args, options });
        return { unref: () => {} };
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'prepare');
  assert.equal(result.rolledBack, false);
  assert.equal(result.oldDirectoryUntouched, true);
  assert.equal(result.oldRelaunched, true);
  assert.match(result.error, /simulated backup mkdirSync failure/);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].command, path.join(execDir, 'TestApp.exe'));
  assert.equal(fs.readFileSync(path.join(execDir, 'TestApp.exe'), 'utf8'), 'OLD-EXE');
  assert.equal(fs.existsSync(backupDir), false);
  const record = JSON.parse(fs.readFileSync(path.join(execDir, 'userData', 'updates', 'last-apply-result.json'), 'utf8'));
  assert.equal(record.ok, false);
  assert.equal(record.phase, 'prepare');
  assert.equal(record.oldDirectoryUntouched, true);
  assert.equal(record.oldRelaunched, true);
});

test('gap 10: Phase A readdirSync failure on execDir aborts in Phase A and relaunches old version', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-phase-a-readdir-fail-');
  t.after(() => removeDirSafe(tempRoot));
  const execDir = path.join(tempRoot, 'app');
  fs.mkdirSync(execDir, { recursive: true });
  createOldInstall(execDir);
  createStaging(path.join(execDir, '.update-staging'), true);
  const spawns = [];
  const result = await applyPlan(
    {
      execDir,
      exeName: 'TestApp.exe',
      pid: 999999999,
      timeoutMs: 2000,
      pollIntervalMs: 10,
      launch: true,
    },
    {
      readdirSync: (dir) => {
        if (path.resolve(dir) === path.resolve(execDir)) {
          throw new Error('simulated Phase A readdirSync failure');
        }
        return fs.readdirSync(dir);
      },
      spawn: (command, args, options) => {
        spawns.push({ command, args, options });
        return { unref: () => {} };
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'A');
  assert.equal(result.rolledBack, false);
  assert.equal(result.oldDirectoryUntouched, true);
  assert.equal(result.oldRelaunched, true);
  assert.match(result.error, /simulated Phase A readdirSync failure/);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].command, path.join(execDir, 'TestApp.exe'));
  assert.equal(fs.readFileSync(path.join(execDir, 'TestApp.exe'), 'utf8'), 'OLD-EXE');
  assert.equal(fs.readFileSync(path.join(execDir, 'old-only.txt'), 'utf8'), 'OLD-ONLY');
  const record = JSON.parse(fs.readFileSync(path.join(execDir, 'userData', 'updates', 'last-apply-result.json'), 'utf8'));
  assert.equal(record.ok, false);
  assert.equal(record.phase, 'A');
  assert.equal(record.oldDirectoryUntouched, true);
  assert.equal(record.oldRelaunched, true);
});

test('gap 10: Phase B readdirSync failure triggers full backup rollback and old-version relaunch', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-phase-b-readdir-');
  t.after(() => removeDirSafe(tempRoot));
  const execDir = path.join(tempRoot, 'app');
  fs.mkdirSync(execDir, { recursive: true });
  createOldInstall(execDir);
  const stagingDir = path.join(execDir, '.update-staging');
  createStaging(stagingDir, true);
  const spawns = [];
  const result = await applyPlan(
    {
      execDir,
      exeName: 'TestApp.exe',
      pid: 999999999,
      timeoutMs: 2000,
      pollIntervalMs: 10,
      launch: true,
    },
    {
      readdirSync: (dir) => {
        if (path.resolve(dir) === path.resolve(stagingDir)) {
          throw new Error('simulated Phase B readdirSync failure');
        }
        return fs.readdirSync(dir);
      },
      spawn: (command, args, options) => {
        spawns.push({ command, args, options });
        return { unref: () => {} };
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'B');
  assert.equal(result.rolledBack, true);
  assert.equal(result.partialRollback, false);
  assert.equal(result.failedRestoreEntries.length, 0);
  assert.match(result.error, /simulated Phase B readdirSync failure/);
  assert.equal(fs.readFileSync(path.join(execDir, 'TestApp.exe'), 'utf8'), 'OLD-EXE');
  assert.equal(fs.readFileSync(path.join(execDir, 'resources', 'app.asar'), 'utf8'), 'OLD-ASAR');
  assert.equal(fs.readFileSync(path.join(execDir, 'old-only.txt'), 'utf8'), 'OLD-ONLY');
  assert.equal(fs.existsSync(path.join(execDir, 'new-only.txt')), false);
  assert.equal(fs.existsSync(path.join(execDir, '.update-backup')), false);
  assert.equal(fs.existsSync(path.join(stagingDir, 'TestApp.exe')), true, 'staging should remain intact after rollback');
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].command, path.join(execDir, 'TestApp.exe'));
  const record = JSON.parse(fs.readFileSync(path.join(execDir, 'userData', 'updates', 'last-apply-result.json'), 'utf8'));
  assert.equal(record.phase, 'B');
  assert.equal(record.rolledBack, true);
  assert.equal(record.oldRelaunched, true);
});

test('gap 10: Phase C launch confirmation catches EACCES, ENOENT and nonzero exit then rolls back to old version', async (t) => {
  for (const failure of [
    { name: 'EACCES', kind: 'error', code: 'EACCES', message: 'access denied' },
    { name: 'ENOENT', kind: 'error', code: 'ENOENT', message: 'file not found' },
    { name: 'nonzero', kind: 'exit', exitCode: 1, signal: null },
  ]) {
    const tempRoot = makeTempDir(`dsh-portable-c-launch-${failure.name}-`);
    t.after(() => removeDirSafe(tempRoot));
    const execDir = path.join(tempRoot, 'app');
    fs.mkdirSync(execDir, { recursive: true });
    createOldInstall(execDir);
    createStaging(path.join(execDir, '.update-staging'), true);
    const spawnCalls = [];
    const result = await applyPlan(
      {
        execDir,
        exeName: 'TestApp.exe',
        pid: 999999999,
        timeoutMs: 2000,
        pollIntervalMs: 10,
        launch: true,
        launchVerifyMs: 350,
      },
      {
        spawn: (command, args, options) => {
          spawnCalls.push({ command, args, options });
          if (spawnCalls.length === 1) {
            const child = new EventEmitter();
            child.unref = () => {};
            setTimeout(() => {
              if (failure.kind === 'error') {
                const err = new Error(failure.message);
                err.code = failure.code;
                child.emit('error', err);
              } else {
                child.emit('exit', failure.exitCode, failure.signal);
              }
            }, 20);
            return child;
          }
          return { unref: () => {} };
        },
      },
    );
    assert.equal(result.ok, false);
    assert.equal(result.phase, 'C_launch');
    assert.equal(result.rolledBack, true);
    assert.equal(result.partialRollback, false);
    assert.equal(result.launched, false);
    assert.equal(result.oldRelaunched, true);
    if (failure.kind === 'error') {
      assert.match(result.error, new RegExp(failure.code));
    } else {
      assert.match(result.error, /退出码 1/);
    }
    assert.match(result.error, /新版本启动失败/);
    assert.equal(fs.readFileSync(path.join(execDir, 'TestApp.exe'), 'utf8'), 'OLD-EXE');
    assert.equal(fs.readFileSync(path.join(execDir, 'resources', 'app.asar'), 'utf8'), 'OLD-ASAR');
    assert.equal(fs.existsSync(path.join(execDir, 'new-only.txt')), false);
    assert.equal(fs.existsSync(path.join(execDir, '.update-backup')), false);
    const record = JSON.parse(fs.readFileSync(path.join(execDir, 'userData', 'updates', 'last-apply-result.json'), 'utf8'));
    assert.equal(record.ok, false);
    assert.equal(record.phase, 'C_launch');
    assert.equal(record.rolledBack, true);
    assert.equal(record.oldRelaunched, true);
    assert.equal(spawnCalls.length, 2);
  }
});

test('gap 10: launch confirmation waits through the verify window before deleting backup and marking ok', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-launch-window-');
  t.after(() => removeDirSafe(tempRoot));
  const execDir = path.join(tempRoot, 'app');
  fs.mkdirSync(execDir, { recursive: true });
  createOldInstall(execDir);
  createStaging(path.join(execDir, '.update-staging'), true);
  const backupDir = path.join(execDir, '.update-backup');
  let backupExistsAtSpawn = null;
  let backupExistsAfterSpawn = null;
  const startedAt = Date.now();
  const result = await applyPlan(
    {
      execDir,
      exeName: 'TestApp.exe',
      pid: 999999999,
      timeoutMs: 2000,
      pollIntervalMs: 10,
      launch: true,
      launchVerifyMs: 350,
    },
    {
      spawn: () => {
        backupExistsAtSpawn = fs.existsSync(backupDir);
        const child = new EventEmitter();
        child.unref = () => {};
        setTimeout(() => { backupExistsAfterSpawn = fs.existsSync(backupDir); }, 150);
        return child;
      },
    },
  );
  const elapsed = Date.now() - startedAt;
  assert.equal(result.ok, true);
  assert.equal(result.launched, true);
  assert.ok(elapsed >= 300, `expected launch confirmation window >=300ms, got ${elapsed}ms`);
  assert.equal(backupExistsAtSpawn, true, 'backup must still exist while new process is being confirmed');
  assert.equal(backupExistsAfterSpawn, true, 'backup must not be deleted before confirmation window finishes');
  assert.equal(fs.existsSync(backupDir), false);
  assert.equal(fs.existsSync(path.join(execDir, '.update-backup')), false);
  assert.equal(fs.existsSync(path.join(execDir, '.update-staging')), false);
  const record = JSON.parse(fs.readFileSync(path.join(execDir, 'userData', 'updates', 'last-apply-result.json'), 'utf8'));
  assert.equal(record.ok, true);
  assert.equal(record.phase, 'C');
});

test('gap 10: rollback reports partialRollback honestly when an old entry cannot be restored', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-partial-rollback-');
  t.after(() => removeDirSafe(tempRoot));
  const execDir = path.join(tempRoot, 'app');
  fs.mkdirSync(execDir, { recursive: true });
  createOldInstall(execDir);
  const stagingDir = path.join(execDir, '.update-staging');
  createStaging(stagingDir, true);
  fs.writeFileSync(path.join(stagingDir, 'aaa-new.txt'), 'NEW-A');
  fs.writeFileSync(path.join(stagingDir, 'zzz-fail.txt'), 'NEW-Z');
  const backupDir = path.join(execDir, '.update-backup');
  const spawns = [];
  const realRenameSync = fs.renameSync;
  const result = await applyPlan(
    {
      execDir,
      exeName: 'TestApp.exe',
      pid: 999999999,
      timeoutMs: 2000,
      pollIntervalMs: 10,
      launch: true,
    },
    {
      renameSync: (from, to) => {
        const base = path.basename(from);
        if (base === 'zzz-fail.txt') {
          throw new Error('simulated Phase B failure');
        }
        if (base === 'old-only.txt' && path.resolve(from).startsWith(path.resolve(backupDir) + path.sep)) {
          throw new Error('simulated restore failure');
        }
        realRenameSync(from, to);
      },
      spawn: (command, args, options) => {
        spawns.push({ command, args, options });
        return { unref: () => {} };
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'B');
  assert.equal(result.rolledBack, false, 'must never falsely report rolledBack true on partial restore');
  assert.equal(result.partialRollback, true);
  assert.ok(result.failedRestoreEntries.includes('old-only.txt'));
  assert.equal(result.failedRestoreEntries.length, 1);
  assert.ok(result.restoredOldEntries >= 1);
  assert.ok(fs.existsSync(backupDir), 'partially restored backup directory must be preserved for recovery');
  const record = JSON.parse(fs.readFileSync(path.join(execDir, 'userData', 'updates', 'last-apply-result.json'), 'utf8'));
  assert.equal(record.ok, false);
  assert.equal(record.phase, 'B');
  assert.equal(record.rolledBack, false);
  assert.equal(record.partialRollback, true);
  assert.ok(record.failedRestoreEntries.includes('old-only.txt'));
  assert.equal(record.restoredOldEntries, result.restoredOldEntries);
  assert.equal(spawns.length, 1);
});

function waitForCondition(predicate, timeoutMs, label) {
  if (predicate()) return Promise.resolve();
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timed out waiting for ${label}`));
      }
    }, 20);
  });
}

function isTestPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isFinite(num) || num <= 0 || Math.floor(num) !== num) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function waitForProcessExit(pid, timeoutMs) {
  return waitForCondition(() => !isTestPidAlive(pid), timeoutMs, `process ${pid} exit`);
}

function buildPreloadNodeOptions(preloadPath) {
  const normalized = preloadPath.replace(/\\/g, '/');
  const requireOption = /\s/.test(normalized) ? `--require="${normalized}"` : `--require=${normalized}`;
  const existing = typeof process.env.NODE_OPTIONS === 'string' ? process.env.NODE_OPTIONS.trim() : '';
  return existing ? `${existing} ${requireOption}` : requireOption;
}

function createPortableE2EFixture(tempRoot, preloadSource) {
  const controlDir = path.join(tempRoot, 'control');
  fs.mkdirSync(controlDir, { recursive: true });
  const execDir = path.join(tempRoot, 'app');
  const stagingDir = path.join(execDir, '.update-staging');
  fs.mkdirSync(path.join(execDir, 'resources'), { recursive: true });
  fs.mkdirSync(path.join(stagingDir, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(execDir, 'resources', 'app.asar'), 'OLD-ASAR');
  fs.writeFileSync(path.join(stagingDir, 'resources', 'app.asar'), 'NEW-ASAR');
  fs.writeFileSync(path.join(execDir, 'version.txt'), 'old');
  fs.writeFileSync(path.join(stagingDir, 'version.txt'), 'new');
  fs.copyFileSync(process.execPath, path.join(execDir, 'TestApp.exe'));
  fs.copyFileSync(process.execPath, path.join(stagingDir, 'TestApp.exe'));
  const preloadPath = path.join(tempRoot, 'preload.js');
  fs.writeFileSync(preloadPath, preloadSource, 'utf8');
  return { controlDir, execDir, stagingDir, preloadPath };
}

function runRealPortableApplyHelper(planPath, env) {
  const startedAt = Date.now();
  const helper = childProcess.spawn(
    process.execPath,
    [path.join(__dirname, '..', 'src', 'portable-apply.js'), planPath],
    { stdio: 'ignore', windowsHide: true, env },
  );
  return new Promise((resolve, reject) => {
    helper.once('error', reject);
    helper.once('exit', (code, signal) => resolve({ code, signal, elapsedMs: Date.now() - startedAt }));
  });
}

test('E2E: real helper confirms long-lived new version and completes Phase C cleanup inside the 400ms window', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-e2e-success-');
  const childPids = [];
  t.after(() => {
    for (const pid of childPids) {
      if (isTestPidAlive(pid)) {
        try { process.kill(pid); } catch (_) { /* ignore cleanup kill errors */ }
      }
    }
    removeDirSafe(tempRoot);
  });
  const preloadSource = `'use strict';
const fs = require('fs');
const path = require('path');
if (path.basename(process.execPath).toLowerCase() === 'testapp.exe') {
  const versionFile = path.join(path.dirname(process.execPath), 'version.txt');
  let version = '';
  try { version = fs.readFileSync(versionFile, 'utf8').trim(); } catch (_) {}
  const controlDir = process.env.DSH_E2E_CONTROL_DIR;
  if (controlDir) {
    try { fs.writeFileSync(path.join(controlDir, version + '.pid'), String(process.pid), 'utf8'); } catch (_) {}
  }
  setTimeout(() => process.exit(0), 1600);
}
`;
  const fixture = createPortableE2EFixture(tempRoot, preloadSource);
  const resultPath = path.join(fixture.execDir, 'userData', 'updates', 'last-apply-result.json');
  const planPath = path.join(tempRoot, 'apply-plan.json');
  fs.writeFileSync(planPath, JSON.stringify({
    execDir: fixture.execDir,
    exeName: 'TestApp.exe',
    pid: 999999999,
    timeoutMs: 5000,
    pollIntervalMs: 10,
    userDataDir: path.join(fixture.execDir, 'userData'),
    resultPath,
    version: '0.1.2',
    artifactId: 'art_e2e_success',
    launch: true,
  }, null, 2), 'utf8');
  const env = Object.assign({}, process.env, {
    DSH_E2E_CONTROL_DIR: fixture.controlDir,
    NODE_OPTIONS: buildPreloadNodeOptions(fixture.preloadPath),
  });
  delete env.ELECTRON_RUN_AS_NODE;

  const helperExit = await runRealPortableApplyHelper(planPath, env);
  assert.equal(helperExit.code, 0, `helper exit code ${helperExit.code} signal ${helperExit.signal}`);
  assert.ok(helperExit.elapsedMs >= 350, `helper must stay through the 400ms window, got ${helperExit.elapsedMs}ms`);
  assert.ok(helperExit.elapsedMs < 1500, `helper must not wait for the 1.6s new process, got ${helperExit.elapsedMs}ms`);
  assert.equal(fs.existsSync(path.join(fixture.execDir, '.update-backup')), false);
  assert.equal(fs.existsSync(path.join(fixture.execDir, '.update-staging')), false);
  assert.equal(fs.readFileSync(path.join(fixture.execDir, 'version.txt'), 'utf8'), 'new');
  const record = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  assert.equal(record.ok, true);
  assert.equal(record.phase, 'C');
  assert.equal(record.launched, true);

  const pidFile = path.join(fixture.controlDir, 'new.pid');
  await waitForCondition(() => fs.existsSync(pidFile), 2000, 'new version pid file');
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  childPids.push(pid);
  await waitForProcessExit(pid, 5000);
});

test('E2E: real helper rolls back an 80ms-crashing new version and relaunches the old version', async (t) => {
  const tempRoot = makeTempDir('dsh-portable-e2e-rollback-');
  const childPids = [];
  t.after(() => {
    for (const pid of childPids) {
      if (isTestPidAlive(pid)) {
        try { process.kill(pid); } catch (_) { /* ignore cleanup kill errors */ }
      }
    }
    removeDirSafe(tempRoot);
  });
  const preloadSource = `'use strict';
const fs = require('fs');
const path = require('path');
if (path.basename(process.execPath).toLowerCase() === 'testapp.exe') {
  const dir = path.dirname(process.execPath);
  const versionFile = path.join(dir, 'version.txt');
  let version = '';
  try { version = fs.readFileSync(versionFile, 'utf8').trim(); } catch (_) {}
  const controlDir = process.env.DSH_E2E_CONTROL_DIR;
  if (controlDir) {
    try { fs.writeFileSync(path.join(controlDir, version + '.pid'), String(process.pid), 'utf8'); } catch (_) {}
  }
  if (version === 'new') {
    setTimeout(() => process.exit(1), 80);
  } else {
    try { fs.writeFileSync(path.join(dir, 'old-relaunched.flag'), 'old-relaunched', 'utf8'); } catch (_) {}
    setTimeout(() => process.exit(0), 600);
  }
}
`;
  const fixture = createPortableE2EFixture(tempRoot, preloadSource);
  const resultPath = path.join(fixture.execDir, 'userData', 'updates', 'last-apply-result.json');
  const planPath = path.join(tempRoot, 'apply-plan.json');
  fs.writeFileSync(planPath, JSON.stringify({
    execDir: fixture.execDir,
    exeName: 'TestApp.exe',
    pid: 999999999,
    timeoutMs: 5000,
    pollIntervalMs: 10,
    userDataDir: path.join(fixture.execDir, 'userData'),
    resultPath,
    version: '0.1.2',
    artifactId: 'art_e2e_rollback',
    launch: true,
  }, null, 2), 'utf8');
  const env = Object.assign({}, process.env, {
    DSH_E2E_CONTROL_DIR: fixture.controlDir,
    NODE_OPTIONS: buildPreloadNodeOptions(fixture.preloadPath),
  });
  delete env.ELECTRON_RUN_AS_NODE;

  const helperExit = await runRealPortableApplyHelper(planPath, env);
  assert.equal(helperExit.code, 1, `crashing new version should yield helper exit code 1, got ${helperExit.code}`);
  assert.equal(fs.readFileSync(path.join(fixture.execDir, 'version.txt'), 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(fixture.execDir, 'old-relaunched.flag'), 'utf8'), 'old-relaunched');
  const record = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  assert.equal(record.ok, false);
  assert.equal(record.phase, 'C_launch');
  assert.equal(record.rolledBack, true);
  assert.equal(record.oldRelaunched, true);

  await waitForCondition(
    () => fs.existsSync(path.join(fixture.controlDir, 'new.pid'))
      && fs.existsSync(path.join(fixture.controlDir, 'old.pid')),
    3000,
    'new and old process pid files',
  );
  for (const name of ['new.pid', 'old.pid']) {
    const pid = Number(fs.readFileSync(path.join(fixture.controlDir, name), 'utf8').trim());
    childPids.push(pid);
  }
  for (const pid of childPids) {
    await waitForProcessExit(pid, 5000);
  }
});
