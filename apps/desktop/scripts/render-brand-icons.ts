/**
 * Regenerate the desktop application artwork from the 机载 brand sources.
 *
 * The brand sources are high-resolution PNGs that live outside the enterprise
 * submodule (the parent workspace's `Logo/` directory); this script renders the
 * committed derivatives under `resources/`:
 *
 * - `icon.png` / `icon-windows.png` / `icon-macos.png`: a 1024 px square
 *   master with the square brand mark centered aspect-preserving (`contain`)
 *   on a transparent canvas — never stretched.
 * - `tray-windows.ico`: the multi-size Windows tray bitmaps, rendered by
 *   `render-tray-icon.ts` from the new square master.
 * - `scripts/portable/jz-harness.png`: the 256 px Kylin portable launcher icon,
 *   rendered with the same Sharp parameters as `prepareLinuxPackageIcons`.
 *
 * Run from `apps/desktop`:
 * `pnpm run render:brand-icons [square-source.png] [horizontal-source.png]`
 * The arguments default to the parent workspace brand sources; the horizontal
 * source is not used for desktop artwork but is kept in the signature so the
 * same invocation documents both brand inputs (the Web icon script consumes
 * the committed square master, not these sources).
 * @module render-brand-icons
 */

import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { packIco, renderTrayIconEntries, TRAY_ICON_PATHS } from './render-tray-icon.ts'

/** Default square brand source in the parent workspace. */
export const DEFAULT_SQUARE_SOURCE = fileURLToPath(new URL('../../../../Logo/avic-logo-pure-hd-white.png', import.meta.url))

/** Default horizontal brand source in the parent workspace. */
export const DEFAULT_HORIZONTAL_SOURCE = fileURLToPath(new URL('../../../../Logo/avic-airborne-logo-horizontal-hd.png', import.meta.url))

/** Edge of the committed square application master, in pixels. */
export const APPLICATION_ICON_EDGE = 1024

/** Committed square masters; every platform consumes the same square artwork. */
export const APPLICATION_ICON_OUTPUTS = [
  'icon.png',
  'icon-windows.png',
  'icon-macos.png',
] as const

/** Edge of the committed Kylin portable launcher icon, in pixels. */
export const PORTABLE_ICON_EDGE = 256

/** Committed 256 px portable launcher icon kept in sync with `prepareLinuxPackageIcons`. */
export const PORTABLE_ICON_OUTPUT = fileURLToPath(new URL('./portable/jz-harness.png', import.meta.url))

/**
 * Render the square application master: the square brand mark centered
 * aspect-preserving on a square canvas. Opaque sources (no alpha channel, such
 * as the white-background brand mark) are placed on an opaque white canvas and
 * normalized to RGBA, so `contain` never leaves a transparent seam at the
 * edges; sources with an alpha channel keep the transparent canvas.
 * @param source - Square brand source PNG (any resolution).
 * @param edge - Output canvas edge in pixels.
 * @returns the PNG bytes.
 */
export async function renderApplicationIconMaster(source: Buffer, edge = APPLICATION_ICON_EDGE): Promise<Buffer> {
  const { hasAlpha } = await sharp(source).metadata()
  const background = hasAlpha
    ? { r: 0, g: 0, b: 0, alpha: 0 }
    : { r: 255, g: 255, b: 255, alpha: 1 }
  const resized = sharp(source)
    .resize(edge, edge, {
      // `contain` preserves the artwork's aspect ratio (the source is near but
      // not exactly square) instead of stretching it to the canvas.
      fit: 'contain',
      background,
      kernel: 'lanczos3',
    })
  return (hasAlpha ? resized : resized.ensureAlpha())
    .png({ compressionLevel: 9 })
    .toBuffer()
}

/**
 * Render the 256 px Kylin portable launcher icon from the 1024 px application master.
 * Uses the exact same Sharp resize/PNG parameters as `prepareLinuxPackageIcons` so
 * the portable template icon, DEB 256 px icon, and repair script SHA-256 remain identical.
 * @param master - 1024 px square application master PNG bytes.
 * @param edge - Output canvas edge in pixels.
 * @returns the PNG bytes.
 */
export async function renderPortableIcon(master: Buffer, edge = PORTABLE_ICON_EDGE): Promise<Buffer> {
  return sharp(master)
    .resize(edge, edge, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
      kernel: 'lanczos3',
    })
    .png()
    .toBuffer()
}

async function main(
  squareSource = process.argv[2] ?? DEFAULT_SQUARE_SOURCE,
  _horizontalSource = process.argv[3] ?? DEFAULT_HORIZONTAL_SOURCE,
): Promise<void> {
  const master = await renderApplicationIconMaster(await readFile(squareSource))
  const resources = fileURLToPath(new URL('../resources', import.meta.url))
  for (const name of APPLICATION_ICON_OUTPUTS) {
    await writeFile(resolve(resources, name), master)
  }
  const tray = packIco(await renderTrayIconEntries(master))
  await writeFile(TRAY_ICON_PATHS.output, tray)
  const portable = await renderPortableIcon(master)
  await writeFile(PORTABLE_ICON_OUTPUT, portable)
  const { width, height } = await sharp(master).metadata()
  console.info(`brand icons: wrote ${APPLICATION_ICON_OUTPUTS.join(', ')} (${String(width)}x${String(height)}), ${TRAY_ICON_PATHS.output}, and ${PORTABLE_ICON_OUTPUT}`)
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) await main()
