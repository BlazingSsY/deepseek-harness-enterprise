/** Portable folder archive that ships the final Kylin AppImage with a double-click launcher and icon. */

/** Folder shortcut filename shown by Linux file managers. */
export const KYLIN_PORTABLE_ENTRY: string

/** Icon name installed under the user's hicolor theme by the launcher. */
export const KYLIN_PORTABLE_ICON: string

/** One archive entry in the fixed portable layout. */
export interface KylinPortableEntry {
  path: string
  type: 'Directory' | 'File'
  mode: number
}

/**
 * Resolve the archive name and exact entry list for one final AppImage.
 * @param appImageName Basename produced by the Kylin packager.
 * @returns Archive basename, top-level folder, and entries in archive order; other names fail.
 */
export function kylinPortableLayout(appImageName: string): {
  archive: string
  folder: string
  version: string
  arch: string
  entries: KylinPortableEntry[]
}

/**
 * Write `<AppImage>.tar.gz` beside the AppImage, replacing an earlier archive of the same name.
 * Entry order, modes, and timestamps are fixed; owner and host metadata are omitted.
 * @param directory Artifact directory that contains the AppImage.
 * @param appImageName AppImage basename.
 * @param mtime Timestamp written to every entry.
 * @returns Archive basename.
 */
export function createKylinPortableArchive(directory: string, appImageName: string, mtime: Date): Promise<string>

/**
 * Require the archive to contain exactly the portable layout and the AppImage bytes beside it.
 * @param directory Artifact directory that contains both files.
 * @param appImageName AppImage basename.
 * @returns Extra, missing, reordered, linked, or differently permissioned entries and AppImage differences throw.
 */
export function verifyKylinPortableArchive(directory: string, appImageName: string): Promise<void>

/**
 * Extract the archive with the host `tar` and start its launcher once with the given AppImage arguments.
 * The launcher writes its icon below a temporary XDG data home.
 * @param directory Artifact directory that contains the archive.
 * @param appImageName AppImage basename.
 * @param args Arguments forwarded to the AppImage.
 * @returns AppImage standard output; a failed launch, missing icon, or unchanged shortcut icon throws.
 */
export function smokeKylinPortableArchive(directory: string, appImageName: string, args: readonly string[]): Promise<string>
