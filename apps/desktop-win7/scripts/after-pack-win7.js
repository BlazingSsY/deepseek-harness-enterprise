'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const APP_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PNPM_STORE_DIR = path.resolve(APP_ROOT, '..', '..', 'node_modules', '.pnpm');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ELECTRON_DEFAULT_ICON_SHA256 =
  'f6d386ce78023523091cd810437c7994531c4b739712841e69572487f36fb43b';

const FORBIDDEN_ELECTRON_ICON_SHA256S = Object.freeze([
  'a91b53dfa548aadf54a17a7178fc0468929675aba3b7c63ececc67aa98067297', // Electron 22 16x16 DIB
  'ebddfa9d9e5eb4c41480849d8c2668a142e73dc72d853e11e90576249f276534', // Electron 22 32x32 DIB
  'b6631bf131a080cb0b632a6ed3cb684a4555498fa26492fd2a9f43073e179d9e', // Electron 22 48x48 DIB
  ELECTRON_DEFAULT_ICON_SHA256, // Electron 22 256x256 PNG
]);

const FORBIDDEN_ELECTRON_ICON_SET = new Set(FORBIDDEN_ELECTRON_ICON_SHA256S);
const REQUIRED_EXE_ICON_SIZES = Object.freeze([16, 32, 48, 256]);
const FORBIDDEN_VERSION_RE = /GitHub|\bElectron\b|electron\.exe/i;

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isPngBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIGNATURE);
}

function detectRtIconFormat(buf) {
  if (isPngBuffer(buf)) {
    return 'PNG';
  }
  if (Buffer.isBuffer(buf) && buf.length >= 40 && buf.readUInt32LE(0) === 40) {
    return 'DIB';
  }
  return 'OTHER';
}

function assertRegularFile(filePath, label) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new Error(`${label} path must be a non-empty string`);
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    throw new Error(`${label} not found at ${filePath}: ${err.message}`);
  }
  if (!stat.isFile()) {
    throw new Error(`${label} is not a regular file: ${filePath}`);
  }
}

/**
 * Deterministically load pure-JS resedit without network calls or lockfile edits.
 * Order: explicit options.reseditPath -> require('resedit') (unless skipDirectRequire)
 * -> enterprise/node_modules/.pnpm/resedit@*\/node_modules/resedit/dist/index.js (resedit@1.7.2 first).
 */
function loadResedit(options = {}) {
  if (options && options.reseditPath) {
    assertRegularFile(options.reseditPath, 'resedit module');
    return require(options.reseditPath);
  }

  if (!options || !options.skipDirectRequire) {
    try {
      return require('resedit');
    } catch (err) {
      if (!err || err.code !== 'MODULE_NOT_FOUND') {
        throw err;
      }
    }
  }

  const pnpmStoreDir = (options && options.pnpmStoreDir) || DEFAULT_PNPM_STORE_DIR;
  if (fs.existsSync(pnpmStoreDir)) {
    const candidates = fs
      .readdirSync(pnpmStoreDir)
      .filter((name) => name.startsWith('resedit@'))
      .sort((a, b) => {
        if (a === 'resedit@1.7.2' && b !== 'resedit@1.7.2') return -1;
        if (b === 'resedit@1.7.2' && a !== 'resedit@1.7.2') return 1;
        return a.localeCompare(b, 'en');
      });

    for (const dirName of candidates) {
      const entryPath = path.join(pnpmStoreDir, dirName, 'node_modules', 'resedit', 'dist', 'index.js');
      if (fs.existsSync(entryPath) && fs.statSync(entryPath).isFile()) {
        return require(entryPath);
      }
    }
  }

  throw new Error(
    `Fail-closed: unable to locate pure-JS 'resedit' module (searched require('resedit') and ${pnpmStoreDir}). ` +
      'Run `pnpm install` in enterprise/ to restore resedit@1.7.2 before packaging Win7 artifacts.',
  );
}

/**
 * Parse a semver/dotted version string into a 4-element uint16 tuple [major, minor, patch, revision].
 * Pre-release/build suffixes (e.g. '0.1.1-beta.2') are ignored so revision defaults to 0.
 */
function parseVersionTuple(versionStr) {
  if (typeof versionStr !== 'string' || versionStr.trim().length === 0) {
    throw new Error(`Invalid version string: ${String(versionStr)}`);
  }
  const core = versionStr.trim().split(/[-+]/)[0];
  const rawParts = core.split('.');
  if (rawParts.length === 0 || !/^\d+$/.test(rawParts[0])) {
    throw new Error(`Unable to parse numeric version tuple from '${versionStr}'`);
  }

  const tuple = [0, 0, 0, 0];
  for (let i = 0; i < 4 && i < rawParts.length; i += 1) {
    if (!/^\d+$/.test(rawParts[i])) {
      break;
    }
    const parsed = Number.parseInt(rawParts[i], 10);
    tuple[i] = Math.max(0, Math.min(65535, parsed));
  }
  return tuple;
}

function formatFixedVersion(ms, ls) {
  const major = (ms >>> 16) & 0xffff;
  const minor = ms & 0xffff;
  const patch = (ls >>> 16) & 0xffff;
  const rev = ls & 0xffff;
  return `${major}.${minor}.${patch}.${rev}`;
}

function readPackageDefaults() {
  const pkgPath = path.join(APP_ROOT, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  return {
    version: pkg.version || '0.1.2',
  };
}

/**
 * Inspect RT_GROUP_ICON, RT_ICON, and VS_VERSION_INFO resources inside a Windows PE file.
 */
function inspectWin7ExecutableResources(exePath, options = {}) {
  assertRegularFile(exePath, 'PE executable');
  const resedit = (options && options.resedit) || loadResedit(options);

  const exeBuf = fs.readFileSync(exePath);
  const executable = resedit.NtExecutable.from(exeBuf);
  const res = resedit.NtExecutableResource.from(executable);

  // Index all RT_ICON (type === 3) entries and collect their SHA-256 digests
  const rtIconByKey = new Map();
  const allRtIconSha256s = [];
  for (const entry of res.entries) {
    if (entry.type === 3) {
      const buf = Buffer.from(entry.bin);
      const digest = sha256Buffer(buf);
      allRtIconSha256s.push(digest);
      rtIconByKey.set(`${String(entry.lang)}:${String(entry.id)}`, {
        id: entry.id,
        lang: entry.lang,
        buf,
        format: detectRtIconFormat(buf),
        sha256: digest,
      });
    }
  }

  const groupsRaw = resedit.Resource.IconGroupEntry.fromEntries(res.entries);
  const iconGroups = groupsRaw.map((group) => {
    const icons = group.icons.map((item) => {
      const rtIcon = rtIconByKey.get(`${String(group.lang)}:${String(item.iconID)}`) || null;
      const width = item.width === 0 ? 256 : item.width;
      const height = item.height === 0 ? 256 : item.height;
      return {
        iconID: item.iconID,
        width,
        height,
        size: width,
        bitCount: item.bitCount,
        dataSize: rtIcon ? rtIcon.buf.length : item.dataSize,
        format: rtIcon ? rtIcon.format : 'MISSING',
        sha256: rtIcon ? rtIcon.sha256 : null,
      };
    });
    return {
      id: group.id,
      lang: group.lang,
      icons,
    };
  });

  const mainIconGroup = iconGroups.find((g) => g.id === 1) || null;
  const primaryIconGroup = mainIconGroup || iconGroups[0] || null;

  const forbiddenElectronHashesFound = allRtIconSha256s.filter((hash) =>
    FORBIDDEN_ELECTRON_ICON_SET.has(hash),
  );

  // Inspect VS_VERSION_INFO
  const viList = resedit.Resource.VersionInfo.fromEntries(res.entries);
  let versionLang = null;
  let fixedFileVersion = null;
  let fixedProductVersion = null;
  let versionStrings = {};
  const allVersionStringTables = [];
  const forbiddenVersionStringsFound = [];

  if (viList.length > 0) {
    const vi = viList[0];
    fixedFileVersion = formatFixedVersion(vi.fixedInfo.fileVersionMS, vi.fixedInfo.fileVersionLS);
    fixedProductVersion = formatFixedVersion(
      vi.fixedInfo.productVersionMS,
      vi.fixedInfo.productVersionLS,
    );
    const langs = vi.getAllLanguagesForStringValues();
    for (const langObj of langs) {
      const strings = vi.getStringValues(langObj) || {};
      allVersionStringTables.push({
        lang: langObj.lang,
        codepage: langObj.codepage,
        strings,
      });
      for (const [key, value] of Object.entries(strings)) {
        if (typeof value === 'string' && FORBIDDEN_VERSION_RE.test(value)) {
          forbiddenVersionStringsFound.push({
            lang: langObj.lang,
            codepage: langObj.codepage,
            key,
            value,
          });
        }
      }
    }
    if (allVersionStringTables.length > 0) {
      versionLang = {
        lang: allVersionStringTables[0].lang,
        codepage: allVersionStringTables[0].codepage,
      };
      versionStrings = Object.assign({}, allVersionStringTables[0].strings);
    }
  }

  return {
    exePath,
    iconGroups,
    mainIconGroup,
    primaryIconGroup,
    iconSizes: primaryIconGroup ? primaryIconGroup.icons.map((i) => i.size) : [],
    iconFormats: primaryIconGroup
      ? primaryIconGroup.icons.map((i) => ({ size: i.size, format: i.format }))
      : [],
    iconSha256s: primaryIconGroup ? primaryIconGroup.icons.map((i) => i.sha256) : [],
    allRtIconSha256s,
    forbiddenElectronHashesFound,
    versionLang,
    fixedVersion: fixedFileVersion,
    fixedFileVersion,
    fixedProductVersion,
    versionStrings,
    allVersionStringTables,
    forbiddenVersionStringsFound,
  };
}

function validateSourceIconFile(iconFile, iconPath) {
  if (!iconFile || !Array.isArray(iconFile.icons) || iconFile.icons.length === 0) {
    throw new Error(`Icon file contains no icon frames: ${iconPath}`);
  }

  const foundSizes = new Set();
  for (const item of iconFile.icons) {
    const data = item && item.data;
    if (!data) {
      throw new Error(`Malformed icon entry in ${iconPath}`);
    }

    const isDib = typeof data.isIcon === 'function' && data.isIcon();
    const isPng = typeof data.isRaw === 'function' && data.isRaw();

    let width;
    let height;
    if (isDib) {
      width = data.width != null ? data.width : data.bitmapInfo.width;
      height = data.height != null ? data.height : Math.abs(data.bitmapInfo.height) / 2;
    } else if (isPng) {
      width = data.width;
      height = data.height;
    } else {
      throw new Error(`Unsupported resedit icon item type in ${iconPath}`);
    }

    if (width !== height || width <= 0) {
      throw new Error(`Non-square or invalid icon frame ${width}x${height} in ${iconPath}`);
    }
    if (width < 256 && !isDib) {
      throw new Error(
        `Fail-closed: icon frame ${width}x${width} in ${iconPath} must be 32bpp DIB (isIcon()===true), not compressed PNG`,
      );
    }
    if (width === 256 && !isPng) {
      throw new Error(
        `Fail-closed: icon frame 256x256 in ${iconPath} must be PNG-in-ICO (isRaw()===true)`,
      );
    }

    foundSizes.add(width);
  }

  const missingSizes = REQUIRED_EXE_ICON_SIZES.filter((size) => !foundSizes.has(size));
  if (missingSizes.length > 0) {
    throw new Error(
      `Fail-closed: icon file ${iconPath} is missing required Win7 icon sizes [${missingSizes.join(', ')}] ` +
        `(found [${Array.from(foundSizes).sort((a, b) => a - b).join(', ')}])`,
    );
  }
}

function writeExecutableAtomically(exePath, patchedBuf) {
  const dir = path.dirname(exePath);
  const base = path.basename(exePath);
  const tmpPath = path.join(dir, `.${base}.resedit-${process.pid}-${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, patchedBuf);
    fs.renameSync(tmpPath, exePath);
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (_) {
        // Ignore cleanup failure when surfacing write error
      }
    }
    throw err;
  }
}

/**
 * Patch RT_GROUP_ICON (id=1) and VS_VERSION_INFO of a Win7 Electron executable in pure JS,
 * preserving PE32+ x64 OS/Subsystem 5.2 headers, then self-verify the written binary.
 */
function patchWin7ExecutableResources(options) {
  const { exePath, iconPath, versionInfo = {}, resedit: providedResedit } = options || {};
  assertRegularFile(exePath, 'Target executable');
  assertRegularFile(iconPath, 'Source icon file');

  const resedit = providedResedit || loadResedit();
  const defaults = readPackageDefaults();

  const iconBuf = fs.readFileSync(iconPath);
  const iconFile = resedit.Data.IconFile.from(iconBuf);
  validateSourceIconFile(iconFile, iconPath);

  const exeBuf = fs.readFileSync(exePath);
  const executable = resedit.NtExecutable.from(exeBuf);
  const res = resedit.NtExecutableResource.from(executable);

  // 1. Replace RT_GROUP_ICON id=1 (and drop obsolete Electron RT_ICON frames)
  const existingGroups = resedit.Resource.IconGroupEntry.fromEntries(res.entries);
  const existingMainGroup = existingGroups.find((g) => g.id === 1);
  const iconLang = existingMainGroup ? existingMainGroup.lang : 0x0409;
  resedit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    1,
    iconLang,
    iconFile.icons.map((i) => i.data),
  );

  // 2. Replace VS_VERSION_INFO (numeric 4-tuple first, then string table)
  const fileVersion = versionInfo.fileVersion || versionInfo.FileVersion || defaults.version;
  const productVersion = versionInfo.productVersion || versionInfo.ProductVersion || fileVersion;
  const companyName = versionInfo.companyName || versionInfo.CompanyName || '机载Harness办公助手';
  const fileDescription =
    versionInfo.fileDescription || versionInfo.FileDescription || '机载Harness办公助手';
  const productName = versionInfo.productName || versionInfo.ProductName || '机载Harness';
  const internalName = versionInfo.internalName || versionInfo.InternalName || '机载Harness.exe';
  const originalFilename =
    versionInfo.originalFilename || versionInfo.OriginalFilename || '机载Harness.exe';
  const legalCopyright =
    versionInfo.legalCopyright || versionInfo.LegalCopyright || 'Copyright © 2026 AVIC Airborne';

  const viList = resedit.Resource.VersionInfo.fromEntries(res.entries);
  const vi = viList.length > 0 ? viList[0] : resedit.Resource.VersionInfo.createEmpty();
  const existingLangs = vi.getAllLanguagesForStringValues();
  const lang = existingLangs.length > 0 ? existingLangs[0] : { lang: 0x0409, codepage: 1200 };
  if (vi.lang === undefined || vi.lang === null || vi.lang === '') {
    vi.lang = lang.lang;
  }

  const [fMaj, fMin, fPat, fRev] = parseVersionTuple(fileVersion);
  const [pMaj, pMin, pPat, pRev] = parseVersionTuple(productVersion);
  vi.setFileVersion(fMaj, fMin, fPat, fRev, lang.lang);
  vi.setProductVersion(pMaj, pMin, pPat, pRev, lang.lang);

  const desiredStrings = {
    CompanyName: companyName,
    FileDescription: fileDescription,
    FileVersion: fileVersion,
    InternalName: internalName,
    LegalCopyright: legalCopyright,
    OriginalFilename: originalFilename,
    ProductName: productName,
    ProductVersion: productVersion,
  };
  vi.setStringValues(lang, desiredStrings);
  vi.outputToResourceEntries(res.entries);

  // 3. Emit resources and write patched PE binary back
  res.outputResource(executable);
  const patchedBuf = Buffer.from(executable.generate());
  writeExecutableAtomically(exePath, patchedBuf);

  // 4. Immediate read-back self-check (fail-closed)
  const verification = inspectWin7ExecutableResources(exePath, { resedit });
  if (!verification.mainIconGroup || verification.mainIconGroup.id !== 1) {
    throw new Error(`Post-patch verification failed: RT_GROUP_ICON(id=1) missing in ${exePath}`);
  }

  const actualSizes = new Set(verification.mainIconGroup.icons.map((i) => i.size));
  const missingAfterPatch = REQUIRED_EXE_ICON_SIZES.filter((s) => !actualSizes.has(s));
  if (missingAfterPatch.length > 0) {
    throw new Error(
      `Post-patch verification failed: missing icon sizes [${missingAfterPatch.join(', ')}] in ${exePath}`,
    );
  }
  for (const icon of verification.mainIconGroup.icons) {
    const expectedFmt = icon.size < 256 ? 'DIB' : 'PNG';
    if (icon.format !== expectedFmt) {
      throw new Error(
        `Post-patch verification failed: ${icon.size}x${icon.size} format is ${icon.format}, expected ${expectedFmt}`,
      );
    }
  }
  if (verification.forbiddenElectronHashesFound.length > 0) {
    throw new Error(
      `Post-patch verification failed: forbidden default Electron icon hash(es) still present in ${exePath}: ` +
        verification.forbiddenElectronHashesFound.join(', '),
    );
  }
  if (verification.forbiddenVersionStringsFound.length > 0) {
    const leaked = verification.forbiddenVersionStringsFound
      .map((item) => `${item.key}=${item.value}`)
      .join('; ');
    throw new Error(
      `Post-patch verification failed: forbidden Electron/GitHub version strings remain in ${exePath}: ${leaked}`,
    );
  }

  for (const [key, expectedVal] of Object.entries(desiredStrings)) {
    if (verification.versionStrings[key] !== expectedVal) {
      throw new Error(
        `Post-patch verification failed: VS_VERSION_INFO.${key} expected '${expectedVal}', got '${verification.versionStrings[key]}'`,
      );
    }
  }

  return {
    exePath,
    iconSizes: verification.iconSizes,
    iconFormats: verification.iconFormats,
    iconSha256s: verification.iconSha256s,
    versionStrings: verification.versionStrings,
    fixedVersion: verification.fixedVersion,
    fixedFileVersion: verification.fixedFileVersion,
    fixedProductVersion: verification.fixedProductVersion,
  };
}

/**
 * electron-builder afterPack hook for Windows 7 packaging.
 */
async function afterPack(context) {
  if (!context || context.electronPlatformName !== 'win32') {
    return;
  }

  const appInfo = context.packager && context.packager.appInfo;
  const executableName = (appInfo && appInfo.productFilename) || '机载Harness';
  const exePath = path.join(context.appOutDir, `${executableName}.exe`);
  const iconPath = path.join(APP_ROOT, 'build', 'icon.ico');
  const defaults = readPackageDefaults();

  const summary = patchWin7ExecutableResources({
    exePath,
    iconPath,
    versionInfo: {
      companyName: '机载Harness办公助手',
      fileDescription: '机载Harness办公助手',
      productName: '机载Harness',
      internalName: `${executableName}.exe`,
      originalFilename: `${executableName}.exe`,
      legalCopyright: 'Copyright © 2026 AVIC Airborne',
      fileVersion: defaults.version,
      productVersion: defaults.version,
    },
  });

  const framesLabel = summary.iconFormats.map((f) => `${f.size}px:${f.format}`).join(', ');
  console.log(
    `[after-pack-win7] Patched PE resources for ${exePath} ` +
      `(icons=[${framesLabel}], version=${summary.versionStrings.ProductVersion}, fixed=${summary.fixedVersion})`,
  );
  return summary;
}

module.exports = afterPack;
module.exports.default = afterPack;
module.exports.afterPack = afterPack;
module.exports.ELECTRON_DEFAULT_ICON_SHA256 = ELECTRON_DEFAULT_ICON_SHA256;
module.exports.FORBIDDEN_ELECTRON_ICON_SHA256S = FORBIDDEN_ELECTRON_ICON_SHA256S;
module.exports.REQUIRED_EXE_ICON_SIZES = REQUIRED_EXE_ICON_SIZES;
module.exports.loadResedit = loadResedit;
module.exports.parseVersionTuple = parseVersionTuple;
module.exports.inspectWin7ExecutableResources = inspectWin7ExecutableResources;
module.exports.patchWin7ExecutableResources = patchWin7ExecutableResources;
