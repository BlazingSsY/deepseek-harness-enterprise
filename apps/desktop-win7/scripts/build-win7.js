'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { prepareIcons, injectEnterpriseConfigAndCa } = require('./prepare-assets');
const {
  REQUIRED_EXE_ICON_SIZES,
  inspectWin7ExecutableResources,
} = require('./after-pack-win7');

const APP_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(APP_ROOT, 'dist');
const UNPACKED_DIR = path.join(DIST_DIR, 'win-unpacked');
const PKG = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));

function runElectronBuilder(args) {
  const cliJs = path.join(APP_ROOT, 'node_modules', 'electron-builder', 'cli.js');
  if (!fs.existsSync(cliJs)) {
    throw new Error(`electron-builder CLI not found at ${cliJs}. Run npm install first.`);
  }

  const env = Object.assign({}, process.env, {
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
  });

  console.log(`[build-win7] Running: node ${cliJs} ${args.join(' ')}`);
  execFileSync(process.execPath, [cliJs, ...args], {
    cwd: APP_ROOT,
    stdio: 'inherit',
    env,
  });
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function inspectPeSubsystem(exePath) {
  const buf = fs.readFileSync(exePath);
  if (buf.readUInt16LE(0) !== 0x5a4d) {
    return { valid: false, reason: 'not_mz' };
  }
  const peOffset = buf.readUInt32LE(0x3c);
  if (buf.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') {
    return { valid: false, reason: 'not_pe' };
  }
  const machine = buf.readUInt16LE(peOffset + 4);
  const optOffset = peOffset + 24;
  const optMagic = buf.readUInt16LE(optOffset);
  const majorOs = buf.readUInt16LE(optOffset + 40);
  const minorOs = buf.readUInt16LE(optOffset + 42);
  const majorSubsys = buf.readUInt16LE(optOffset + 48);
  const minorSubsys = buf.readUInt16LE(optOffset + 50);

  return {
    valid: true,
    machine: machine === 0x8664 ? 'x64 (AMD64)' : `0x${machine.toString(16)}`,
    peType: optMagic === 0x20b ? 'PE32+' : `0x${optMagic.toString(16)}`,
    osVersion: `${majorOs}.${minorOs}`,
    subsystemVersion: `${majorSubsys}.${minorSubsys}`,
    win7Compatible: majorSubsys < 6 || (majorSubsys === 6 && minorSubsys <= 1),
  };
}

function assertWin7BuildArtifacts({ exePath, setupPath, unpackedDir, expectedVersion }) {
  if (!fs.existsSync(exePath)) {
    throw new Error(`[build-win7] Gate failed: main executable not found at ${exePath}`);
  }

  // Gate 1: PE32+ x64 Win7 subsystem compatibility
  const peInfo = inspectPeSubsystem(exePath);
  if (
    !peInfo.valid
    || peInfo.machine !== 'x64 (AMD64)'
    || peInfo.peType !== 'PE32+'
    || peInfo.win7Compatible !== true
  ) {
    throw new Error(
      `[build-win7] Gate failed: invalid Win7 PE subsystem header for ${exePath}: ${JSON.stringify(peInfo)}`,
    );
  }

  // Gate 2: Main executable RT_GROUP_ICON(id=1) + VS_VERSION_INFO
  const exeRes = inspectWin7ExecutableResources(exePath);
  if (!exeRes.mainIconGroup || exeRes.mainIconGroup.id !== 1) {
    throw new Error(
      `[build-win7] Gate failed: RT_GROUP_ICON(id=1) missing from main executable ${exePath}`,
    );
  }

  const exeSizes = new Set(exeRes.mainIconGroup.icons.map((i) => i.size));
  const missingExeSizes = REQUIRED_EXE_ICON_SIZES.filter((s) => !exeSizes.has(s));
  if (missingExeSizes.length > 0) {
    throw new Error(
      `[build-win7] Gate failed: main executable missing required icon sizes [${missingExeSizes.join(', ')}] ` +
        `(found [${exeRes.iconSizes.join(', ')}])`,
    );
  }

  for (const icon of exeRes.mainIconGroup.icons) {
    const expectedFmt = icon.size < 256 ? 'DIB' : 'PNG';
    if (icon.format !== expectedFmt) {
      throw new Error(
        `[build-win7] Gate failed: main executable icon ${icon.size}px format is ${icon.format}, expected ${expectedFmt}`,
      );
    }
  }

  if (exeRes.forbiddenElectronHashesFound.length > 0) {
    throw new Error(
      `[build-win7] Gate failed: default Electron icon hash(es) still present in ${exePath}: ` +
        exeRes.forbiddenElectronHashesFound.join(', '),
    );
  }

  const expectedVersionFields = {
    ProductName: '机载Harness',
    CompanyName: '机载Harness办公助手',
    FileDescription: '机载Harness办公助手',
    InternalName: '机载Harness.exe',
    OriginalFilename: '机载Harness.exe',
    FileVersion: expectedVersion,
    ProductVersion: expectedVersion,
  };
  for (const [key, expectedVal] of Object.entries(expectedVersionFields)) {
    if (exeRes.versionStrings[key] !== expectedVal) {
      throw new Error(
        `[build-win7] Gate failed: VS_VERSION_INFO.${key} expected '${expectedVal}', got '${exeRes.versionStrings[key]}'`,
      );
    }
  }
  if (exeRes.forbiddenVersionStringsFound.length > 0) {
    const leaked = exeRes.forbiddenVersionStringsFound
      .map((item) => `${item.key}=${item.value}`)
      .join('; ');
    throw new Error(
      `[build-win7] Gate failed: forbidden GitHub/Electron version strings found in ${exePath}: ${leaked}`,
    );
  }

  // Gate 3: Runtime window icon extraResource
  const runtimeIconPath = path.join(unpackedDir, 'resources', 'assets', 'icon.ico');
  if (!fs.existsSync(runtimeIconPath) || fs.statSync(runtimeIconPath).size === 0) {
    throw new Error(
      `[build-win7] Gate failed: runtime window icon asset missing or empty at ${runtimeIconPath}`,
    );
  }

  // Gate 4: NSIS setup executable multi-size icon check
  const setupRes = inspectWin7ExecutableResources(setupPath);
  if (!setupRes.primaryIconGroup) {
    throw new Error(
      `[build-win7] Gate failed: NSIS setup executable has no RT_GROUP_ICON resource: ${setupPath}`,
    );
  }
  const setupSizes = new Set(setupRes.primaryIconGroup.icons.map((i) => i.size));
  const missingSetupSizes = REQUIRED_EXE_ICON_SIZES.filter((s) => !setupSizes.has(s));
  if (missingSetupSizes.length > 0) {
    throw new Error(
      `[build-win7] Gate failed: NSIS setup executable missing required icon sizes [${missingSetupSizes.join(', ')}] ` +
        `(found [${setupRes.iconSizes.join(', ')}])`,
    );
  }
  for (const icon of setupRes.primaryIconGroup.icons) {
    const expectedFmt = icon.size < 256 ? 'DIB' : 'PNG';
    if (icon.format !== expectedFmt) {
      throw new Error(
        `[build-win7] Gate failed: NSIS setup icon ${icon.size}px format is ${icon.format}, expected ${expectedFmt}`,
      );
    }
  }

  return {
    peInfo,
    exeRes,
    setupRes,
    runtimeIconPath,
  };
}

function main() {
  console.log(`[build-win7] Preparing assets for v${PKG.version}...`);
  prepareIcons();
  injectEnterpriseConfigAndCa();

  if (fs.existsSync(DIST_DIR)) {
    fs.rmSync(DIST_DIR, { recursive: true, force: true });
  }

  // Step 1: Build NSIS installer + win-unpacked (WITHOUT portable.flag so installer uses %APPDATA%)
  runElectronBuilder([
    '--config',
    'electron-builder.yml',
    '--win',
    'nsis',
    '--x64',
    '--publish',
    'never',
  ]);

  // Step 2: Inject portable.flag into win-unpacked and build portable zip from prepackaged dir
  const portableFlagPath = path.join(UNPACKED_DIR, 'portable.flag');
  fs.writeFileSync(
    portableFlagPath,
    'Presence of this file keeps userData inside ./userData next to the executable.\n',
    'utf8',
  );
  console.log(`[build-win7] Wrote portable marker -> ${portableFlagPath}`);

  runElectronBuilder([
    '--config',
    'electron-builder.yml',
    '--win',
    'zip',
    '--x64',
    '--prepackaged',
    UNPACKED_DIR,
    '--publish',
    'never',
  ]);

  const setupName = `jizai-harness-win7-${PKG.version}-setup-x64.exe`;
  const portableName = `jizai-harness-win7-${PKG.version}-portable-x64.zip`;
  const setupPath = path.join(DIST_DIR, setupName);
  const portablePath = path.join(DIST_DIR, portableName);

  for (const artifactPath of [setupPath, portablePath]) {
    if (!fs.existsSync(artifactPath)) {
      throw new Error(`Expected build artifact not found: ${artifactPath}`);
    }
  }

  const exePath = path.join(UNPACKED_DIR, '机载Harness.exe');
  const versionFilePath = path.join(UNPACKED_DIR, 'version');
  const electronVer = fs.existsSync(versionFilePath)
    ? fs.readFileSync(versionFilePath, 'utf8').trim()
    : 'unknown';

  const gateResult = assertWin7BuildArtifacts({
    exePath,
    setupPath,
    unpackedDir: UNPACKED_DIR,
    expectedVersion: PKG.version,
  });

  const { peInfo, exeRes, setupRes } = gateResult;
  const exeIconsLabel = exeRes.iconFormats.map((f) => `${f.size}px:${f.format}`).join(', ');
  const setupIconsLabel = setupRes.iconFormats.map((f) => `${f.size}px:${f.format}`).join(', ');

  console.log('\n=== Win7 Dual-Artifact Build Summary ===');
  for (const artifactPath of [setupPath, portablePath]) {
    const stat = fs.statSync(artifactPath);
    console.log(`- File: ${artifactPath}`);
    console.log(`  Size: ${stat.size} bytes (${(stat.size / (1024 * 1024)).toFixed(2)} MB)`);
    console.log(`  SHA-256: ${sha256File(artifactPath)}`);
  }
  console.log(`- Electron binary version: ${electronVer}`);
  console.log(
    `- PE Header: ${peInfo.machine} ${peInfo.peType}, OS=${peInfo.osVersion}, Subsystem=${peInfo.subsystemVersion}, Win7Compat=${peInfo.win7Compatible}`,
  );
  console.log(`- Main EXE Icons (id=1): [${exeIconsLabel}]`);
  console.log(
    `- Main EXE VersionInfo: ProductName=${exeRes.versionStrings.ProductName}, CompanyName=${exeRes.versionStrings.CompanyName}, FileVersion=${exeRes.versionStrings.FileVersion} (fixed=${exeRes.fixedVersion})`,
  );
  console.log(`- Setup EXE Icons (id=${setupRes.primaryIconGroup.id}): [${setupIconsLabel}]`);
}

if (require.main === module) {
  main();
}

module.exports = {
  inspectPeSubsystem,
  assertWin7BuildArtifacts,
};
