/** Build native Kylin CI artifacts from an immutable source without publishing a release. */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { appendFileSync, createReadStream, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { desktopTargetBuildPaths } from '../apps/desktop/scripts/desktop-build-paths.mjs'
import { resolveKylinDistributionVersion } from './kylin-distribution-version.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const ENTERPRISE_LOCAL_FILENAME = 'enterprise.local.json'
const ENTERPRISE_ENV_KEYS = {
  authBase: 'DSH_ENTERPRISE_AUTH_BASE',
  gatewayBase: 'DSH_ENTERPRISE_GATEWAY_BASE',
  clientKey: 'DSH_ENTERPRISE_CLIENT_KEY',
}
const ENTERPRISE_ENV_NAMES = [
  'DSH_ENTERPRISE_AUTH_BASE',
  'DSH_ENTERPRISE_GATEWAY_BASE',
  'DSH_ENTERPRISE_CLIENT_KEY',
  'DSH_ENTERPRISE_MODELS_FILE',
  'DSH_ENTERPRISE_MODELS_JSON',
  'DSH_ENTERPRISE_CA_CERT',
  'DSH_ENTERPRISE_CA_CERT_FILE',
]
const ENTERPRISE_TOP_FIELDS = ['schema', 'authBase', 'gatewayBase', 'clientKey', 'models']
const ENTERPRISE_MODEL_FIELDS = ['id', 'displayName', 'contextLength', 'maxOutputTokens', 'capabilities']
const ENTERPRISE_CAPABILITY_FIELDS = ['tools', 'image', 'reasoning']

function enterprisePreflightError(field, envName) {
  const detail = envName === undefined ? field : `${field} (${envName})`
  return new Error(`Kylin CI: missing or invalid enterprise configuration (${detail})`)
}

function parseEnterpriseJson(text, field, envName) {
  try {
    return JSON.parse(text)
  } catch {
    throw enterprisePreflightError(`${field} JSON`, envName)
  }
}

function readLocalEnterpriseJson(localPath) {
  let bytes
  try {
    bytes = readFileSync(localPath)
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return undefined
    throw enterprisePreflightError('local JSON')
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw enterprisePreflightError('local JSON')
  }
}

function readEnterpriseModelsFile(path) {
  let bytes
  try {
    bytes = readFileSync(path)
  } catch {
    throw enterprisePreflightError('models file', 'DSH_ENTERPRISE_MODELS_FILE')
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw enterprisePreflightError('models file', 'DSH_ENTERPRISE_MODELS_FILE')
  }
}

function readEnterpriseCaFile(path) {
  let bytes
  try {
    bytes = readFileSync(path)
  } catch {
    throw enterprisePreflightError('caCert file', 'DSH_ENTERPRISE_CA_CERT_FILE')
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw enterprisePreflightError('caCert file', 'DSH_ENTERPRISE_CA_CERT_FILE')
  }
}

function validateEnterpriseCaCert(text, envName) {
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/gu)
  if (!blocks || blocks.length === 0) throw enterprisePreflightError('caCert', envName)
  const remainder = text.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/gu, '').trim()
  if (remainder !== '') throw enterprisePreflightError('caCert', envName)
  for (const block of blocks) {
    try {
      const cert = new X509Certificate(block)
      if (!cert.subject) throw enterprisePreflightError('caCert', envName)
    } catch {
      throw enterprisePreflightError('caCert', envName)
    }
  }
}

function assertEnterpriseRecord(value, field, envName) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw enterprisePreflightError(field, envName)
  }
  return value
}

function assertEnterpriseFields(value, allowed, parent, keys, envName) {
  const row = assertEnterpriseRecord(value, parent, envName)
  for (const name of Object.keys(row)) {
    if (allowed.includes(name)) continue
    const printable = /^[\p{L}_][\p{L}\p{N}_.-]*$/u.test(name)
      && !keys.some(key => typeof key === 'string' && key.length > 0 && (key.includes(name) || name.includes(key)))
    throw enterprisePreflightError(printable ? `${parent}.${name}` : parent, envName)
  }
  return row
}

function validateEnterpriseHttpsUrl(value, field, envName) {
  if (typeof value !== 'string' || !/^https:\/\/[^/@?#\\\s]+(?:\/[^?#\\\s]*)?$/iu.test(value) || !URL.canParse(value)) {
    throw enterprisePreflightError(field, envName)
  }
  return value
}

function validateEnterpriseNonblank(value, field, envName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw enterprisePreflightError(field, envName)
  }
  return value
}

function validateEnterpriseCount(value, field, envName) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw enterprisePreflightError(field, envName)
  }
  return value
}

function validateEnterpriseModel(value, index, keys, envName) {
  const path = `models[${index}]`
  const row = assertEnterpriseFields(value, ENTERPRISE_MODEL_FIELDS, path, keys, envName)
  const caps = assertEnterpriseFields(row.capabilities, ENTERPRISE_CAPABILITY_FIELDS, `${path}.capabilities`, keys, envName)
  const capabilities = {}
  for (const name of ENTERPRISE_CAPABILITY_FIELDS) {
    if (typeof caps[name] !== 'boolean') throw enterprisePreflightError(`${path}.capabilities.${name}`, envName)
    capabilities[name] = caps[name]
  }
  return {
    id: validateEnterpriseNonblank(row.id, `${path}.id`, envName),
    ...(row.displayName === undefined ? {} : { displayName: validateEnterpriseNonblank(row.displayName, `${path}.displayName`, envName) }),
    contextLength: validateEnterpriseCount(row.contextLength, `${path}.contextLength`, envName),
    ...(row.maxOutputTokens === undefined ? {} : { maxOutputTokens: validateEnterpriseCount(row.maxOutputTokens, `${path}.maxOutputTokens`, envName) }),
    capabilities,
  }
}

/**
 * Validate and resolve enterprise client installation settings before starting a Kylin CI build.
 * @param {NodeJS.ProcessEnv} [env] Environment variables supplied to the build invocation.
 * @param {string} [localPath] Optional local enterprise configuration JSON path.
 * @returns {{ schema: 1, authBase: string, gatewayBase: string, clientKey: string, models?: unknown[] }} Validated embed settings.
 */
export function preflightKylinEnterpriseEmbed(
  env = process.env,
  localPath = join(ROOT, 'apps', 'desktop', ENTERPRISE_LOCAL_FILENAME),
) {
  const localText = readLocalEnterpriseJson(localPath)
  const local = localText === undefined
    ? { schema: 1 }
    : assertEnterpriseRecord(parseEnterpriseJson(localText, 'local'), 'local JSON')
  const merged = { ...local }
  for (const [field, envName] of Object.entries(ENTERPRISE_ENV_KEYS)) {
    const candidate = env[envName]
    if (typeof candidate === 'string' && candidate.trim() !== '') merged[field] = candidate
  }
  let modelsEnvName
  if (typeof env.DSH_ENTERPRISE_MODELS_JSON === 'string' && env.DSH_ENTERPRISE_MODELS_JSON.trim() !== '') {
    modelsEnvName = 'DSH_ENTERPRISE_MODELS_JSON'
    merged.models = parseEnterpriseJson(env.DSH_ENTERPRISE_MODELS_JSON, 'models', modelsEnvName)
  } else if (typeof env.DSH_ENTERPRISE_MODELS_FILE === 'string' && env.DSH_ENTERPRISE_MODELS_FILE.trim() !== '') {
    modelsEnvName = 'DSH_ENTERPRISE_MODELS_FILE'
    merged.models = parseEnterpriseJson(readEnterpriseModelsFile(env.DSH_ENTERPRISE_MODELS_FILE), 'models', modelsEnvName)
  }
  if (typeof env.DSH_ENTERPRISE_CA_CERT === 'string' && env.DSH_ENTERPRISE_CA_CERT.trim() !== '') {
    validateEnterpriseCaCert(env.DSH_ENTERPRISE_CA_CERT, 'DSH_ENTERPRISE_CA_CERT')
  } else if (typeof env.DSH_ENTERPRISE_CA_CERT_FILE === 'string' && env.DSH_ENTERPRISE_CA_CERT_FILE.trim() !== '') {
    validateEnterpriseCaCert(readEnterpriseCaFile(env.DSH_ENTERPRISE_CA_CERT_FILE), 'DSH_ENTERPRISE_CA_CERT_FILE')
  }
  const keys = [merged.clientKey, local.clientKey]
  const row = assertEnterpriseFields(merged, ENTERPRISE_TOP_FIELDS, 'enterprise.json', keys)
  if (row.schema !== 1) throw enterprisePreflightError('schema')
  if (row.models !== undefined && !Array.isArray(row.models)) throw enterprisePreflightError('models', modelsEnvName)
  const validatedClientKey = validateEnterpriseNonblank(row.clientKey, 'clientKey', 'DSH_ENTERPRISE_CLIENT_KEY')
  if (/[\r\n\0]/u.test(validatedClientKey)) throw enterprisePreflightError('clientKey', 'DSH_ENTERPRISE_CLIENT_KEY')
  return {
    schema: 1,
    authBase: validateEnterpriseHttpsUrl(row.authBase, 'authBase', 'DSH_ENTERPRISE_AUTH_BASE'),
    gatewayBase: validateEnterpriseHttpsUrl(row.gatewayBase, 'gatewayBase', 'DSH_ENTERPRISE_GATEWAY_BASE'),
    clientKey: validatedClientKey,
    ...(row.models === undefined ? {} : {
      models: row.models.map((item, index) => validateEnterpriseModel(item, index, keys, modelsEnvName)),
    }),
  }
}

function resolveExpectedDistributionRevision(revision) {
  const normalized = revision === undefined ? '' : revision
  const { revision: parsed } = resolveKylinDistributionVersion('0.0.0', { DSH_KYLIN_REVISION: normalized })
  return parsed ?? null
}

/**
 * Validate dispatch text before using it as a Git revision or distribution filename.
 * @param {string | undefined} sourceCommit Complete lowercase Git commit id.
 * @param {string | undefined} [revision] Optional positive decimal distribution revision; empty uses fixed `-kylin`.
 * @returns {{ sourceCommit: string, revision: string }} Validated immutable build inputs.
 */
export function parseKylinCiInputs(sourceCommit, revision) {
  if (typeof sourceCommit !== 'string' || !/^[0-9a-f]{40}$/u.test(sourceCommit)) {
    throw new Error('Kylin CI: source_commit must be a complete lowercase 40-character commit SHA')
  }
  if (revision !== undefined && typeof revision !== 'string') {
    throw new Error('Kylin CI: DSH_KYLIN_REVISION must be empty or a positive safe integer')
  }
  const normalizedRevision = revision ?? ''
  resolveKylinDistributionVersion('0.0.0', { DSH_KYLIN_REVISION: normalizedRevision })
  return { sourceCommit, revision: normalizedRevision }
}

/**
 * Resolve the three files required from one native desktop build.
 * @param {string} version Application manifest version.
 * @param {string} arch Native Linux architecture.
 * @param {string} [revision] Optional validated distribution revision; empty uses fixed `-kylin`.
 * @returns {string[]} AppImage, DEB, and portable AppImage archive filenames; unsupported architectures and unsafe versions fail.
 */
export function kylinCiArtifactNames(version, arch, revision = '') {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) throw new Error('Kylin CI: invalid application version')
  if (arch !== 'x64' && arch !== 'arm64') throw new Error('Kylin CI: architecture must be x64 or arm64')
  const { artifactVersion } = resolveKylinDistributionVersion(version, { DSH_KYLIN_REVISION: revision })
  const appImage = `jz-harness-${artifactVersion}-${arch === 'x64' ? 'x86_64' : arch}.AppImage`
  return [appImage, `jz-harness_${artifactVersion}_${arch === 'x64' ? 'amd64' : arch}.deb`, `${appImage}.tar.gz`]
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
 * @param {{ sourceCommit: string, revision?: string, arch: string, version: string, lockfileSha256: string }} expected Current source and target.
 * @param {Array<{ name: string, bytes: number, sha256: string }>} assets Checksums read from the final files.
 * @param {boolean} appImageQualified Whether the prior AppImage GUI stage must already have passed.
 * @returns {void} Mismatched, incomplete or already qualified records throw.
 */
export function verifyKylinGuiInputs(record, expected, assets, appImageQualified = false) {
  const expectedRevision = resolveExpectedDistributionRevision(expected.revision)
  if (record === null || typeof record !== 'object' || Array.isArray(record)
    || record.schemaVersion !== 1 || record.sourceCommit !== expected.sourceCommit || record.sourceDirty !== false
    || record.distributionRevision !== expectedRevision || record.architecture !== expected.arch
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
  const dirty = git(['status', '--porcelain', '--untracked-files=normal'])
  if (dirty !== '') {
    const preview = dirty.split(/\r?\n/u).slice(0, 20).join('\n')
    throw new Error(`Kylin CI: source checkout must be clean:\n${preview}`)
  }
}

function run(args, env) {
  const result = spawnSync('pnpm', args, { cwd: ROOT, env, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0 || result.signal !== null) throw new Error(`Kylin CI: pnpm ${args.join(' ')} failed (${String(result.status ?? result.signal)})`)
}

function lockfileDigest() {
  return createHash('sha256').update(readFileSync(join(ROOT, 'pnpm-lock.yaml'))).digest('hex')
}

function resolveTarget(inputs, sourceEnv = process.env) {
  const arch = sourceEnv.KYLIN_BUILD_ARCH
  if (process.platform !== 'linux' || arch !== process.arch) throw new Error('Kylin CI: use a matching native Linux runner')
  verifySource(inputs.sourceCommit)
  const { version } = JSON.parse(readFileSync(join(ROOT, 'apps/desktop/package.json'), 'utf8'))
  return { arch, version, names: kylinCiArtifactNames(version, arch, inputs.revision),
    directory: desktopTargetBuildPaths(`linux-${arch}`).artifacts }
}

async function finalizeKylinBuild(inputs, { arch, version, names, directory, lockfileSha256 }) {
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
    applicationVersion: version, distributionRevision: resolveExpectedDistributionRevision(inputs.revision), architecture: arch,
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

/**
 * Validate enterprise packaging inputs, mask credentials in CI logs, test, build, and archive native packages.
 * @param {{ sourceCommit: string, revision: string }} inputs Validated commit and distribution revision.
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   localEnterprisePath?: string,
 *   runCommand?: (args: string[], env: NodeJS.ProcessEnv) => void,
 *   resolveBuildTarget?: (inputs: { sourceCommit: string, revision: string }, env: NodeJS.ProcessEnv) => { arch: string, version: string, names: string[], directory: string },
 *   verifyBuildSource?: (sourceCommit: string) => void,
 *   readLockfileDigest?: () => string,
 *   finalizeBuild?: (inputs: { sourceCommit: string, revision: string }, context: { arch: string, version: string, names: string[], directory: string, lockfileSha256: string, env: NodeJS.ProcessEnv }) => Promise<void>,
 *   writeLog?: (text: string) => void,
 * }} [options] Optional collaborators for isolated testing of preflight, logging, and command dispatch.
 * @returns {Promise<{ env: NodeJS.ProcessEnv }>} Resolves with the sanitized build environment after packaging and verification complete.
 */
export async function build(inputs, options = {}) {
  const sourceEnv = options.env ?? process.env
  const localEnterprisePath = options.localEnterprisePath ?? join(ROOT, 'apps', 'desktop', ENTERPRISE_LOCAL_FILENAME)
  const writeLog = options.writeLog ?? (text => process.stdout.write(text))
  const runCommand = options.runCommand ?? run
  const resolveBuildTarget = options.resolveBuildTarget ?? resolveTarget
  const verifyBuildSource = options.verifyBuildSource ?? verifySource
  const readLockfileDigest = options.readLockfileDigest ?? lockfileDigest
  const finalizeBuild = options.finalizeBuild ?? finalizeKylinBuild

  const enterprise = preflightKylinEnterpriseEmbed(sourceEnv, localEnterprisePath)
  if (sourceEnv.CI === 'true' || sourceEnv.GITHUB_ACTIONS === 'true') {
    writeLog(`::add-mask::${enterprise.clientKey}\n`)
  }
  writeLog('Kylin CI: preflight verified enterprise configuration (authBase, gatewayBase, clientKey: <REDACTED>)\n')

  const { arch, version, names, directory } = resolveBuildTarget(inputs, sourceEnv)
  const lockfileSha256 = readLockfileDigest()
  // Enterprise embed secrets (clientKey, models) reach only the packaging step that
  // embeds them; install, build, tests, checks, and doc-sync never see them.
  const env = {
    ...Object.fromEntries(Object.entries(sourceEnv).filter(([key]) => !ENTERPRISE_ENV_NAMES.includes(key))),
    DSH_DESKTOP_BUILD_COMMIT: inputs.sourceCommit,
    DSH_DESKTOP_BUILD_DIRTY: '0',
    DSH_TELEMETRY_DISABLED: '1',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: ROOT,
  }
  const packageEnv = {
    ...env,
    ...Object.fromEntries(ENTERPRISE_ENV_NAMES.flatMap(name =>
      sourceEnv[name] === undefined ? [] : [[name, sourceEnv[name]]])),
  }
  runCommand(['install', '--frozen-lockfile'], env)
  runCommand(['run', 'build:official', '--scope', 'artifacts'], env)
  runCommand(['exec', 'vitest', 'run',
    'scripts/kylin-ci.spec.ts',
    'scripts/kylin-package-workflow.spec.ts',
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
  runCommand(['run', 'test:expected', 'apps/cli/tests/profiles/acp/tests/stdout.expected.e2e.ts'], env)
  verifyBuildSource(inputs.sourceCommit)
  runCommand(['run', `package:kylin:${arch}`, '--', '--skip-build'], packageEnv)
  runCommand(['run', 'build:check'], env)
  if (arch === 'x64') runCommand(['run', 'doc-sync'], env)
  verifyBuildSource(inputs.sourceCommit)
  if (lockfileSha256 !== readLockfileDigest()) throw new Error('Kylin CI: dependency lock changed during the build')
  await finalizeBuild(inputs, { arch, version, names, directory, lockfileSha256, env })
  return { env }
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
      const difference = execFileSync('dpkg', ['--verify', 'jz-harness'], { encoding: 'utf8' })
      if (difference.trim() !== '') throw new Error('Kylin CI: installed DEB contents differ from its package checksums')
    } else {
      execFileSync(join(directory, names[0]), ['--appimage-extract'], {
        cwd: temporary, stdio: ['ignore', 'ignore', 'inherit'],
      })
    }
    const env = { ...process.env,
      DSH_WEB_TEST_APPIMAGE_ROOT: installed ? '/opt/jz-harness' : join(temporary, 'squashfs-root'), DSH_TELEMETRY_DISABLED: '1' }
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
