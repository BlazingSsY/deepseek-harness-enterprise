/** Persistent, account-owned storage for packaged Linux clients with unwritable default paths. */
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { errorCode } from './node-error-code.ts'
import { VOICE_MODEL_SEGMENTS } from './voice-model-storage.ts'

const MARKER = '.dsh-portable-owner.json'
const AUTOMATIC_NAME = '.deepseek-harness-data'
const EPHEMERAL_ROOTS = ['/tmp', '/var/tmp', '/run', '/dev/shm', '/private/tmp'] as const

/** Environment and locations captured before Electron claims its single-instance lock. */
export interface LinuxPortableStorageOptions {
  readonly packagedLinux: boolean
  readonly compatibilityEnabled: boolean
  /** Persistent AppImage/wrapper directory, or the parent of an extracted image; never inferred from cwd. */
  readonly automaticParent?: string
  readonly account: { readonly homedir: string; readonly uid: number }
  readonly environment: Readonly<NodeJS.ProcessEnv>
  /** Normally resolved Harness home, including any explicit DSH_HOME or HOME choice. */
  readonly dshHome: string
  readonly userData: string
  /** An explicit Electron --user-data-dir must keep its own cookies and settings. */
  readonly userDataOverridden?: boolean
}

/** Prepared directories; the caller applies Electron paths before ready and owns notice acknowledgement. */
export interface LinuxPortableStorageSelection {
  readonly root: string
  readonly environment: NodeJS.ProcessEnv
  readonly userData: string
  readonly sessionData: string
  readonly logs: string
  readonly temp: string
  readonly notice: {
    readonly previousDshHome: string
    readonly retainedExistingData: 'present' | 'absent' | 'unknown'
  }
}

/** Invalid or unsafe storage preserves existing data and stops startup through the shell's recovery owner. */
export class LinuxPortableStorageError extends Error {
  constructor(readonly code: 'invalid-path' | 'unsafe-directory' | 'invalid-owner' | 'unmarked-directory' | 'missing-location',
    readonly path: string, options?: ErrorOptions) {
    super(code === 'missing-location'
      ? 'Linux storage is not writable; set DSH_PORTABLE_HOME to an absolute path in an account-owned writable directory'
      : `Linux portable storage: ${code}: ${path}`, options)
  }
}

function configured(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== ''
}

function absolutePath(path: string): string {
  if (!isAbsolute(path) || /[\0\r\n]/u.test(path)) throw new LinuxPortableStorageError('invalid-path', path)
  return resolve(path)
}

function ownedDirectory(path: string, uid: number): void {
  const info = lstatSync(path)
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid || (info.mode & 0o022) !== 0) {
    throw new LinuxPortableStorageError('unsafe-directory', path)
  }
}

function createOwnedDirectory(path: string, uid: number): string {
  try { mkdirSync(path, { mode: 0o700 }) }
  catch (error) { if (errorCode(error) !== 'EEXIST') throw error }
  ownedDirectory(path, uid)
  return path
}

function writablePath(path: string): void {
  let directory = absolutePath(path)
  while (true) {
    try {
      directory = realpathSync(directory)
      if (!lstatSync(directory).isDirectory()) throw new LinuxPortableStorageError('unsafe-directory', directory)
      break
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error
      const parent = dirname(directory)
      if (parent === directory) throw error
      directory = parent
    }
  }
  const probe = join(directory, `.dsh-write-probe-${randomUUID()}`)
  const fd = openSync(probe, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try { writeFileSync(fd, 'writable'); fsyncSync(fd) }
  finally { try { closeSync(fd) } finally { unlinkSync(probe) } }
}

function unavailableDefault(path: string): boolean {
  try { writablePath(path); return false }
  catch (error) {
    if (['EACCES', 'EROFS', 'EPERM'].includes(errorCode(error) ?? '')) return true
    throw error
  }
}

function readOwner(root: string, uid: number): boolean {
  let fd: number
  try { fd = openSync(join(root, MARKER), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (error) { if (errorCode(error) === 'ENOENT') return false; throw error }
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o022) !== 0 || info.size > 4096) {
      throw new LinuxPortableStorageError('invalid-owner', root)
    }
    const value: unknown = JSON.parse(readFileSync(fd, 'utf8'))
    if (value === null || typeof value !== 'object'
      || !('version' in value) || value.version !== 1
      || !('application' in value) || value.application !== 'deepseek-harness'
      || !('purpose' in value) || value.purpose !== 'portable-storage'
      || !('uid' in value) || value.uid !== uid) throw new LinuxPortableStorageError('invalid-owner', root)
    return true
  } finally { closeSync(fd) }
}

function hasOwnedRoot(root: string, uid: number): boolean {
  // An unrelated unmarked candidate must not change a healthy default launch.
  try { lstatSync(join(root, MARKER)) }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(errorCode(error) ?? '')) return false; throw error }
  ownedDirectory(root, uid)
  if (!readOwner(root, uid)) throw new LinuxPortableStorageError('invalid-owner', root)
  return true
}

function publishOwner(root: string, uid: number): void {
  // Initializers run before Electron's lock: publish only complete bytes without replacing another marker.
  // The temporary sibling is outside root, so another initializer still sees an empty unmarked root.
  const temporary = join(dirname(root), `${MARKER}-${randomUUID()}.tmp`)
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    try {
      writeFileSync(fd, `${JSON.stringify({ version: 1, application: 'deepseek-harness', purpose: 'portable-storage', uid })}\n`)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    try { linkSync(temporary, join(root, MARKER)) }
    catch (error) { if (errorCode(error) !== 'EEXIST') throw error }
    if (!readOwner(root, uid)) throw new LinuxPortableStorageError('invalid-owner', root)
  } finally { unlinkSync(temporary) }
}

function prepareRoot(root: string, uid: number): void {
  ownedDirectory(dirname(root), uid)
  createOwnedDirectory(root, uid)
  if (!readOwner(root, uid)) {
    const populated = readdirSync(root).length !== 0
    if (populated && !readOwner(root, uid)) throw new LinuxPortableStorageError('unmarked-directory', root)
    if (!populated) publishOwner(root, uid)
  }
  if (!readOwner(root, uid)) throw new LinuxPortableStorageError('invalid-owner', root)
  writablePath(root)
}

function automaticRoot(parent: string, uid: number): string {
  const selected = absolutePath(parent)
  ownedDirectory(selected, uid)
  const canonical = realpathSync(selected)
  if (EPHEMERAL_ROOTS.some(path => canonical === path || canonical.startsWith(`${path}${sep}`))
    || canonical.split(sep).some(part => part.startsWith('.mount_'))) {
    throw new LinuxPortableStorageError('unsafe-directory', selected)
  }
  return join(canonical, AUTOMATIC_NAME)
}

function existingData(path: string): LinuxPortableStorageSelection['notice']['retainedExistingData'] {
  try { lstatSync(path); return 'present' }
  catch (error) { return errorCode(error) === 'ENOENT' ? 'absent' : 'unknown' }
}

/**
 * Prepare persistent storage synchronously before Electron paths, logs, or the instance lock are used.
 * Explicit DSH_PORTABLE_HOME works on every packaged Linux launch. Automatic selection requires
 * compatibility mode and a caller-supplied persistent AppImage parent; a valid prior root is reused.
 * Explicit paths, HOME, and XDG_RUNTIME_DIR are retained. No existing sessions are copied or deleted.
 * @param options - Captured account, launch environment, and normally resolved paths.
 * @returns Selected storage and a notice on every portable launch, or undefined when defaults remain in use.
 */
export function prepareLinuxPortableStorage(options: LinuxPortableStorageOptions): LinuxPortableStorageSelection | undefined {
  if (!options.packagedLinux) return undefined
  const { account, environment: original } = options
  const explicitRoot = original.DSH_PORTABLE_HOME
  if (explicitRoot === undefined && !options.compatibilityEnabled) return undefined
  const defaultDsh = !configured(original.DSH_HOME) && resolve(options.dshHome) === join(account.homedir, '.dsh')
  const defaultUserData = !options.userDataOverridden && !configured(original.XDG_CONFIG_HOME)
  let root: string
  if (explicitRoot !== undefined) root = absolutePath(explicitRoot)
  else {
    const candidate = options.automaticParent === undefined ? undefined : join(absolutePath(options.automaticParent), AUTOMATIC_NAME)
    const defaults = [
      ...defaultDsh ? [options.dshHome] : [],
      ...defaultUserData ? [options.userData] : [],
      ...original.DSH_VOICE_HOME === undefined ? [join(account.homedir, ...VOICE_MODEL_SEGMENTS)] : [],
      ...!configured(original.XDG_CACHE_HOME) ? [join(account.homedir, '.cache')] : [],
    ]
    if ((candidate === undefined || !hasOwnedRoot(candidate, account.uid)) && !defaults.some(unavailableDefault)) return undefined
    if (options.automaticParent === undefined) throw new LinuxPortableStorageError('missing-location', account.homedir)
    root = automaticRoot(options.automaticParent, account.uid)
  }
  prepareRoot(root, account.uid)
  const environment: NodeJS.ProcessEnv = { ...original, DSH_PORTABLE_HOME: root }
  const child = (name: string): string => {
    const path = createOwnedDirectory(join(root, name), account.uid)
    writablePath(path)
    return path
  }
  const fill = (key: string, name: string): void => {
    const path = environment[key]
    if (!configured(path)) environment[key] = child(name)
    else writablePath(path)
  }
  if (defaultDsh) environment.DSH_HOME = child('harness')
  else {
    writablePath(options.dshHome)
    if (!configured(environment.DSH_HOME)) environment.DSH_HOME = options.dshHome
  }
  if (original.DSH_VOICE_HOME === undefined) environment.DSH_VOICE_HOME = child('voice-home')
  else writablePath(original.DSH_VOICE_HOME)
  fill('XDG_CONFIG_HOME', 'config')
  fill('XDG_CACHE_HOME', 'cache')
  fill('XDG_DATA_HOME', 'data')
  fill('TMPDIR', 'tmp')
  const userData = defaultUserData ? child('electron') : absolutePath(options.userData)
  if (!defaultUserData) {
    mkdirSync(userData, { recursive: true, mode: 0o700 })
    writablePath(userData)
  }
  const logs = createOwnedDirectory(join(userData, 'logs'), account.uid)
  const temp = absolutePath(environment.TMPDIR ?? '')
  mkdirSync(temp, { recursive: true, mode: 0o700 })
  return { root, environment, userData, sessionData: userData, logs, temp,
    notice: { previousDshHome: options.dshHome, retainedExistingData: existingData(options.dshHome) } }
}
