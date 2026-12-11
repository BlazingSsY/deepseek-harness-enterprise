/** Prepare the standard hicolor sizes before electron-builder copies Linux icons. */
import { chmod, lstat, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'

/** Standard sizes present in the Kylin V10 hicolor theme index. */
export const LINUX_ICON_SIZES = [16, 24, 32, 48, 64, 128, 256, 512]

/**
 * Replace the build-owned icon directory with readable PNGs from the official artwork.
 * Each size keeps the source artwork's aspect ratio: `contain` centers it on a
 * transparent square canvas (never stretched), and Lanczos3 resampling keeps the
 * small sizes' edges crisp. A failure stops packaging; a later call replaces any
 * incomplete staging output.
 * @param {string} source Official square PNG artwork.
 * @param {string} directory Target-owned staging directory on a POSIX filesystem.
 * @returns {Promise<void>} Resolves after all icon sizes and Unix modes are verified.
 */
export async function prepareLinuxPackageIcons(source, directory) {
  await rm(directory, { recursive: true, force: true })
  await mkdir(directory, { recursive: true, mode: 0o755 })
  await chmod(directory, 0o755)
  await requireMode(directory, 0o755)
  for (const size of LINUX_ICON_SIZES) {
    const path = join(directory, `${size}x${size}.png`)
    const png = await sharp(source).resize(size, size, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
      kernel: 'lanczos3',
    }).png().toBuffer()
    await writeFile(path, png, { mode: 0o644 })
    await chmod(path, 0o644)
    await requireMode(path, 0o644)
  }
}

async function requireMode(path, expected) {
  if (((await lstat(path)).mode & 0o7777) !== expected) {
    throw new Error(`Linux icons: ${path} does not retain POSIX permissions; stage the build on a Linux filesystem`)
  }
}
