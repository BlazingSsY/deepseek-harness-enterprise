/** Build native Kylin CI artifacts from an immutable source without publishing a release. */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, createReadStream, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { desktopTargetBuildPaths } from '../apps/desktop/scripts/desktop-build-paths.mjs'
import { resolveKylinDistributionVersion } from './kylin-distribution-version.mjs'

const ROOT = resolve(import.meta.dirname, '..')

/**
 * Validate dispatch text before using it as a Git revision or distribution filename.
 * @param {string | undefined} sourceCommit Complete lowercase Git commit id.
 * @param {string | undefined} revision Positive decimal distribution revision.
 * @returns {{ sourceCommit: string, revision: string }} Validated immutable build inputs.
 */
export function parseKylinCiInputs(sourceCommit, revision) {
  if (typeof sourceCommit !== 'string' || !/^[0-9a-f]{40}$/u.test(sourceCommit)) {
    throw new Error('Kylin CI: source_commit must be a complete lowercase 40-character commit SHA')
  }
  if (revision === undefined) throw new Error('Kylin CI: revision is required')
  resolveKylinDistributionVersion('0.0.0', { DSH_KYLIN_REVISION: revision })
  return { sourceCommit, revision }
}

/**
 * Resolve the three files required from one native desktop build.
 * @param {string} version Application manifest version.
 * @param {string} arch Native Linux architecture.
 * @param {string} revision Validated distribution revision.
 * @returns {string[]} AppImage, DEB, and portable AppImage archive filenames; unsupported architectures and unsafe versions fail.
 */
export function kylinCiArtifactNames(version, arch, revision) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) throw new Error('Kylin CI: invalid application version')
  if (arch !== 'x64' && arch !== 'arm64') throw new Error('Kylin CI: architecture must be x64 or arm64')
  const { artifactVersion } = resolveKylinDistributionVersion(version, { DSH_KYLIN_REVISION: revision })
  const appImage = `deepseek-harness-${artifactVersion}-${arch === 'x64' ? 'x86_64' : arch}.AppImage`
  return [appImage, `deepseek-harness_${artifactVersion}_${arch === 'x64' ? 'amd64' : arch}.deb`, `${appImage}.tar.gz`]
}

/**
 * Read exact output bytes after all build checks complete; missing or linked files fail.
 * @param {string} directory Target-owned artifact directory.
 * @param {readonly string[]} names Expected basenames from kylinCiArtifactNames.
 * @returns {Promise<Array<{ name: string, bytes: number, sha256: string }>>} SHA-256 and size for each required file.
 */
export async function inspectKylinCiArtifacts(directory, names) {
  const assets = []
  for (const name of names) {
    if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') throw new Error('Kylin CI: artifact name must be a basename')
    const path = join(directory, name)
    const before = lstatSync(path)
    if (!before.isFile() || before.size === 0) throw new Error(`Kylin CI: artifact must be a nonempty regular file: ${name}`)
    const hash = createHash('sha256')
    for await (const bytes of createReadStream(path)) hash.update(bytes)
    const after = lstatSync(path)
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) {
      throw new Error(`Kylin CI: artifact changed while hashing: ${name}`)
    }
    assets.push({ name, bytes: before.size, sha256: hash.digest('hex') })
  }
  return assets
}

/**
 * Require the retained build record to identify the source and exact files being tested.
 * @param {unknown} record Parsed build record.
 * @param {{ sourceCommit: string, revision: string, arch: string, version: string, lockfileSha256: string }} expected Current source and target.
 * @param {Array<{ name: string, bytes: number, sha256: string }>} assets Checksums read from the final files.
 * @param {boolean} appImageQualified Whether the prior AppImage GUI stage must already have passed.
 * @returns {void} Mismatched, incomplete or already qualified records throw.
 */
export function verifyKylinGuiInputs(record, expected, assets, appImageQualified = false) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)
    || record.schemaVersion !== 1 || record.sourceCommit !== expected.sourceCommit || record.sourceDirty !== false
    || record.distributionRevision !== Number(expected.revision) || record.architecture !== expected.arch
    || record.applicationVersion !== expected.version || record.lockfileSha256 !== expected.lockfileSha256
    || !Array.isArray(record.checks) || !record.checks.every(check => typeof check === 'string')
    || !['official-artifacts-build', 'packaged-runtime-smoke', 'build:check'].every(check => record.checks.includes(check))
    || record.checks.includes('appimage-diagnostics-and-local-plugin-gui') !== appImageQualified
    || record.checks.includes('deb-diagnostics-and-local-plugin-gui')
    || JSON.stringify(record.assets) !== JSON.stringify(assets)) {
    throw new Error('Kylin CI: build record does not match the unqualified source and final application files')
  }
}

function git(args) {
  return execFileSync('git', ['-c', `safe.directory=${ROOT}`, ...args], { cwd: ROOT, encoding: 'utf8' }).trim()
}

function verifySource(sourceCommit) {
  if (git(['rev-parse', 'HEAD']) !== sourceCommit) throw new Error('Kylin CI: checkout does not match source_commit')
  if (git(['status', '--porcelain', '--untracked-files=normal']) !== '') throw new Error('Kylin CI: source checkout must be clean')
}

function run(args, env) {
  const result = spawnSync('pnpm', args, { cwd: ROOT, env, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0 || result.signal !== null) throw new Error(`Kylin CI: pnpm ${args.join(' ')} failed (${String(result.status ?? result.signal)})`)
}

function lockfileDigest() {
  return createHash('sha256').update(readFileSync(join(ROOT, 'pnpm-lock.yaml'))).digest('hex')
}

function resolveTarget(inputs) {
  const arch = process.env.KYLIN_BUILD_ARCH
  if (process.platform !== 'linux' || arch !== process.arch) throw new Error('Kylin CI: use a matching native Linux runner')
  verifySource(inputs.sourceCommit)
  const { version } = JSON.parse(readFileSync(join(ROOT, 'apps/desktop/package.json'), 'utf8'))
  return { arch, version, names: kylinCiArtifactNames(version, arch, inputs.revision),
    directory: desktopTargetBuildPaths(`linux-${arch}`).artifacts }
}

async function build(inputs) {
  const { arch, version, names, directory } = resolveTarget(inputs)
  const lockfileSha256 = lockfileDigest()
  const env = {
    ...process.env,
    DSH_DESKTOP_BUILD_COMMIT: inputs.sourceCommit,
    DSH_DESKTOP_BUILD_DIRTY: '0',
    DSH_TELEMETRY_DISABLED: '1',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: ROOT,
  }
  run(['install', '--frozen-lockfile'], env)
  run(['run', 'build:official', '--scope', 'artifacts'], env)
  run(['exec', 'vitest', 'run',
    'scripts/kylin-ci.spec.ts',
    'scripts/kylin-portable.spec.ts',
    'scripts/kylin-distribution-version.spec.ts',
    'apps/desktop/tests/package-kylin.spec.ts',
    'apps/desktop/tests/linux-electron-builder.spec.ts',
    'apps/desktop/tests/linux-package-permissions.spec.ts',
    'apps/desktop/tests/linux-package-icons.spec.ts',
    'apps/desktop/tests/prepared-runtime-smoke.spec.ts',
    'apps/desktop/tests/main-startup.spec.ts',
    'apps/desktop/tests/fatal-recovery.spec.ts',
    'apps/desktop/tests/linux-compatibility.spec.ts',
    'apps/desktop/tests/linux-launcher.spec.ts',
    'apps/desktop/tests/linux-distribution.spec.ts',
    'apps/desktop/tests/linux-portable-storage.spec.ts',
    'apps/desktop/tests/linux-portable-storage-concurrency.spec.ts',
    'apps/desktop/tests/portable-storage-notice.spec.ts',
    'apps/desktop/tests/voice-model-storage.spec.ts',
    'apps/desktop/tests/voice-model-storage-readonly.spec.ts',
    'apps/desktop-host/tests/voice-model-storage.spec.ts',
    'packages/llm/dsh-llm-intranet-sync/tests/intranet-sync.spec.ts',
    'packages/llm/dsh-llm-intranet-sync/tests/loader-composition.spec.ts',
    'packages/client/ui-settings-intranet/tests/diagnostics.host.spec.ts',
    'packages/boot/plugin-manager/tests/manager.spec.ts',
    'packages/boot/plugin-manager/tests/install-spec.spec.ts',
    'packages/web/web-fetch-http/tests/intranet.spec.ts',
    'packages/api/gateway/tests/stream-server.host.spec.ts',
    'packages/api/gateway/tests/gateway-stream.host.spec.ts',
    'packages/client/ui-chat/tests/reasoning-content.client.spec.tsx',
    'packages/client/ui-chat/tests/reasoning-row.client.spec.tsx',
    'packages/client/ui-chat/tests/reasoning-text.client.spec.ts',
    'packages/client/ui-conversation/tests/skeleton.client.spec.tsx',
    'packages/experimental/client-ui-cot-translation/tests/translation-body.client.spec.tsx',
    'packages/llm/llm-deepseek-account/tests/provider.spec.ts',
    'packages/mcp/mcp-client/tests/protocol.spec.ts',
  ], env)
  run(['run', 'test:expected', 'apps/cli/tests/profiles/acp/tests/stdout.expected.e2e.ts'], env)
  verifySource(inputs.sourceCommit)
  run(['run', `package:kylin:${arch}`, '--', '--skip-build'], env)
  run(['run', 'build:check'], env)
  if (arch === 'x64') run(['run', 'doc-sync'], env)
  verifySource(inputs.sourceCommit)
  if (lockfileSha256 !== lockfileDigest()) throw new Error('Kylin CI: dependency lock changed during the build')
  // Loaded here because validate and verify-source run before dependencies are installed.
  const portable = await import('./kylin-portable.mjs')
  const sourceTime = new Date(git(['show', '-s', '--format=%cI', inputs.sourceCommit]))
  await portable.createKylinPortableArchive(directory, names[0], sourceTime)
  await portable.verifyKylinPortableArchive(directory, names[0])
  // The FUSE-less builder makes the launcher set APPIMAGE_EXTRACT_AND_RUN, and the runtime answers only
  // --appimage-offset before extracting; other runtime options extract and start the application.
  const offset = await portable.smokeKylinPortableArchive(directory, names[0], ['--appimage-offset'])
  if (!/^[1-9]\d*\n$/u.test(offset)) throw new Error(`Kylin CI: portable launcher returned no AppImage offset: ${JSON.stringify(offset)}`)
  const assets = await inspectKylinCiArtifacts(directory, names)
  const report = {
    schemaVersion: 1, sourceCommit: inputs.sourceCommit, sourceDirty: false,
    applicationVersion: version, distributionRevision: Number(inputs.revision), architecture: arch,
    lockfileSha256, builderNode: process.versions.node,
    builderGlibc: process.report.getReport().header.glibcVersionRuntime,
    checks: ['focused-tests', 'acp-stdout-expected', 'official-artifacts-build', 'packaged-runtime-smoke', 'build:check',
      'portable-archive-launcher', ...arch === 'x64' ? ['doc-sync'] : []],
    limitations: ['Final AppImage GUI acceptance is pending.', 'No physical Kylin, native desktop shell, or FUSE launch is tested.'],
    assets,
  }
  writeFileSync(join(directory, 'kylin-build.json'), `${JSON.stringify(report, null, 2)}\n`)
  writeFileSync(join(directory, 'SHA256SUMS'), assets.map(asset => `${asset.sha256}  ${asset.name}\n`).join(''))
}

async function gui(inputs, installed = false) {
  const { arch, version, names, directory } = resolveTarget(inputs)
  const recordPath = join(directory, 'kylin-build.json')
  const record = JSON.parse(readFileSync(recordPath, 'utf8'))
  const expected = { ...inputs, arch, version, lockfileSha256: lockfileDigest() }
  verifyKylinGuiInputs(record, expected, await inspectKylinCiArtifacts(directory, names), installed)
  const temporary = mkdtempSync(join(tmpdir(), 'dsh-kylin-appimage-'))
  try {
    if (installed) {
      const difference = execFileSync('dpkg', ['--verify', 'deepseek-harness'], { encoding: 'utf8' })
      if (difference.trim() !== '') throw new Error('Kylin CI: installed DEB contents differ from its package checksums')
    } else {
      execFileSync(join(directory, names[0]), ['--appimage-extract'], {
        cwd: temporary, stdio: ['ignore', 'ignore', 'inherit'],
      })
    }
    const env = { ...process.env,
      DSH_WEB_TEST_APPIMAGE_ROOT: installed ? '/opt/DeepSeek Harness' : join(temporary, 'squashfs-root'), DSH_TELEMETRY_DISABLED: '1' }
    const result = spawnSync(process.execPath, [
      join(ROOT, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'vitest.web.config.ts',
      'apps/web/tests/local-plugin-install.e2e.ts',
      ...installed ? [] : [
        'apps/web/tests/connection-heartbeat.e2e.ts',
        'apps/web/tests/connection-recovery.e2e.ts',
        'apps/web/tests/reasoning-preview.e2e.ts',
        'apps/web/tests/bundled-image-plugin.e2e.ts',
      ],
    ], { cwd: ROOT, env, stdio: 'inherit' })
    if (result.error !== undefined) throw result.error
    if (result.status !== 0 || result.signal !== null) throw new Error(`Kylin CI: final package GUI verification failed (${String(result.status ?? result.signal)})`)
    verifySource(inputs.sourceCommit)
    verifyKylinGuiInputs(record, expected, await inspectKylinCiArtifacts(directory, names), installed)
    writeFileSync(recordPath, `${JSON.stringify({ ...record,
      checks: [...record.checks, ...installed ? ['deb-diagnostics-and-local-plugin-gui']
        : ['appimage-diagnostics-and-local-plugin-gui', 'built-source-connection-heartbeat-and-recovery-gui',
          'built-source-reasoning-preview-gui', 'built-source-bundled-image-plugin-gui']],
      [installed ? 'debGui' : 'gui']: { product: names[installed ? 1 : 0], hostPlatform: process.platform, hostArchitecture: process.arch,
        mode: installed ? 'installed-deb-host-and-frontend' : 'extracted-appimage-host-and-frontend', browser: 'playwright-chromium' },
      limitations: ['No physical Kylin, native desktop shell, or FUSE launch is tested.'],
    }, null, 2)}\n`)
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

async function main() {
  const inputs = parseKylinCiInputs(process.env.KYLIN_SOURCE_COMMIT, process.env.DSH_KYLIN_REVISION)
  const command = process.argv[2]
  if (command === 'validate') {
    if (git(['cat-file', '-t', inputs.sourceCommit]) !== 'commit') throw new Error('Kylin CI: source_commit must identify a fetched commit')
    if (!process.env.GITHUB_OUTPUT) throw new Error('Kylin CI: GITHUB_OUTPUT is required for dispatch validation')
    appendFileSync(process.env.GITHUB_OUTPUT, `source_commit=${inputs.sourceCommit}\nrevision=${inputs.revision}\n`)
  } else if (command === 'verify-source') verifySource(inputs.sourceCommit)
  else if (command === 'build') await build(inputs)
  else if (command === 'gui') await gui(inputs)
  else if (command === 'deb-gui') await gui(inputs, true)
  else throw new Error('Kylin CI: expected validate, verify-source, build, gui, or deb-gui')
}

if (import.meta.main) await main()
