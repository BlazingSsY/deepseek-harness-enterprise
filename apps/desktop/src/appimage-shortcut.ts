/** Explicit, per-user AppImage menu registration, separate from the installed DEB entry. */
import { createHash } from 'node:crypto'
import { access, chmod, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { errorCode } from './node-error-code.ts'

/** Desktop identity used by AppImage windows and their user-owned menu entry. */
export const APPIMAGE_DESKTOP_ID = 'jz-harness-appimage.desktop'
/** Pre-rename desktop identity whose owned entries are cleaned up on upgrade. */
const LEGACY_DESKTOP_ID = 'deepseek-harness-appimage.desktop'
/** Pre-rename icon naming scheme cleaned up together with the legacy entry. */
const LEGACY_ICON_PREFIX = 'deepseek-harness-appimage-'
const OWNERSHIP = 'X-DeepSeek-Harness-AppImage=true'

/** Registration failures preserve unrelated entries; an I/O failure may leave an icon or a completed entry. */
export class AppImageShortcutError extends Error {
  constructor(readonly code: 'invalid-path' | 'entry-conflict' | 'write-failed', options?: ErrorOptions) {
    super(`AppImage shortcut: ${code}`, options)
  }
}

/** Inputs resolved by the Electron shell; the AppImage must stay at this absolute path. */
export interface AppImageShortcutOptions {
  readonly appImagePath: string
  readonly iconPath: string
  readonly dataHome: string
}

/** Durable files created for the current user's menu. */
export interface AppImageShortcutResult {
  readonly desktopPath: string
  readonly iconPath: string
}

function desktopValue(value: string): string {
  return value.replace(/\\/gu, '\\\\').replace(/\n/gu, '\\n').replace(/\r/gu, '\\r').replace(/\t/gu, '\\t')
}

function desktopExec(path: string): string {
  // Desktop Entry applies string unescaping before Exec argument quoting and field-code expansion.
  // GIO checks the executable before expanding %%: env keeps percent-bearing paths in arguments.
  return '/usr/bin/env -- ' + desktopValue(`"${path.replace(/%/gu, '%%').replace(/[\\"`$]/gu, '\\$&')}"`) + ' %U'
}

async function assertOwnedEntry(path: string): Promise<void> {
  let info
  try { info = await lstat(path) } catch (error) {
    if (errorCode(error) === 'ENOENT') return
    throw error
  }
  if (!info.isFile() || !(await readFile(path, 'utf8')).split('\n').includes(OWNERSHIP)) {
    throw new AppImageShortcutError('entry-conflict')
  }
}

/**
 * Remove a revision-6 AppImage menu entry and its icons after the renamed entry is
 * committed, so an upgrade leaves no duplicate menu item or stale dsh:// handler.
 * The legacy entry is deleted only when it carries our ownership marker; unrelated
 * files that merely share the legacy name are preserved.
 */
async function removeLegacyEntry(applications: string, iconDirectory: string): Promise<void> {
  const legacyPath = join(applications, LEGACY_DESKTOP_ID)
  let owned = false
  try {
    owned = (await lstat(legacyPath)).isFile()
      && (await readFile(legacyPath, 'utf8')).split('\n').includes(OWNERSHIP)
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
    return
  }
  if (!owned) return
  await rm(legacyPath, { force: true })
  let names: string[]
  try { names = await readdir(iconDirectory) } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
    return
  }
  for (const name of names) {
    if (name.startsWith(LEGACY_ICON_PREFIX) && name.endsWith('.png')) {
      await rm(join(iconDirectory, name), { force: true })
    }
  }
}

/**
 * Register or update the current AppImage after an explicit menu action.
 * The desktop file is committed last, atomically, under a writer lock. Existing
 * unrelated entries are preserved; a owned revision-6 entry and its icons are
 * removed once the renamed entry is committed; failures are reported by the
 * calling UI.
 * @param options - Actual AppImage, packaged PNG, and absolute XDG data directory.
 * @returns The installed entry and its stable readable icon.
 */
export async function installAppImageShortcut(options: AppImageShortcutOptions): Promise<AppImageShortcutResult> {
  const { appImagePath, iconPath: sourceIcon, dataHome } = options
  if ([appImagePath, dataHome].some(path => !isAbsolute(path) || /[\0\n\r]/u.test(path))
    || appImagePath.split('/').some(part => part.startsWith('.mount_'))) {
    throw new AppImageShortcutError('invalid-path')
  }
  const desktopPath = join(dataHome, 'applications', APPIMAGE_DESKTOP_ID)
  try {
    if (!(await lstat(appImagePath)).isFile()) throw new AppImageShortcutError('invalid-path')
    await access(appImagePath, constants.X_OK)
    const icon = await readFile(sourceIcon)
    const digest = createHash('sha256').update(icon).digest('hex')
    const iconDirectory = join(dataHome, 'icons', 'hicolor', '256x256', 'apps')
    const iconPath = join(iconDirectory, `jz-harness-appimage-${digest}.png`)
    await mkdir(join(dataHome, 'applications'), { recursive: true, mode: 0o755 })
    return await withFileLock(desktopPath, async () => {
      await assertOwnedEntry(desktopPath)
      await mkdir(iconDirectory, { recursive: true, mode: 0o755 })
      try { await writeFile(iconPath, icon, { flag: 'wx', mode: 0o644 }) } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error
        if (!(await lstat(iconPath)).isFile() || !(await readFile(iconPath)).equals(icon)) {
          throw new AppImageShortcutError('entry-conflict')
        }
      }
      await chmod(iconPath, 0o644)
      const entry = [
        '[Desktop Entry]', 'Type=Application', 'Version=1.0', 'Name=JZ Harness',
        'Name[zh_CN]=机载Harness办公助手',
        `Exec=${desktopExec(appImagePath)}`, `Icon=${desktopValue(iconPath)}`,
        'Terminal=false', 'Categories=Development;', 'StartupWMClass=jz-harness-appimage',
        'MimeType=x-scheme-handler/dsh;', OWNERSHIP, '',
      ].join('\n')
      await writeFileAtomic(desktopPath, entry, { mode: 0o644, dirMode: 0o755 })
      await removeLegacyEntry(join(dataHome, 'applications'), iconDirectory)
      return { desktopPath, iconPath }
    })
  } catch (error) {
    if (error instanceof AppImageShortcutError) throw error
    throw new AppImageShortcutError('write-failed', { cause: error })
  }
}
