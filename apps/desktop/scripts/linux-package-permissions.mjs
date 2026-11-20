/** Normalize the public permissions of Linux packaging staging trees. */
import { chmod, lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Make the staged application readable and traversable, retaining owner-executable files.
 * AppleDouble/Finder metadata is removed; symlink targets are never modified.
 * @param {string} root Build-owned staging directory on a POSIX filesystem.
 * @returns {Promise<void>} Resolves after verifying that the filesystem retained every requested mode.
 */
export async function normalizeLinuxPackagePermissions(root) {
  async function visit(path) {
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) return
    if (!stat.isDirectory() && !stat.isFile()) throw new Error(`Linux package: unsupported staging entry ${path}`)
    const mode = stat.isDirectory() || (stat.mode & 0o100) !== 0 ? 0o755 : 0o644
    await chmod(path, mode)
    if (((await lstat(path)).mode & 0o7777) !== mode) {
      throw new Error(`Linux package: ${path} does not retain POSIX permissions; stage the build on a Linux filesystem`)
    }
    if (!stat.isDirectory()) return
    for (const name of await readdir(path)) {
      const child = join(path, name)
      if (name.startsWith('._') || name === '.DS_Store') await rm(child, { recursive: true, force: true })
      else await visit(child)
    }
  }
  await visit(root)
}
