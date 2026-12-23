'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const {
  APP_ICON_SIZES,
  encodeDibIconFrame,
  buildMultiSizeIco,
  parseIcoDirectory,
  wrapPngAsIco,
} = require('../scripts/prepare-assets');
const {
  ELECTRON_DEFAULT_ICON_SHA256,
  FORBIDDEN_ELECTRON_ICON_SHA256S,
  REQUIRED_EXE_ICON_SIZES,
  loadResedit,
  parseVersionTuple,
  inspectWin7ExecutableResources,
  patchWin7ExecutableResources,
} = require('../scripts/after-pack-win7');
const { inspectPeSubsystem } = require('../scripts/build-win7');

const APP_ROOT = path.resolve(__dirname, '..');
const SOURCE_ELECTRON_EXE = path.join(APP_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');

// Standard IEEE 802.3 CRC32 for crafting valid minimal PNG chunks in-memory
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createSolidPng(width, height, rgba = [0x1a, 0x56, 0xdb, 0xff]) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8); // bit depth
  ihdr.writeUInt8(6, 9); // RGBA
  ihdr.writeUInt8(0, 10); // compression
  ihdr.writeUInt8(0, 11); // filter
  ihdr.writeUInt8(0, 12); // interlace

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      raw[px + 0] = rgba[0];
      raw[px + 1] = rgba[1];
      raw[px + 2] = rgba[2];
      raw[px + 3] = rgba[3];
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function createTwoToneTopDownBgra(size) {
  const buf = Buffer.alloc(size * size * 4);
  const half = Math.floor(size / 2);
  for (let y = 0; y < size; y += 1) {
    const isTop = y < half;
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      if (isTop) {
        // Red opaque in BGRA: [0, 0, 255, 255]
        buf[idx + 0] = 0;
        buf[idx + 1] = 0;
        buf[idx + 2] = 255;
        buf[idx + 3] = 255;
      } else {
        // Blue opaque in BGRA: [255, 0, 0, 255]
        buf[idx + 0] = 255;
        buf[idx + 1] = 0;
        buf[idx + 2] = 0;
        buf[idx + 3] = 255;
      }
    }
  }
  // Make top-left (0, 0) and bottom-right (size - 1, size - 1) fully transparent
  buf[3] = 0;
  buf[(size * size - 1) * 4 + 3] = 0;
  return buf;
}

function buildSyntheticMultiSizeIco() {
  const frames = APP_ICON_SIZES.map((size) => {
    if (size < 256) {
      return {
        size,
        format: 'dib',
        data: encodeDibIconFrame(size, createTwoToneTopDownBgra(size)),
      };
    }
    return {
      size: 256,
      format: 'png',
      data: createSolidPng(256, 256),
    };
  });
  return buildMultiSizeIco(frames);
}

test('encodeDibIconFrame writes bottom-up BGRA XOR pixels and MSB-first 1bpp AND mask', () => {
  const size = 16;
  const topDown = createTwoToneTopDownBgra(size);
  const dib = encodeDibIconFrame(size, topDown);

  const xorBytes = size * size * 4; // 1024
  const andRowStride = Math.ceil(size / 32) * 4; // 4
  const andBytes = andRowStride * size; // 64
  assert.equal(dib.length, 40 + xorBytes + andBytes);
  assert.equal(dib.length, 1128);

  // BITMAPINFOHEADER checks
  assert.equal(dib.readUInt32LE(0), 40);
  assert.equal(dib.readInt32LE(4), 16);
  assert.equal(dib.readInt32LE(8), 32);
  assert.equal(dib.readUInt16LE(12), 1);
  assert.equal(dib.readUInt16LE(14), 32);
  assert.equal(dib.readUInt32LE(16), 0);
  assert.equal(dib.readUInt32LE(20), xorBytes + andBytes);

  // XOR bottom-up orientation check:
  // First stored row (dstRow=0) must be source bottom row (y=15 -> blue [255, 0, 0, 255])
  const firstRowOffset = 40;
  assert.deepEqual(Array.from(dib.subarray(firstRowOffset, firstRowOffset + 4)), [255, 0, 0, 255]);
  // Bottom-right pixel (x=15, y=15) is transparent blue ([255, 0, 0, 0])
  const bottomRightOffset = firstRowOffset + 15 * 4;
  assert.deepEqual(
    Array.from(dib.subarray(bottomRightOffset, bottomRightOffset + 4)),
    [255, 0, 0, 0],
  );

  // Last stored row (dstRow=15) must be source top row (y=0 -> red [0, 0, 255, ...])
  const lastRowOffset = 40 + 15 * size * 4;
  // Top-left pixel (x=0, y=0) is transparent red ([0, 0, 255, 0])
  assert.deepEqual(Array.from(dib.subarray(lastRowOffset, lastRowOffset + 4)), [0, 0, 255, 0]);
  // Second pixel on top row (x=1, y=0) is opaque red ([0, 0, 255, 255])
  assert.deepEqual(
    Array.from(dib.subarray(lastRowOffset + 4, lastRowOffset + 8)),
    [0, 0, 255, 255],
  );

  // AND mask checks (bottom-up, MSB-first):
  const andStart = 40 + xorBytes;
  // dstRow=0 (src y=15): only x=15 is transparent => byte 0 = 0x00, byte 1 = 0x01
  assert.equal(dib[andStart + 0], 0x00);
  assert.equal(dib[andStart + 1], 0x01);
  // dstRow=7 (middle opaque row): all zeros
  assert.equal(dib[andStart + 7 * andRowStride + 0], 0x00);
  assert.equal(dib[andStart + 7 * andRowStride + 1], 0x00);
  // dstRow=15 (src y=0): only x=0 is transparent => byte 0 = 0x80, byte 1 = 0x00
  assert.equal(dib[andStart + 15 * andRowStride + 0], 0x80);
  assert.equal(dib[andStart + 15 * andRowStride + 1], 0x00);
});

test('buildMultiSizeIco produces 6 hybrid frames parsed consistently by parseIcoDirectory and resedit', () => {
  const icoBuf = buildSyntheticMultiSizeIco();
  const parsed = parseIcoDirectory(icoBuf);

  assert.deepEqual(
    parsed.map((e) => e.size),
    [16, 24, 32, 48, 64, 256],
  );
  assert.deepEqual(
    parsed.map((e) => e.format),
    ['DIB', 'DIB', 'DIB', 'DIB', 'DIB', 'PNG'],
  );

  const resedit = loadResedit();
  const iconFile = resedit.Data.IconFile.from(icoBuf);
  assert.equal(iconFile.icons.length, 6);
  iconFile.icons.forEach((item, idx) => {
    const expectedSize = APP_ICON_SIZES[idx];
    if (expectedSize < 256) {
      assert.equal(item.data.isIcon(), true, `frame ${expectedSize}px must be DIB IconItem`);
      assert.equal(item.data.isRaw(), false);
      assert.equal(item.data.width, expectedSize);
      assert.equal(item.data.height, expectedSize);
    } else {
      assert.equal(item.data.isRaw(), true, '256px frame must be PNG RawIconItem');
      assert.equal(item.data.isIcon(), false);
      assert.equal(item.data.width, 256);
      assert.equal(item.data.height, 256);
    }
  });
});

test('parseVersionTuple parses semver/prerelease/4-part versions and clamps uint16 bounds', () => {
  assert.deepEqual(parseVersionTuple('0.1.1'), [0, 1, 1, 0]);
  assert.deepEqual(parseVersionTuple('0.1.1-beta.2'), [0, 1, 1, 0]);
  assert.deepEqual(parseVersionTuple('1.2.3.4'), [1, 2, 3, 4]);
  assert.deepEqual(parseVersionTuple('70000.2.3.99999'), [65535, 2, 3, 65535]);
  assert.throws(() => parseVersionTuple(''), /Invalid version string/);
  assert.throws(() => parseVersionTuple('abc'), /Unable to parse numeric version tuple/);
});

test('patchWin7ExecutableResources patches temp Electron copy, preserves Win7 PE5.2, and launches cleanly', () => {
  assert.equal(
    fs.existsSync(SOURCE_ELECTRON_EXE),
    true,
    `Expected source electron.exe at ${SOURCE_ELECTRON_EXE}`,
  );
  const origStatBefore = fs.statSync(SOURCE_ELECTRON_EXE);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'win7-pe-icon-test-'));
  try {
    const tmpExe = path.join(tmpDir, '机载Harness.exe');
    const tmpIco = path.join(tmpDir, 'icon.ico');
    fs.copyFileSync(SOURCE_ELECTRON_EXE, tmpExe);
    fs.writeFileSync(tmpIco, buildSyntheticMultiSizeIco());

    // Sanity check before patching: unpatched Electron 22 contains default Electron atom icon
    const beforeInspect = inspectWin7ExecutableResources(tmpExe);
    assert.equal(
      beforeInspect.forbiddenElectronHashesFound.includes(ELECTRON_DEFAULT_ICON_SHA256),
      true,
      'Unpatched electron.exe should initially contain default Electron 256px icon hash',
    );

    // Patch icons + VS_VERSION_INFO
    const result = patchWin7ExecutableResources({
      exePath: tmpExe,
      iconPath: tmpIco,
      versionInfo: {
        fileVersion: '0.1.1',
        productVersion: '0.1.1',
      },
    });

    assert.deepEqual(result.iconSizes, [16, 24, 32, 48, 64, 256]);
    assert.equal(result.fixedVersion, '0.1.1.0');

    // Verify PE32+ x64 OS=5.2 Subsystem=5.2 Win7 compatibility is intact
    const peInfo = inspectPeSubsystem(tmpExe);
    assert.equal(peInfo.valid, true);
    assert.equal(peInfo.machine, 'x64 (AMD64)');
    assert.equal(peInfo.peType, 'PE32+');
    assert.equal(peInfo.osVersion, '5.2');
    assert.equal(peInfo.subsystemVersion, '5.2');
    assert.equal(peInfo.win7Compatible, true);

    // Verify RT_GROUP_ICON(id=1) & VS_VERSION_INFO after patching
    const afterInspect = inspectWin7ExecutableResources(tmpExe);
    assert.ok(afterInspect.mainIconGroup);
    assert.equal(afterInspect.mainIconGroup.id, 1);
    assert.equal(afterInspect.mainIconGroup.lang, 1033);
    assert.deepEqual(afterInspect.iconSizes, [16, 24, 32, 48, 64, 256]);
    assert.deepEqual(
      afterInspect.iconFormats,
      [
        { size: 16, format: 'DIB' },
        { size: 24, format: 'DIB' },
        { size: 32, format: 'DIB' },
        { size: 48, format: 'DIB' },
        { size: 64, format: 'DIB' },
        { size: 256, format: 'PNG' },
      ],
    );
    assert.deepEqual(afterInspect.forbiddenElectronHashesFound, []);
    for (const forbiddenHash of FORBIDDEN_ELECTRON_ICON_SHA256S) {
      assert.equal(afterInspect.allRtIconSha256s.includes(forbiddenHash), false);
    }

    assert.equal(afterInspect.fixedVersion, '0.1.1.0');
    assert.equal(afterInspect.fixedProductVersion, '0.1.1.0');
    assert.equal(afterInspect.versionStrings.ProductName, '机载Harness');
    assert.equal(afterInspect.versionStrings.CompanyName, '机载Harness办公助手');
    assert.equal(afterInspect.versionStrings.FileDescription, '机载Harness办公助手');
    assert.equal(afterInspect.versionStrings.InternalName, '机载Harness.exe');
    assert.equal(afterInspect.versionStrings.OriginalFilename, '机载Harness.exe');
    assert.equal(afterInspect.versionStrings.FileVersion, '0.1.1');
    assert.equal(afterInspect.versionStrings.ProductVersion, '0.1.1');
    assert.equal(afterInspect.versionStrings.LegalCopyright, 'Copyright © 2026 AVIC Airborne');
    assert.deepEqual(afterInspect.forbiddenVersionStringsFound, []);

    // Real process launch verification: confirm Windows PE loader executes the patched binary cleanly
    const electronDistDir = path.dirname(SOURCE_ELECTRON_EXE);
    for (const runtimeFile of [
      'ffmpeg.dll',
      'icudtl.dat',
      'v8_context_snapshot.bin',
      'snapshot_blob.bin',
    ]) {
      const srcPath = path.join(electronDistDir, runtimeFile);
      if (fs.existsSync(srcPath)) {
        fs.copyFileSync(srcPath, path.join(tmpDir, runtimeFile));
      }
    }
    const launchEnv = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
    const pathKey = Object.keys(launchEnv).find((k) => k.toLowerCase() === 'path') || 'PATH';
    launchEnv[pathKey] = `${electronDistDir}${path.delimiter}${launchEnv[pathKey] || ''}`;

    const launchOut = execFileSync(
      tmpExe,
      ['-e', 'console.log(JSON.stringify({ electron: process.versions.electron, node: process.versions.node }))'],
      {
        env: launchEnv,
        encoding: 'utf8',
        timeout: 30000,
      },
    ).trim();
    const parsedLaunch = JSON.parse(launchOut);
    assert.equal(parsedLaunch.electron, '22.3.27');
    assert.equal(typeof parsedLaunch.node, 'string');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Confirm temp directory was cleaned up and original electron.exe was never touched
  assert.equal(fs.existsSync(tmpDir), false);
  const origStatAfter = fs.statSync(SOURCE_ELECTRON_EXE);
  assert.equal(origStatAfter.size, origStatBefore.size);
  assert.equal(origStatAfter.mtimeMs, origStatBefore.mtimeMs);
});

test('fail-closed negative cases: missing resedit, missing required icon sizes, and compressed small icons', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'win7-pe-neg-test-'));
  try {
    const emptyStore = path.join(tmpDir, 'empty-pnpm');
    fs.mkdirSync(emptyStore, { recursive: true });

    // 1. Missing resedit must fail closed with explicit store path
    assert.throws(
      () => loadResedit({ pnpmStoreDir: emptyStore, skipDirectRequire: true }),
      (err) => err instanceof Error && err.message.includes('Fail-closed') && err.message.includes(emptyStore),
    );

    // Prepare a dummy target exe file (only path check runs before icon validation)
    const dummyExe = path.join(tmpDir, 'dummy.exe');
    fs.writeFileSync(dummyExe, Buffer.from('MZ'));

    // 2. Single-frame 256px-only ICO must fail closed (missing 16, 32, 48)
    const singleFrameIco = path.join(tmpDir, 'single-256.ico');
    fs.writeFileSync(singleFrameIco, wrapPngAsIco(createSolidPng(256, 256)));
    assert.throws(
      () => patchWin7ExecutableResources({ exePath: dummyExe, iconPath: singleFrameIco }),
      (err) => err instanceof Error && err.message.includes('missing required Win7 icon sizes'),
    );

    // 3. Compressed PNG used for <256px frames must fail closed
    const badCompressedIco = path.join(tmpDir, 'bad-small-png.ico');
    const badIcoBuf = buildMultiSizeIco(
      REQUIRED_EXE_ICON_SIZES.map((size) => ({
        size,
        format: 'png',
        data: createSolidPng(size, size),
      })),
    );
    fs.writeFileSync(badCompressedIco, badIcoBuf);
    assert.throws(
      () => patchWin7ExecutableResources({ exePath: dummyExe, iconPath: badCompressedIco }),
      (err) => err instanceof Error && err.message.includes('must be 32bpp DIB'),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
