/** Two-stage manual installation for Linux enterprise clients: DEB authorization first, AppImage same-name replacement. */

import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, accessSync, lstatSync, statSync } from 'node:fs'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, lstat, open, rename, rm } from 'node:fs/promises'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'

/** Outcome reported to the shell after an explicit install action. */
export type LinuxEnterpriseInstallResult =
  | { readonly status: 'installed' }
  | { readonly status: 'cancelled'; readonly message: string; readonly cachedPath: string }
  | { readonly status: 'manual'; readonly message: string; readonly cachedPath: string; readonly reason: string }
  | { readonly status: 'failed'; readonly message: string; readonly cachedPath: string; readonly reason: string }

/** Parameters shared by both Linux package adapters. */
export interface LinuxInstallBaseInput {
  readonly cachedPath: string
  readonly expectedSha256: string
  readonly beforeRestart: () => Promise<boolean>
}

/** Input for the DEB package adapter. */
export interface LinuxDebInstallInput extends LinuxInstallBaseInput {}

/** Input for the AppImage package adapter. */
export interface LinuxAppImageInstallInput extends LinuxInstallBaseInput {
  readonly edition: 'deb' | 'appimage'
  readonly appImagePath: string | undefined
  readonly environment: NodeJS.ProcessEnv
}

/** Minimal spawned-process surface needed for authorization waits and detached launches. */
export type LinuxSpawnedProcess = Pick<ChildProcess, 'once' | 'unref'>

/** Spawn function accepted by the Linux installer. */
export type LinuxSpawnProcess = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => LinuxSpawnedProcess

/** Injection points for deterministic process and filesystem unit tests. */
export interface LinuxEnterpriseInstallerOptions {
  readonly platform?: NodeJS.Platform
  readonly pid?: number
  readonly environment?: NodeJS.ProcessEnv
  readonly spawnProcess?: LinuxSpawnProcess
  readonly exitProcess?: (code: number) => void
  readonly renameFile?: (from: string, to: string) => Promise<void>
  readonly isDirectoryWritable?: (directory: string) => boolean
}

/** Strict lowercase 64-hex SHA-256 digest accepted for DEB package verification. */
const EXPECTED_SHA256_PATTERN = /^[0-9a-f]{64}$/u

/**
 * Root-side install script executed through a single pkexec invocation.
 * Copies the user-owned package into a root-private 0700 directory, verifies the
 * staged copy's SHA-256 again, and only then hands the private copy to dpkg.
 * Positional parameters `$1` (source path) and `$2` (expected digest) are passed
 * as argv entries by pkexec, never interpolated into the shell source.
 * Exit codes are pure POSIX `/bin/sh` and never rely on shell `127` fallthrough:
 * 64 = staging failed, 65 = staged SHA-256 mismatch, 66 = missing base tools,
 * 67 = dpkg exited 126/127 (kept distinct from pkexec cancellation codes).
 */
export const ROOT_DEB_INSTALL_SCRIPT = [
  'set -eu',
  'src="$1"',
  'expected="$2"',
  'stage=""',
  'cleanup() { if [ -n "$stage" ]; then rm -rf -- "$stage"; fi; }',
  'trap cleanup EXIT',
  "trap 'exit 129' HUP",
  "trap 'exit 130' INT",
  "trap 'exit 143' TERM",
  'for tool in mktemp cp chmod sha256sum awk dpkg; do',
  '  if ! command -v "$tool" >/dev/null 2>&1; then exit 66; fi',
  'done',
  'if ! stage="$(mktemp -d /tmp/dsh-deb-install.XXXXXXXXXX)"; then stage=""; exit 64; fi',
  'if ! chmod 700 -- "$stage"; then exit 64; fi',
  'pkg="$stage/package.deb"',
  'if ! cp -f -- "$src" "$pkg"; then exit 64; fi',
  'if ! chmod 600 -- "$pkg"; then exit 64; fi',
  'if ! digest="$(sha256sum -- "$pkg")"; then exit 65; fi',
  'if ! actual="$(printf \'%s\\n\' "$digest" | awk \'{print $1}\')"; then exit 65; fi',
  'if [ -z "$actual" ] || [ "$actual" != "$expected" ]; then exit 65; fi',
  'set +e',
  'dpkg -i -- "$pkg"',
  'status=$?',
  'set -e',
  'if [ "$status" -ne 0 ]; then',
  '  if [ "$status" -eq 126 ] || [ "$status" -eq 127 ]; then exit 67; fi',
  '  exit "$status"',
  'fi',
].join('\n')

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined
}

/** SHA-256 of one file without loading the package into memory. */
export async function computeFileSha256(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

async function verifyFile(path: string, expectedSha256: string): Promise<string | undefined> {
  try {
    const info = await lstat(path)
    if (!info.isFile()) return '更新安装包缓存不是普通文件'
    const digest = await computeFileSha256(path)
    if (digest !== expectedSha256.toLowerCase()) return '更新安装包完整性校验失败（SHA-256 不匹配）'
    return undefined
  } catch (error) {
    return `无法读取更新安装包：${errorMessage(error)}`
  }
}

function defaultDirectoryWritable(directory: string): boolean {
  try {
    const info = statSync(directory)
    if (!info.isDirectory()) return false
    if ((info.mode & 0o222) === 0) return false
    accessSync(directory, constants.W_OK)
    return true
  } catch { return false }
}

/** Remove only the FUSE mount variables inherited from the replaced AppImage. */
export function stripAppImageEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined || ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD'].includes(key)) continue
    clean[key] = value
  }
  return clean
}

/** Hidden temporary file beside the AppImage; deliberately never ends in `.AppImage`. */
export function appImageUpdateTempPath(appImagePath: string, pid: number): string {
  return join(dirname(appImagePath), `.${basename(appImagePath)}.update-${String(pid)}.tmp`)
}

async function copyVerifiedAppImage(source: string, destination: string, expectedSha256: string): Promise<void> {
  await rm(destination, { force: true })
  const hash = createHash('sha256')
  const digest = new Transform({
    transform(chunk: unknown, _encoding, callback) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
      hash.update(bytes)
      callback(null, bytes)
    },
  })
  await pipeline(createReadStream(source), digest, createWriteStream(destination, { flags: 'wx', mode: 0o755 }))
  if (hash.digest('hex') !== expectedSha256.toLowerCase()) {
    throw new Error('更新安装包完整性校验失败（SHA-256 不匹配）')
  }
  const handle = await open(destination, 'r+')
  try { await handle.sync() }
  finally { await handle.close() }
  await chmod(destination, 0o755)
}

/** Owns the explicit install actions for Linux DEB and AppImage packages. */
export class LinuxEnterpriseInstaller {
  private readonly spawnProcess: LinuxSpawnProcess
  private readonly exitProcess: (code: number) => void
  private readonly renameFile: (from: string, to: string) => Promise<void>
  private readonly isDirectoryWritable: (directory: string) => boolean
  private readonly pid: number

  constructor(private readonly options: LinuxEnterpriseInstallerOptions = {}) {
    this.spawnProcess = options.spawnProcess ?? nodeSpawn
    this.exitProcess = options.exitProcess ?? ((code) => { process.exit(code) })
    this.renameFile = options.renameFile ?? (async (from, to) => { await rename(from, to) })
    this.isDirectoryWritable = options.isDirectoryWritable ?? defaultDirectoryWritable
    this.pid = options.pid ?? process.pid
  }

  /**
   * Install a cached DEB only after pkexec returns 0; cancellation keeps the Host and cache untouched.
   * @param input Verified package cache (already confirmed by the user) and graceful Host-stop callback.
   * @returns The explicit install outcome.
   */
  async installDeb(input: LinuxDebInstallInput): Promise<LinuxEnterpriseInstallResult> {
    if (!EXPECTED_SHA256_PATTERN.test(input.expectedSha256)) {
      return {
        status: 'failed', reason: 'verify', cachedPath: input.cachedPath,
        message: '安装包校验摘要格式无效。请重新下载更新。',
      }
    }
    if (!isAbsolute(input.cachedPath) || input.cachedPath.includes('\0')) {
      return {
        status: 'failed', reason: 'verify', cachedPath: input.cachedPath,
        message: '更新安装包缓存路径无效。请重新下载更新。',
      }
    }
    const verification = await verifyFile(input.cachedPath, input.expectedSha256)
    if (verification !== undefined) {
      return { status: 'failed', reason: 'verify', message: `${verification}。请重新下载更新。`, cachedPath: input.cachedPath }
    }
    const authorization = await this.runProcess(
      'pkexec',
      ['/bin/sh', '-eu', '-c', ROOT_DEB_INSTALL_SCRIPT, '_', input.cachedPath, input.expectedSha256],
      { stdio: 'ignore' },
    )
    if (authorization.error !== undefined) {
      if (errorCode(authorization.error) === 'ENOENT') {
        return {
          status: 'manual', reason: 'pkexec-missing', cachedPath: input.cachedPath,
          message: `未找到 pkexec，无法自动安装更新。请先执行 sha256sum "${input.cachedPath}" 核对摘要是否为 ${input.expectedSha256}，再打开安装包目录并手动执行：sudo dpkg -i "${input.cachedPath}"`,
        }
      }
      return {
        status: 'failed', reason: 'pkexec-failed', cachedPath: input.cachedPath,
        message: `无法启动授权安装：${errorMessage(authorization.error)}。请先执行 sha256sum "${input.cachedPath}" 核对摘要是否为 ${input.expectedSha256}，再打开安装包目录并手动执行：sudo dpkg -i "${input.cachedPath}"`,
      }
    }
    if (authorization.code === 126 || authorization.code === 127) {
      return { status: 'cancelled', cachedPath: input.cachedPath, message: '已取消授权，更新未安装，当前应用可继续正常使用' }
    }
    if (authorization.code === 64) {
      return {
        status: 'failed', reason: 'stage-failed', cachedPath: input.cachedPath,
        message: `授权后准备临时安装目录或文件失败，更新未安装。请先执行 sha256sum "${input.cachedPath}" 核对摘要是否为 ${input.expectedSha256}，再打开安装包目录并手动执行：sudo dpkg -i "${input.cachedPath}"`,
      }
    }
    if (authorization.code === 66) {
      return {
        status: 'failed', reason: 'missing-tools', cachedPath: input.cachedPath,
        message: `系统缺少安装基础工具（需要 mktemp、cp、chmod、sha256sum、awk、dpkg），无法自动安装更新。请补齐工具后重试，或先执行 sha256sum "${input.cachedPath}" 核对摘要是否为 ${input.expectedSha256}，再打开安装包目录并手动执行：sudo dpkg -i "${input.cachedPath}"`,
      }
    }
    if (authorization.code === 65) {
      return {
        status: 'failed', reason: 'verify', cachedPath: input.cachedPath,
        message: '授权后安装包完整性二次校验失败（SHA-256 不匹配），已中止安装。请重新下载更新。',
      }
    }
    if (authorization.code !== 0) {
      const detail = authorization.code !== null
        ? `dpkg 退出码 ${String(authorization.code)}`
        : authorization.signal !== undefined && authorization.signal !== null
          ? `安装进程被信号 ${authorization.signal} 中止`
          : 'dpkg 退出码 未知'
      return {
        status: 'failed', reason: 'dpkg-failed', cachedPath: input.cachedPath,
        message: `安装更新失败（${detail}）。请先执行 sha256sum "${input.cachedPath}" 核对摘要是否为 ${input.expectedSha256}，再打开安装包目录并手动执行：sudo dpkg -i "${input.cachedPath}"`,
      }
    }
    let stopped: boolean
    try { stopped = await input.beforeRestart() }
    catch (error) {
      return { status: 'failed', reason: 'stop-failed', cachedPath: input.cachedPath,
        message: `更新已安装，但停止当前会话失败：${errorMessage(error)}` }
    }
    if (!stopped) {
      return { status: 'failed', reason: 'stop-cancelled', cachedPath: input.cachedPath,
        message: '未能停止当前运行的任务，更新尚未切换到新版本。' }
    }
    try {
      const child = this.spawnProcess('/opt/jz-harness/jz-harness', [], { detached: true, stdio: 'ignore' })
      child.unref()
    } catch (error) {
      return { status: 'failed', reason: 'relaunch-failed', cachedPath: input.cachedPath,
        message: `更新已安装，但无法启动新版本：${errorMessage(error)}` }
    }
    this.exitProcess(0)
    return { status: 'installed' }
  }

  /**
   * Replace the current AppImage in place only when every filename and writability invariant holds.
   * @param input Verified package cache (already confirmed by the user), current AppImage location, and graceful Host-stop callback.
   * @returns The explicit install outcome; unsafe layouts fall back to opening the update folder.
   */
  async installAppImage(input: LinuxAppImageInstallInput): Promise<LinuxEnterpriseInstallResult> {
    const admission = this.checkAppImageAdmission(input)
    if (admission !== undefined) {
      return {
        status: 'manual', reason: 'appimage-unavailable', cachedPath: input.cachedPath,
        message: `无法自动替换当前 AppImage：${admission}。目标路径：${input.appImagePath ?? '未知'}。请打开更新包目录并手动替换。`,
      }
    }
    const appImagePath = input.appImagePath as string
    const verification = await verifyFile(input.cachedPath, input.expectedSha256)
    if (verification !== undefined) {
      return { status: 'failed', reason: 'verify', message: `${verification}。请重新下载更新。`, cachedPath: input.cachedPath }
    }
    const temporary = appImageUpdateTempPath(appImagePath, this.pid)
    try {
      await copyVerifiedAppImage(input.cachedPath, temporary, input.expectedSha256)
    } catch (error) {
      await rm(temporary, { force: true })
      return { status: 'failed', reason: 'temp-write', cachedPath: input.cachedPath,
        message: `无法在 AppImage 目录准备更新文件：${errorMessage(error)}。请打开更新包目录并手动替换。` }
    }
    let stopped: boolean
    try { stopped = await input.beforeRestart() }
    catch (error) {
      await rm(temporary, { force: true })
      return { status: 'failed', reason: 'stop-failed', cachedPath: input.cachedPath,
        message: `无法停止当前会话来替换 AppImage：${errorMessage(error)}` }
    }
    if (!stopped) {
      await rm(temporary, { force: true })
      return { status: 'failed', reason: 'stop-cancelled', cachedPath: input.cachedPath,
        message: '未能停止当前运行的任务，AppImage 更新尚未安装。' }
    }
    const backup = `${appImagePath}.bak`
    try {
      await rm(backup, { force: true })
      await this.renameFile(appImagePath, backup)
    } catch (error) {
      await rm(temporary, { force: true })
      return { status: 'failed', reason: 'rename-backup', cachedPath: input.cachedPath,
        message: `无法备份当前 AppImage：${errorMessage(error)}。当前文件未被替换。` }
    }
    try {
      await this.renameFile(temporary, appImagePath)
    } catch (error) {
      try {
        await this.renameFile(backup, appImagePath)
        await rm(temporary, { force: true })
        return { status: 'failed', reason: 'rename-apply', cachedPath: input.cachedPath,
          message: `替换 AppImage 失败，已自动恢复原版本：${errorMessage(error)}` }
      } catch (rollbackError) {
        return { status: 'failed', reason: 'rename-rollback', cachedPath: input.cachedPath,
          message: `替换 AppImage 失败且自动恢复失败：${errorMessage(error)}；原版本备份位于 ${backup}（${errorMessage(rollbackError)}）` }
      }
    }
    try {
      const child = this.spawnProcess(appImagePath, [], {
        detached: true, stdio: 'ignore',
        env: stripAppImageEnvironment(this.options.environment ?? input.environment),
      })
      child.unref()
    } catch (error) {
      return { status: 'failed', reason: 'relaunch-failed', cachedPath: input.cachedPath,
        message: `AppImage 已替换，但无法启动新版本：${errorMessage(error)}；原版本备份位于 ${backup}` }
    }
    this.exitProcess(0)
    return { status: 'installed' }
  }

  private checkAppImageAdmission(input: LinuxAppImageInstallInput): string | undefined {
    if (input.edition !== 'appimage') return '当前安装形态不是 AppImage'
    if (typeof input.environment.APPIMAGE !== 'string' || input.environment.APPIMAGE.length === 0) return '未检测到 APPIMAGE 启动环境'
    const appImagePath = input.appImagePath ?? ''
    if (appImagePath === '') return '无法确定当前 AppImage 路径'
    if (basename(appImagePath) === 'AppRun') return '当前以解包 AppRun 方式运行，不能就地替换'
    if (appImagePath.includes('/.mount_') || appImagePath.includes('\\.mount_')) return '当前 AppImage 运行在临时挂载目录中'
    let info
    try { info = lstatSync(appImagePath) } catch (error) { return `无法读取当前 AppImage（${errorMessage(error)}）` }
    if (!info.isFile()) return '当前 AppImage 路径不是普通文件'
    const directory = dirname(appImagePath)
    if (!this.isDirectoryWritable(directory)) return `AppImage 所在目录不可写：${directory}`
    return undefined
  }

  private runProcess(
    command: string, args: readonly string[], options: SpawnOptions,
  ): Promise<{ code: number | null; signal?: NodeJS.Signals | null; error?: NodeJS.ErrnoException }> {
    return new Promise((resolve) => {
      let child: LinuxSpawnedProcess
      try { child = this.spawnProcess(command, [...args], options) }
      catch (error) { resolve({ code: null, error: error as NodeJS.ErrnoException }); return }
      let settled = false
      const finish = (
        result: { code: number | null; signal?: NodeJS.Signals | null; error?: NodeJS.ErrnoException },
      ): void => {
        if (settled) return
        settled = true
        resolve(result)
      }
      child.once('error', (error) => { finish({ code: null, error }) })
      child.once('exit', (code, signal) => { finish({ code, signal }) })
      child.once('close', (code, signal) => { finish({ code, signal }) })
    })
  }
}
