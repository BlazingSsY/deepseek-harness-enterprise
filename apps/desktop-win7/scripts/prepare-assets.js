'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const APP_ROOT = path.resolve(__dirname, '..');
const DESKTOP_RESOURCES_DIR = path.resolve(APP_ROOT, '..', 'desktop', 'resources');
const BUILD_DIR = path.join(APP_ROOT, 'build');
const RESOURCES_DIR = path.join(APP_ROOT, 'resources');
const REPO_FALLBACK_DEPLOY_DIR = path.resolve(APP_ROOT, '..', '..', 'deploy', 'enterprise-server');

/**
 * Wrap a PNG buffer (<= 256x256) into a valid single-entry Windows ICO buffer.
 * Windows Vista/7+ natively supports PNG-compressed 256x256 icons.
 */
function wrapPngAsIco(pngBuffer) {
  const width = pngBuffer.readUInt32BE(16);
  const height = pngBuffer.readUInt32BE(20);
  if (width > 256 || height > 256) {
    throw new Error(`PNG dimensions ${width}x${height} exceed 256x256 ICO limit`);
  }

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type: 1 = ICO
  header.writeUInt16LE(1, 4); // Image count: 1

  const entry = Buffer.alloc(16);
  entry.writeUInt8(width === 256 ? 0 : width, 0);
  entry.writeUInt8(height === 256 ? 0 : height, 1);
  entry.writeUInt8(0, 2); // Color palette
  entry.writeUInt8(0, 3); // Reserved
  entry.writeUInt16LE(1, 4); // Color planes
  entry.writeUInt16LE(32, 6); // Bits per pixel
  entry.writeUInt32LE(pngBuffer.length, 8); // Data size
  entry.writeUInt32LE(header.length + entry.length, 12); // Data offset

  return Buffer.concat([header, entry, pngBuffer]);
}

function resizePngTo256Windows(srcPng, dstPng) {
  const psScript = [
    'Add-Type -AssemblyName System.Drawing',
    `$src = [System.Drawing.Image]::FromFile('${srcPng.replace(/'/g, "''")}')`,
    '$bmp = New-Object System.Drawing.Bitmap(256, 256)',
    '$g = [System.Drawing.Graphics]::FromImage($bmp)',
    '$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '$g.DrawImage($src, 0, 0, 256, 256)',
    `$bmp.Save('${dstPng.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)`,
    '$g.Dispose(); $bmp.Dispose(); $src.Dispose()',
  ].join('; ');

  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    stdio: 'pipe',
  });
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

  if (fs.existsSync(srcPng)) {
    fs.copyFileSync(srcPng, dstLogoPng);
    console.log(`[prepare-assets] Copied brand logo -> ${dstLogoPng}`);

    try {
      let pngBuf = fs.readFileSync(srcPng);
      const width = pngBuf.readUInt32BE(16);
      const height = pngBuf.readUInt32BE(20);
      if (width > 256 || height > 256) {
        const tmp256 = path.join(BUILD_DIR, '.icon-256.tmp.png');
        try {
          resizePngTo256Windows(srcPng, tmp256);
          pngBuf = fs.readFileSync(tmp256);
        } finally {
          if (fs.existsSync(tmp256)) fs.unlinkSync(tmp256);
        }
      }
      const icoBuf = wrapPngAsIco(pngBuf);
      fs.writeFileSync(dstAppIco, icoBuf);
      console.log(`[prepare-assets] Generated app icon -> ${dstAppIco} (${icoBuf.length} bytes)`);
    } catch (err) {
      if (fs.existsSync(dstTrayIco)) {
        fs.copyFileSync(dstTrayIco, dstAppIco);
        console.warn(
          `[prepare-assets] Fallback: copied tray-windows.ico to icon.ico (${err.message})`,
        );
      } else {
        throw err;
      }
    }
  } else if (fs.existsSync(dstTrayIco)) {
    fs.copyFileSync(dstTrayIco, dstAppIco);
  }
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
  wrapPngAsIco,
  prepareIcons,
  injectEnterpriseConfigAndCa,
};
