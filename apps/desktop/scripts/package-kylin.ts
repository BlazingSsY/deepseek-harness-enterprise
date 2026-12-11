/** Build and verify native Linux installers with the complete bundled Desktop runtime. */

import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { pnpmInvocation } from '../../../scripts/pnpm-invocation.ts'
import { verifyDesktopRuntime } from '../src/runtime-tree.ts'
import { desktopElectronExecutable, desktopTargetBuildPaths } from './desktop-build-paths.mjs'

const APP_ROOT = resolve(import.meta.dirname, '..')
const REPOSITORY_ROOT = resolve(APP_ROOT, '..', '..')

/** Native target and explicitly reusable stages of a local Kylin package build. */
export interface KylinPackageInvocation {
  readonly arch: 'x64' | 'arm64'
  readonly skipBuild: boolean
  readonly skipPrepare: boolean
}

/**
 * Parse a native Linux target before creating or changing build outputs.
 * @param argv Command arguments after the script path.
 * @param hostPlatform Operating system that will execute every runtime smoke check.
 * @param hostArch Architecture of the running Node and native toolchain.
 * @returns Validated target and optional stage reuse.
 */
export function parseKylinPackageInvocation(
  argv: readonly string[], hostPlatform: NodeJS.Platform = process.platform, hostArch: string = process.arch,
): KylinPackageInvocation {
  const { values, positionals } = parseArgs({
    args: argv.filter(argument => argument !== '--'),
    allowPositionals: true,
    options: {
      'skip-build': { type: 'boolean', default: false },
      'skip-prepare': { type: 'boolean', default: false },
    },
  })
  if (positionals.length > 1) throw new Error('Kylin package: expected one architecture: x64 or arm64')
  const arch = positionals[0] ?? hostArch
  if (arch !== 'x64' && arch !== 'arm64') throw new Error(`Kylin package: unsupported architecture ${arch}`)
  if (hostPlatform !== 'linux' || hostArch !== arch) {
    throw new Error(`Kylin package: ${arch} requires a Linux ${arch} build host; use a matching Linux VM or container`)
  }
  return { arch, skipBuild: values['skip-build'], skipPrepare: values['skip-prepare'] }
}

/**
 * Require a glibc builder compatible with the Node runtime and Kylin V10 SP1.
 * @param version Running process's glibcVersionRuntime; absent on musl Linux.
 * @returns Nothing for glibc 2.28 through 2.31.
 */
export function assertKylinBuildLibc(version: string | undefined): void {
  const match = version?.match(/^(\d+)\.(\d+)(?:\.\d+)?$/u)
  if (match === undefined || match === null || Number(match[1]) !== 2
    || Number(match[2]) < 28 || Number(match[2]) > 31) {
    throw new Error(`Kylin package: requires a glibc 2.28–2.31 build host, found ${version ?? 'non-glibc runtime'}; use Debian Bullseye or Kylin V10 SP1`)
  }
}

/**
 * Reject filesystems that silently discard the Unix modes required by installed users.
 * The temporary probe is removed after success or failure; existing build files are untouched.
 * @param root Target-owned build directory whose filesystem will carry the packaged payload.
 * @returns Nothing when both directory and file permissions are preserved.
 */
export function assertKylinBuildFilesystem(root: string): void {
  mkdirSync(root, { recursive: true })
  const directory = mkdtempSync(join(root, '.permission-check-'))
  try {
    const file = join(directory, 'file')
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
    chmodSync(directory, 0o755)
    chmodSync(file, 0o644)
    if ((statSync(directory).mode & 0o777) !== 0o755 || (statSync(file).mode & 0o777) !== 0o644) {
      throw new Error('Kylin package: build filesystem does not preserve Unix permissions; copy the checkout to a Linux filesystem or Docker volume before packaging')
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function runPnpm(args: readonly string[], environment: NodeJS.ProcessEnv, cwd = REPOSITORY_ROOT): void {
  const invocation = pnpmInvocation(args, environment)
  const result = spawnSync(invocation.command, invocation.args, { cwd, env: environment, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`Kylin package: pnpm ${args.join(' ')} exited with ${String(result.status ?? result.signal)}`)
}

async function main(): Promise<void> {
  const invocation = parseKylinPackageInvocation(process.argv.slice(2))
  const report = process.report.getReport() as { header: { glibcVersionRuntime?: string } }
  assertKylinBuildLibc(report.header.glibcVersionRuntime)
  const paths = desktopTargetBuildPaths(`linux-${invocation.arch}`)
  assertKylinBuildFilesystem(paths.root)
  await assembleKylinPackage(invocation, paths)
}

/**
 * Prepare and qualify the installers for a validated native Linux target.
 * @param invocation Native target and stages selected by the packaging command.
 * @param paths Build directories owned by that target.
 * @returns Resolves after the installed runtime passes its smoke check.
 */
export async function assembleKylinPackage(
  invocation: KylinPackageInvocation, paths: ReturnType<typeof desktopTargetBuildPaths>,
): Promise<void> {
  const environment: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !/^DSH_ENTERPRISE_(?:AUTH_BASE|GATEWAY_BASE|CLIENT_KEY|MODELS_JSON|MODELS_FILE|CA_CERT|CA_CERT_FILE)$/iu.test(name))),
    DSH_DESKTOP_TARGET_PLATFORM: 'linux',
    DSH_DESKTOP_TARGET_ARCH: invocation.arch,
    DSH_DESKTOP_UNSIGNED: '1',
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
  }
  if (!invocation.skipPrepare) {
    if (!invocation.skipBuild) runPnpm(['run', 'build:official', '--scope', 'artifacts'], environment)
    // release:pack validates the official client artifact record even when compilation is reused.
    runPnpm(['run', 'release:pack', '--family', 'dsh', '--out', paths.packedDsh, '--concurrency', '4'], environment)
    runPnpm(['--dir', 'apps/desktop-host', 'pack', '--pack-destination', paths.packedDsh], environment)
    runPnpm(['run', 'release:pack', '--family', 'vendor', '--out', paths.packedVendor, '--concurrency', '4'], environment)
    runPnpm(['--dir', 'native/system', 'run', 'build:native'], environment)
    runPnpm(['--dir', 'native/system', 'run', 'build:ts'], environment)
    rmSync(paths.packedLandlock, { recursive: true, force: true })
    mkdirSync(paths.packedLandlock, { recursive: true })
    for (const packageName of ['entry', `linux-${invocation.arch}`]) {
      runPnpm(['--dir', `native/system/packages/${packageName}`, 'pack', '--pack-destination', paths.packedLandlock], environment)
    }
    for (const step of ['prepare:runtime', 'prepare:packages']) {
      runPnpm(['run', step], environment, APP_ROOT)
    }
    runPnpm(['run', 'prepare:dsh', '--defer-runtime-smoke'], environment, APP_ROOT)
  }
  const { writeEnterpriseEmbedResources } = await import('./enterprise-embed.mjs')
  await writeEnterpriseEmbedResources(paths.runtime, process.env, join(APP_ROOT, 'enterprise.local.json'))
  const { smokePreparedRuntime } = await import('./smoke-prepared-runtime.ts')
  const { version } = JSON.parse(readFileSync(join(APP_ROOT, 'package.json'), 'utf8')) as { version: string }
  const descriptor = await verifyDesktopRuntime(paths.dsh, version, { platform: 'linux', arch: invocation.arch })
  await smokePreparedRuntime(paths.dsh, desktopElectronExecutable(paths.electron, 'linux'), paths.runtime, descriptor)
  await verifyDesktopRuntime(paths.dsh, version, { platform: 'linux', arch: invocation.arch })
  runPnpm([
    'exec', 'electron-builder', '--config', 'linux-electron-builder.config.mjs',
    '--linux', 'deb', 'AppImage', `--${invocation.arch}`, '--publish', 'never',
  ], environment, APP_ROOT)
  const application = join(paths.artifacts, invocation.arch === 'x64' ? 'linux-unpacked' : 'linux-arm64-unpacked')
  const resources = join(application, 'resources')
  await smokePreparedRuntime(
    join(resources, 'app', 'dsh'), join(application, 'deepseek-harness'), join(resources, 'runtime'), descriptor,
  )
  console.log(`Kylin package: verified ${invocation.arch} DEB and AppImage payload in ${paths.artifacts}`)
}

if (import.meta.main) await main()
