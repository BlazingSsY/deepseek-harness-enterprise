/** User-owned voice models for one Linux distribution; sessions remain in the shared Harness home. */
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rm } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { errorCode } from './node-error-code.ts'

/** Linux distributions whose voice models have separate lifetimes. */
export type DesktopVoiceEdition = 'deb' | 'appimage'

/** Resolved account and directory; callers cannot select a cleanup target from plugin configuration. */
export interface DesktopVoiceStorage {
  readonly edition: DesktopVoiceEdition
  readonly home: string
  readonly root: string
  readonly uid: number
  readonly customHome: boolean
}

/** Voice model parent directory below the account home. */
export const VOICE_MODEL_SEGMENTS = ['.local', 'share', 'deepseek-harness', 'voice'] as const
const OWNER_FILE = '.dsh-voice-owner.json'

/**
 * Resolve an edition's voice directory; DSH_VOICE_HOME selects an existing account-owned base home.
 * @param edition - Linux package format selected by the Electron launcher.
 * @param account - OS account; tests supply an isolated account home.
 * @param voiceHome - Absolute base home, defaulting to DSH_VOICE_HOME; absent means the OS account home.
 * @returns The only directory this account may prepare or clear for this edition.
 */
export function resolveDesktopVoiceStorage(edition: DesktopVoiceEdition,
  account: { readonly homedir: string; readonly uid: number } = userInfo(),
  voiceHome: string | undefined = process.env.DSH_VOICE_HOME): DesktopVoiceStorage {
  if (voiceHome !== undefined && (!isAbsolute(voiceHome) || voiceHome.includes('\0'))) {
    throw new Error('DSH_VOICE_HOME must be an absolute directory path without NUL characters')
  }
  const home = voiceHome === undefined ? account.homedir : resolve(voiceHome)
  return { edition, home, root: join(home, ...VOICE_MODEL_SEGMENTS, edition), uid: account.uid, customHome: voiceHome !== undefined }
}

function absent(error: unknown): boolean {
  return errorCode(error) === 'ENOENT'
}

function owner(storage: DesktopVoiceStorage): object {
  return { version: 1, application: 'deepseek-harness', edition: storage.edition, uid: storage.uid }
}

async function ownedRoot(storage: DesktopVoiceStorage, create: boolean): Promise<string | undefined> {
  if (storage.root !== join(storage.home, ...VOICE_MODEL_SEGMENTS, storage.edition)) {
    throw new Error('Voice model directory does not match the application-owned location')
  }
  if (storage.customHome) {
    const info = await lstat(storage.home)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('DSH_VOICE_HOME must be an existing directory, not a symbolic link')
    if (info.uid !== storage.uid) throw new Error('DSH_VOICE_HOME must belong to the current account')
  }
  let path = await realpath(storage.home)
  for (const segment of [...VOICE_MODEL_SEGMENTS, storage.edition]) {
    path = join(path, segment)
    if (create) {
      try { await mkdir(path, { mode: 0o700 }) }
      catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error
      }
    }
    let info
    try { info = await lstat(path) }
    catch (error) { if (absent(error) && !create) return undefined; throw error }
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Voice model directory must not be a symbolic link: ${path}`)
    if (info.uid !== storage.uid || (!['.local', 'share'].includes(segment) && (info.mode & 0o022) !== 0)) {
      throw new Error(`Voice model directory must belong only to its account: ${path}`)
    }
  }
  const info = await lstat(path)
  if (info.uid !== storage.uid) throw new Error('Voice model directory belongs to another account')
  return path
}

async function assertOwner(storage: DesktopVoiceStorage, root: string): Promise<void> {
  const file = await open(join(root, OWNER_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.uid !== storage.uid || (info.mode & 0o022) !== 0 || info.size > 4096) throw new Error('Invalid voice model ownership marker')
    const value: unknown = JSON.parse(await file.readFile('utf8'))
    if (value === null || typeof value !== 'object'
      || !('version' in value) || value.version !== 1
      || !('application' in value) || value.application !== 'deepseek-harness'
      || !('edition' in value) || value.edition !== storage.edition
      || !('uid' in value) || value.uid !== storage.uid) throw new Error('Invalid voice model ownership marker')
  } finally { await file.close() }
}

/**
 * Create the distribution-owned directory before starting its Host. Existing foreign markers are refused.
 * @param storage - Resolved current account storage.
 */
export async function prepareDesktopVoiceStorage(storage: DesktopVoiceStorage): Promise<void> {
  const root = await ownedRoot(storage, true)
  if (root === undefined) throw new Error('Voice model directory was not created')
  const entries = await readdir(root)
  if (entries.length > 0 && !entries.includes(OWNER_FILE)) throw new Error('Unmarked voice model directory is not empty')
  try {
    const file = await open(join(root, OWNER_FILE), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try { await file.writeFile(`${JSON.stringify(owner(storage))}\n`); await file.sync() }
    finally { await file.close() }
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error
  }
  await assertOwner(storage, root)
}

/**
 * Remove only this edition's owned models and resource overrides after the Host has stopped cleanly.
 * Missing storage is already clean; missing/foreign ownership or linked ancestors preserve all files.
 * @param storage - Resolved current account storage, never a provider-configured model path.
 */
export async function clearDesktopVoiceStorage(storage: DesktopVoiceStorage): Promise<void> {
  const root = await ownedRoot(storage, false)
  if (root === undefined) return
  await assertOwner(storage, root)
  await rm(root, { recursive: true, force: true })
}
