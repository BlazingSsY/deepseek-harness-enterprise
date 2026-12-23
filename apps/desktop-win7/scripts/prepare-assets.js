'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const APP_ROOT = path.resolve(__dirname, '..');
const DESKTOP_RESOURCES_DIR = path.resolve(APP_ROOT, '..', 'desktop', 'resources');
const BUILD_DIR = path.join(APP_ROOT, 'build');
const RESOURCES_DIR = path.join(APP_ROOT, 'resources');
const REPO_FALLBACK_DEPLOY_DIR = path.resolve(APP_ROOT, '..', '..', 'deploy', 'enterprise-server');

const APP_ICON_SIZES = Object.freeze([16, 24, 32, 48, 64, 256]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isPngBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIGNATURE);
}

/**
 * Encode a square top-down 32bpp BGRA pixel buffer (< 256px) as a standard Windows
 * ICO DIB frame: 40-byte BITMAPINFOHEADER + bottom-up BGRA XOR bitmap + bottom-up 1bpp AND mask.
 */
function encodeDibIconFrame(size, topDownBgraBuffer) {
  if (!Number.isInteger(size) || size < 1 || size >= 256) {
    throw new Error(`DIB icon frame size must be an integer in [1, 255], received: ${size}`);
  }
  if (!Buffer.isBuffer(topDownBgraBuffer)) {
    throw new TypeError('topDownBgraBuffer must be a Buffer');
  }
  const expectedXorBytes = size * size * 4;
  if (topDownBgraBuffer.length !== expectedXorBytes) {
    throw new Error(
      `Invalid top-down BGRA buffer length for ${size}x${size}: expected ${expectedXorBytes}, got ${topDownBgraBuffer.length}`,
    );
  }

  const headerSize = 40;
  const rowBytes = size * 4;
  const andRowStride = Math.ceil(size / 32) * 4;
  const andBytes = andRowStride * size;
  const out = Buffer.alloc(headerSize + expectedXorBytes + andBytes);

  // BITMAPINFOHEADER (40 bytes, little-endian)
  out.writeUInt32LE(headerSize, 0); // biSize
  out.writeInt32LE(size, 4); // biWidth
  out.writeInt32LE(size * 2, 8); // biHeight (XOR + AND)
  out.writeUInt16LE(1, 12); // biPlanes
  out.writeUInt16LE(32, 14); // biBitCount
  out.writeUInt32LE(0, 16); // biCompression = BI_RGB
  out.writeUInt32LE(expectedXorBytes + andBytes, 20); // biSizeImage
  // biXPelsPerMeter, biYPelsPerMeter, biClrUsed, biClrImportant stay 0

  // XOR bitmap: copy rows bottom-up (src y = size - 1 down to 0)
  for (let dstRow = 0; dstRow < size; dstRow += 1) {
    const srcRow = size - 1 - dstRow;
    const srcStart = srcRow * rowBytes;
    const dstStart = headerSize + dstRow * rowBytes;
    topDownBgraBuffer.copy(out, dstStart, srcStart, srcStart + rowBytes);
  }

  // AND 1bpp mask: bottom-up, MSB-first; alpha === 0 => bit 1 (transparent)
  const andOffset = headerSize + expectedXorBytes;
  for (let dstRow = 0; dstRow < size; dstRow += 1) {
    const srcRow = size - 1 - dstRow;
    const srcRowStart = srcRow * rowBytes;
    const andRowStart = andOffset + dstRow * andRowStride;
    for (let x = 0; x < size; x += 1) {
      const alpha = topDownBgraBuffer[srcRowStart + x * 4 + 3];
      if (alpha === 0) {
        out[andRowStart + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }

  return out;
}

/**
 * Assemble a multi-size Windows ICO buffer from pre-encoded DIB/PNG frames.
 * Each frame must be { size: number, format: 'dib' | 'png', data: Buffer }.
 */
function buildMultiSizeIco(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('buildMultiSizeIco requires a non-empty array of icon frames');
  }

  const seenSizes = new Set();
  const normalizedFrames = frames.map((frame, index) => {
    if (!frame || typeof frame !== 'object') {
      throw new Error(`Invalid icon frame at index ${index}`);
    }
    const { size, format, data } = frame;
    if (!Number.isInteger(size) || size < 1 || size > 256) {
      throw new Error(`Invalid icon frame size at index ${index}: ${size}`);
    }
    if (seenSizes.has(size)) {
      throw new Error(`Duplicate icon frame size ${size} in buildMultiSizeIco`);
    }
    seenSizes.add(size);

    if (!Buffer.isBuffer(data) || data.length === 0) {
      throw new Error(`Icon frame ${size}x${size} must provide a non-empty Buffer`);
    }

    if (format === 'dib') {
      if (size >= 256) {
        throw new Error(`DIB icon frame must have size < 256, got ${size}`);
      }
      if (data.length < 40 || data.readUInt32LE(0) !== 40) {
        throw new Error(`DIB icon frame ${size}x${size} does not start with a 40-byte BITMAPINFOHEADER`);
      }
      const biWidth = data.readInt32LE(4);
      const biHeight = data.readInt32LE(8);
      const biBitCount = data.readUInt16LE(14);
      if (biWidth !== size || biHeight !== size * 2 || biBitCount !== 32) {
        throw new Error(
          `DIB icon frame ${size}x${size} header mismatch: width=${biWidth}, height=${biHeight}, bpp=${biBitCount}`,
        );
      }
    } else if (format === 'png') {
      if (!isPngBuffer(data)) {
        throw new Error(`PNG icon frame ${size}x${size} does not have a valid PNG signature`);
      }
      const pngWidth = data.readUInt32BE(16);
      const pngHeight = data.readUInt32BE(20);
      if (pngWidth !== size || pngHeight !== size) {
        throw new Error(
          `PNG icon frame ${size}x${size} IHDR dimensions mismatch: ${pngWidth}x${pngHeight}`,
        );
      }
    } else {
      throw new Error(`Unsupported icon frame format for ${size}x${size}: ${format}`);
    }

    return { size, format, data };
  });

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type: 1 = ICO
  header.writeUInt16LE(normalizedFrames.length, 4);

  const dirSize = normalizedFrames.length * 16;
  const directory = Buffer.alloc(dirSize);
  let dataOffset = header.length + dirSize;

  normalizedFrames.forEach((frame, index) => {
    const entryOffset = index * 16;
    const dimByte = frame.size === 256 ? 0 : frame.size;
    directory.writeUInt8(dimByte, entryOffset + 0); // bWidth
    directory.writeUInt8(dimByte, entryOffset + 1); // bHeight
    directory.writeUInt8(0, entryOffset + 2); // bColorCount
    directory.writeUInt8(0, entryOffset + 3); // bReserved
    directory.writeUInt16LE(1, entryOffset + 4); // wPlanes
    directory.writeUInt16LE(32, entryOffset + 6); // wBitCount
    directory.writeUInt32LE(frame.data.length, entryOffset + 8); // dwBytesInRes
    directory.writeUInt32LE(dataOffset, entryOffset + 12); // dwImageOffset
    dataOffset += frame.data.length;
  });

  return Buffer.concat([header, directory, ...normalizedFrames.map((f) => f.data)]);
}

/**
 * Parse a Windows ICO buffer into structured directory entries with format detection.
 */
function parseIcoDirectory(icoBuffer) {
  if (!Buffer.isBuffer(icoBuffer) || icoBuffer.length < 6) {
    throw new Error('ICO buffer is empty or truncated (< 6 bytes)');
  }
  const reserved = icoBuffer.readUInt16LE(0);
  const type = icoBuffer.readUInt16LE(2);
  const count = icoBuffer.readUInt16LE(4);
  if (reserved !== 0 || type !== 1 || count < 1) {
    throw new Error(`Invalid ICO header: reserved=${reserved}, type=${type}, count=${count}`);
  }

  const directoryEnd = 6 + count * 16;
  if (icoBuffer.length < directoryEnd) {
    throw new Error(`Truncated ICO directory: expected at least ${directoryEnd} bytes, got ${icoBuffer.length}`);
  }

  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const entryOffset = 6 + i * 16;
    const rawWidth = icoBuffer.readUInt8(entryOffset + 0);
    const rawHeight = icoBuffer.readUInt8(entryOffset + 1);
    const width = rawWidth === 0 ? 256 : rawWidth;
    const height = rawHeight === 0 ? 256 : rawHeight;
    const bitCount = icoBuffer.readUInt16LE(entryOffset + 6);
    const dataSize = icoBuffer.readUInt32LE(entryOffset + 8);
    const dataOffset = icoBuffer.readUInt32LE(entryOffset + 12);

    if (dataOffset < directoryEnd || dataSize === 0 || dataOffset + dataSize > icoBuffer.length) {
      throw new Error(
        `Invalid ICO entry #${i} slice: offset=${dataOffset}, size=${dataSize}, total=${icoBuffer.length}`,
      );
    }

    const data = icoBuffer.subarray(dataOffset, dataOffset + dataSize);
    let format = 'OTHER';
    if (isPngBuffer(data)) {
      format = 'PNG';
    } else if (data.length >= 40 && data.readUInt32LE(0) === 40) {
      format = 'DIB';
    }

    entries.push({
      size: width,
      width,
      height,
      bitCount,
      format,
      dataSize,
      dataOffset,
      data,
    });
  }

  return entries;
}

/**
 * Wrap a PNG buffer (<= 256x256) into a valid single-entry Windows ICO buffer.
 * Preserved for backwards compatibility.
 */
function wrapPngAsIco(pngBuffer) {
  if (!isPngBuffer(pngBuffer)) {
    throw new Error('wrapPngAsIco requires a valid PNG buffer');
  }
  const width = pngBuffer.readUInt32BE(16);
  const height = pngBuffer.readUInt32BE(20);
  if (width > 256 || height > 256) {
    throw new Error(`PNG dimensions ${width}x${height} exceed 256x256 ICO limit`);
  }

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);

  const entry = Buffer.alloc(16);
  entry.writeUInt8(width === 256 ? 0 : width, 0);
  entry.writeUInt8(height === 256 ? 0 : height, 1);
  entry.writeUInt8(0, 2);
  entry.writeUInt8(0, 3);
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(pngBuffer.length, 8);
  entry.writeUInt32LE(header.length + entry.length, 12);

  return Buffer.concat([header, entry, pngBuffer]);
}

/**
 * Render all Win7 icon frames in a single PowerShell System.Drawing invocation.
 * Sizes < 256 are exported as raw top-down BGRA (.bgra); 256 is exported as PNG (.png).
 */
function renderMultiSizeIconWindows(srcPng, sizes = APP_ICON_SIZES) {
  if (!fs.existsSync(srcPng)) {
    throw new Error(`Brand icon source PNG not found: ${srcPng}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'win7-icon-render-'));
  const psFile = path.join(tmpDir, 'render-icons.ps1');

  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Drawing',
    '$srcPath = $env:DSH_WIN7_ICON_SRC',
    '$outDir = $env:DSH_WIN7_ICON_OUT_DIR',
    "$sizes = $env:DSH_WIN7_ICON_SIZES.Split(',') | ForEach-Object { [int]$_ }",
    '$src = $null',
    'try {',
    '  $src = [System.Drawing.Image]::FromFile($srcPath)',
    '  foreach ($size in $sizes) {',
    '    $bmp = $null',
    '    $g = $null',
    '    try {',
    '      $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)',
    '      $g = [System.Drawing.Graphics]::FromImage($bmp)',
    '      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality',
    '      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality',
    '      $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality',
    '      $g.Clear([System.Drawing.Color]::Transparent)',
    '      $scale = [Math]::Min($size / [double]$src.Width, $size / [double]$src.Height)',
    '      $drawW = [Math]::Max(1, [int][Math]::Round($src.Width * $scale))',
    '      $drawH = [Math]::Max(1, [int][Math]::Round($src.Height * $scale))',
    '      $drawX = [int][Math]::Floor(($size - $drawW) / 2.0)',
    '      $drawY = [int][Math]::Floor(($size - $drawH) / 2.0)',
    '      $g.DrawImage($src, $drawX, $drawY, $drawW, $drawH)',
    '      $g.Flush()',
    '      if ($size -lt 256) {',
    '        $rect = New-Object System.Drawing.Rectangle(0, 0, $size, $size)',
    '        $bmpData = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)',
    '        try {',
    '          $rowBytes = $size * 4',
    '          $stride = $bmpData.Stride',
    '          $raw = New-Object byte[] ($rowBytes * $size)',
    '          if ($stride -eq $rowBytes) {',
    '            [System.Runtime.InteropServices.Marshal]::Copy($bmpData.Scan0, $raw, 0, $raw.Length)',
    '          } else {',
    '            $basePtr = $bmpData.Scan0.ToInt64()',
    '            for ($y = 0; $y -lt $size; $y++) {',
    '              $rowPtr = [System.IntPtr]::new($basePtr + ($y * $stride))',
    '              [System.Runtime.InteropServices.Marshal]::Copy($rowPtr, $raw, $y * $rowBytes, $rowBytes)',
    '            }',
    '          }',
    '          $outFile = Join-Path $outDir ("{0}.bgra" -f $size)',
    '          [System.IO.File]::WriteAllBytes($outFile, $raw)',
    '        } finally {',
    '          $bmp.UnlockBits($bmpData)',
    '        }',
    '      } else {',
    '        $outFile = Join-Path $outDir ("{0}.png" -f $size)',
    '        $bmp.Save($outFile, [System.Drawing.Imaging.ImageFormat]::Png)',
    '      }',
    '    } finally {',
    '      if ($null -ne $g) { $g.Dispose() }',
    '      if ($null -ne $bmp) { $bmp.Dispose() }',
    '    }',
    '  }',
    '} finally {',
    '  if ($null -ne $src) { $src.Dispose() }',
    '}',
  ].join('\n');

  try {
    fs.writeFileSync(psFile, psScript, 'utf8');
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile],
      {
        stdio: 'pipe',
        env: Object.assign({}, process.env, {
          DSH_WIN7_ICON_SRC: srcPng,
          DSH_WIN7_ICON_OUT_DIR: tmpDir,
          DSH_WIN7_ICON_SIZES: sizes.join(','),
        }),
      },
    );

    const frames = sizes.map((size) => {
      if (size < 256) {
        const bgraPath = path.join(tmpDir, `${size}.bgra`);
        if (!fs.existsSync(bgraPath)) {
          throw new Error(`Expected rendered BGRA frame missing: ${bgraPath}`);
        }
        const bgraBuf = fs.readFileSync(bgraPath);
        return {
          size,
          format: 'dib',
          data: encodeDibIconFrame(size, bgraBuf),
        };
      }
      const pngPath = path.join(tmpDir, `${size}.png`);
      if (!fs.existsSync(pngPath)) {
        throw new Error(`Expected rendered PNG frame missing: ${pngPath}`);
      }
      return {
        size,
        format: 'png',
        data: fs.readFileSync(pngPath),
      };
    });

    const icoBuf = buildMultiSizeIco(frames);
    const parsed = parseIcoDirectory(icoBuf);
    if (parsed.length !== sizes.length) {
      throw new Error(`Generated ICO frame count mismatch: expected ${sizes.length}, got ${parsed.length}`);
    }
    for (let i = 0; i < sizes.length; i += 1) {
      const expectedSize = sizes[i];
      const expectedFormat = expectedSize < 256 ? 'DIB' : 'PNG';
      if (parsed[i].size !== expectedSize || parsed[i].format !== expectedFormat) {
        throw new Error(
          `Generated ICO frame #${i} mismatch: expected ${expectedSize}px ${expectedFormat}, got ${parsed[i].size}px ${parsed[i].format}`,
        );
      }
    }

    return { icoBuf, entries: parsed };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function prepareIcons() {
  fs.mkdirSync(BUILD_DIR, { recursive: true });

  const srcPng = path.join(DESKTOP_RESOURCES_DIR, 'icon-windows.png');
  const srcTrayIco = path.join(DESKTOP_RESOURCES_DIR, 'tray-windows.ico');
  const dstLogoPng = path.join(BUILD_DIR, 'logo.png');
  const dstTrayIco = path.join(BUILD_DIR, 'tray-windows.ico');
  const dstAppIco = path.join(BUILD_DIR, 'icon.ico');

  if (fs.existsSync(srcTrayIco)) {
    fs.copyFileSync(srcTrayIco, dstTrayIco);
    console.log(`[prepare-assets] Copied tray icon -> ${dstTrayIco}`);
  } else {
    console.warn(`[prepare-assets] Warning: tray icon not found at ${srcTrayIco}`);
  }

  if (!fs.existsSync(srcPng)) {
    throw new Error(
      `[prepare-assets] Fail-closed: brand icon source PNG not found at ${srcPng}. ` +
        'Refusing to fall back to tray-windows.ico.',
    );
  }

  fs.copyFileSync(srcPng, dstLogoPng);
  console.log(`[prepare-assets] Copied brand logo -> ${dstLogoPng}`);

  const { icoBuf, entries } = renderMultiSizeIconWindows(srcPng, APP_ICON_SIZES);
  fs.writeFileSync(dstAppIco, icoBuf);
  const frameSummary = entries.map((e) => `${e.size}x${e.size}(${e.format},${e.dataSize}B)`).join(', ');
  console.log(
    `[prepare-assets] Generated multi-size app icon -> ${dstAppIco} (${icoBuf.length} bytes: ${frameSummary})`,
  );
}

function injectEnterpriseConfigAndCa() {
  fs.mkdirSync(RESOURCES_DIR, { recursive: true });

  const deployDir = process.env.DSH_WIN7_DEPLOY_DIR || REPO_FALLBACK_DEPLOY_DIR;
  const caCandidates = [
    process.env.DSH_WIN7_CA_PEM_PATH,
    path.join(deployDir, 'certs', 'ca.pem'),
    path.join(deployDir, 'ca.pem'),
  ].filter(Boolean);
  const caSrcPath = caCandidates.find((p) => fs.existsSync(p)) || '';
  const metadataPath = path.join(deployDir, 'client-embed-metadata.json');

  let metadata = {};
  if (fs.existsSync(metadataPath)) {
    try {
      metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) || {};
      console.log(`[prepare-assets] Loaded deployment metadata from ${metadataPath}`);
    } catch (err) {
      console.warn(`[prepare-assets] Failed to parse ${metadataPath}: ${err.message}`);
    }
  } else if (!process.env.DSH_WIN7_CLIENT_KEY) {
    console.warn(
      `[prepare-assets] Notice: deployment metadata not found in ${deployDir}. ` +
        'Set DSH_WIN7_DEPLOY_DIR (or DSH_WIN7_CA_PEM_PATH + DSH_WIN7_CLIENT_KEY) to embed enterprise credentials.',
    );
  }

  const dstCaPath = path.join(RESOURCES_DIR, 'ca.pem');
  if (caSrcPath && fs.existsSync(caSrcPath)) {
    fs.copyFileSync(caSrcPath, dstCaPath);
    console.log(`[prepare-assets] Injected enterprise CA (gitignored) -> ${dstCaPath}`);
  } else if (fs.existsSync(dstCaPath)) {
    console.log(`[prepare-assets] Keeping existing local CA at ${dstCaPath}`);
  } else {
    console.warn(
      `[prepare-assets] Notice: CA certificate not found (checked DSH_WIN7_CA_PEM_PATH and ${deployDir}). ` +
        'Set DSH_WIN7_DEPLOY_DIR or DSH_WIN7_CA_PEM_PATH, or place ca.pem next to the executable at runtime.',
    );
  }

  const serverUrl =
    process.env.DSH_WIN7_SERVER_URL
    || metadata.serverUrl
    || metadata.enterpriseServerUrl
    || metadata.gatewayUrl
    || metadata.baseUrl
    || 'https://harness.jz';

  const clientKey =
    process.env.DSH_WIN7_CLIENT_KEY
    || metadata.clientKey
    || (metadata.client && metadata.client.key)
    || '';

  const dstConfigPath = path.join(RESOURCES_DIR, 'config.json');
  const runtimeConfig = {
    serverUrl,
    clientKey,
    caCertPath: 'ca.pem',
  };

  if (clientKey || !fs.existsSync(dstConfigPath)) {
    fs.writeFileSync(dstConfigPath, JSON.stringify(runtimeConfig, null, 2) + '\n', 'utf8');
    console.log(
      `[prepare-assets] Wrote local config (gitignored) -> ${dstConfigPath} ` +
        `(serverUrl=${serverUrl}, clientKey=${clientKey ? '<present>' : '<empty>'})`,
    );
  }
}

function main() {
  prepareIcons();
  injectEnterpriseConfigAndCa();
}

if (require.main === module) {
  main();
}

module.exports = {
  APP_ICON_SIZES,
  encodeDibIconFrame,
  buildMultiSizeIco,
  parseIcoDirectory,
  wrapPngAsIco,
  prepareIcons,
  injectEnterpriseConfigAndCa,
};
