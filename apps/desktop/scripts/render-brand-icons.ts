/**
 * Regenerate the desktop application artwork from the 机载 brand sources.
 *
 * The brand sources are high-resolution PNGs that live outside the enterprise
 * submodule (the parent workspace's `Logo/` directory); this script renders the
 * committed derivatives under `resources/`:
 *
 * - `icon.png` / `icon-windows.png` / `icon-macos.png`: a 1024 px square
 *   master with a rounded white badge (`rx = 224` at 1024 px, subtle neutral
 *   border for light taskbars) and the centered brand mark scaled to 72% with
 *   comfortable breathing room — never stretched or edge-clipped.
 * - `tray-windows.ico`: the multi-size Windows tray bitmaps, rendered by
 *   `render-tray-icon.ts` from the new square master.
 * - `scripts/portable/jz-harness.png`: the 256 px Kylin portable launcher icon,
 *   rendered with the same Sharp parameters as `prepareLinuxPackageIcons`.
 * - `installer/assets/{brand,brand-2x,brand-dark,brand-dark-2x,uninstaller-sidebar}.png`:
 *   Windows NSIS installer and uninstaller artwork using the same rounded icon.
 * - `renderer/assets/welcome-brand.svg`: desktop welcome screen brand mark
 *   embedding the rounded icon.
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

/** Default square brand source in the parent workspace (transparent RGBA). */
export const DEFAULT_SQUARE_SOURCE = fileURLToPath(new URL('../../../../Logo/avic-logo-pure-hd.png', import.meta.url))

/** Default horizontal brand source in the parent workspace. */
export const DEFAULT_HORIZONTAL_SOURCE = fileURLToPath(new URL('../../../../Logo/avic-airborne-logo-horizontal-hd.png', import.meta.url))

/** Edge of the committed square application master, in pixels. */
export const APPLICATION_ICON_EDGE = 1024

/** Rounded badge corner radius relative to the square canvas edge (`224px` at `1024px`). */
export const APPLICATION_ICON_CORNER_RADIUS_RATIO = 224 / 1024

/** Brand mark scale inside the rounded white badge (leaves ~14% breathing room per side). */
export const APPLICATION_ICON_MARK_SCALE = 0.72

/** Subtle neutral outline on the rounded white badge so it stays defined on light taskbars. */
const APPLICATION_ICON_BORDER_COLOR = '#E2E8F0'
const APPLICATION_ICON_BORDER_RATIO = 10 / 1024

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

/** Committed Windows NSIS installer and uninstaller brand assets. */
export const INSTALLER_ASSET_SPECS = [
  { file: 'brand.png', width: 600, height: 196, iconEdge: 128 },
  { file: 'brand-2x.png', width: 1200, height: 392, iconEdge: 256 },
  { file: 'brand-dark.png', width: 600, height: 196, iconEdge: 128 },
  { file: 'brand-dark-2x.png', width: 1200, height: 392, iconEdge: 256 },
  { file: 'uninstaller-sidebar.png', width: 164, height: 314, iconEdge: 96 },
] as const

/** Directory holding the committed Windows installer PNGs. */
export const INSTALLER_ASSETS_DIR = fileURLToPath(new URL('../installer/assets', import.meta.url))

/** Committed desktop welcome screen brand artwork. */
export const WELCOME_BRAND_OUTPUT = fileURLToPath(new URL('../renderer/assets/welcome-brand.svg', import.meta.url))

/** Edge of the raster icon embedded in `welcome-brand.svg`. */
const WELCOME_BRAND_RASTER_EDGE = 256

function roundedBadgeSvg(edge: number): Buffer {
  const radius = Math.round(edge * APPLICATION_ICON_CORNER_RADIUS_RATIO)
  const strokeWidth = Math.max(1, Math.round(edge * APPLICATION_ICON_BORDER_RATIO))
  const inset = strokeWidth / 2
  const innerSize = edge - strokeWidth
  const innerRadius = Math.max(1, radius - inset)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${String(edge)}" height="${String(edge)}" viewBox="0 0 ${String(edge)} ${String(edge)}">`
    + `<rect x="${String(inset)}" y="${String(inset)}" width="${String(innerSize)}" height="${String(innerSize)}"`
    + ` rx="${String(innerRadius)}" ry="${String(innerRadius)}" fill="#FFFFFF"`
    + ` stroke="${APPLICATION_ICON_BORDER_COLOR}" stroke-width="${String(strokeWidth)}"/>`
    + '</svg>'
  return Buffer.from(svg, 'utf8')
}

function roundedMaskSvg(edge: number): Buffer {
  const radius = Math.round(edge * APPLICATION_ICON_CORNER_RADIUS_RATIO)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${String(edge)}" height="${String(edge)}" viewBox="0 0 ${String(edge)} ${String(edge)}">`
    + `<rect x="0" y="0" width="${String(edge)}" height="${String(edge)}" rx="${String(radius)}" ry="${String(radius)}" fill="#FFFFFF"/>`
    + '</svg>'
  return Buffer.from(svg, 'utf8')
}

/**
 * Render the square application master: a rounded white badge with transparent
 * corners and a subtle border, carrying the brand mark centered and scaled down
 * to {@link APPLICATION_ICON_MARK_SCALE} so taskbar and start-menu icons look
 * crisp and balanced instead of clipped square tiles.
 * @param source - Square brand source PNG (any resolution, transparent or white-backed).
 * @param edge - Output canvas edge in pixels.
 * @returns the RGBA PNG bytes.
 */
export async function renderApplicationIconMaster(source: Buffer, edge = APPLICATION_ICON_EDGE): Promise<Buffer> {
  const markEdge = Math.max(1, Math.round(edge * APPLICATION_ICON_MARK_SCALE))
  const offset = Math.round((edge - markEdge) / 2)
  const { hasAlpha } = await sharp(source).metadata()
  const markBackground = hasAlpha
    ? { r: 0, g: 0, b: 0, alpha: 0 }
    : { r: 255, g: 255, b: 255, alpha: 1 }
  const resizedMark = sharp(source).resize(markEdge, markEdge, {
    // `contain` preserves the artwork's aspect ratio instead of stretching it.
    fit: 'contain',
    background: markBackground,
    kernel: 'lanczos3',
  })
  const markBuffer = await (hasAlpha ? resizedMark : resizedMark.ensureAlpha())
    .png()
    .toBuffer()

  const badge = await sharp(roundedBadgeSvg(edge))
    .composite([{ input: markBuffer, left: offset, top: offset }])
    .png()
    .toBuffer()

  // Apply an exact rounded-rect alpha mask so the four outer corners remain
  // cleanly transparent even if an opaque source is ever passed in.
  return sharp(badge)
    .composite([{ input: roundedMaskSvg(edge), blend: 'dest-in' }])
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

/**
 * Render a transparent installer/uninstaller PNG canvas with the rounded
 * application icon centered inside it.
 * @param master - 1024 px square application master PNG bytes.
 * @param width - Output canvas width in pixels.
 * @param height - Output canvas height in pixels.
 * @param iconEdge - Square edge of the centered icon in pixels.
 * @returns the RGBA PNG bytes.
 */
export async function renderInstallerBrandAsset(
  master: Buffer,
  width: number,
  height: number,
  iconEdge: number,
): Promise<Buffer> {
  const icon = await sharp(master)
    .resize(iconEdge, iconEdge, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
      kernel: 'lanczos3',
    })
    .png()
    .toBuffer()
  const left = Math.round((width - iconEdge) / 2)
  const top = Math.round((height - iconEdge) / 2)
  return sharp({
    create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite([{ input: icon, left, top }])
    .png({ compressionLevel: 9 })
    .toBuffer()
}

/**
 * Render `renderer/assets/welcome-brand.svg` embedding the rounded brand icon.
 * @param master - 1024 px square application master PNG bytes.
 * @returns the SVG document text.
 */
export async function renderWelcomeBrandSvg(master: Buffer): Promise<string> {
  const raster = await sharp(master)
    .resize(WELCOME_BRAND_RASTER_EDGE, WELCOME_BRAND_RASTER_EDGE, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
      kernel: 'lanczos3',
    })
    .png({ compressionLevel: 9 })
    .toBuffer()
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${String(APPLICATION_ICON_EDGE)}" height="${String(APPLICATION_ICON_EDGE)}"`
    + ` viewBox="0 0 ${String(APPLICATION_ICON_EDGE)} ${String(APPLICATION_ICON_EDGE)}" fill="none">`
    + `<image href="data:image/png;base64,${raster.toString('base64')}"`
    + ` x="0" y="0" width="${String(APPLICATION_ICON_EDGE)}" height="${String(APPLICATION_ICON_EDGE)}"/>`
    + '</svg>\n'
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
  for (const spec of INSTALLER_ASSET_SPECS) {
    const asset = await renderInstallerBrandAsset(master, spec.width, spec.height, spec.iconEdge)
    await writeFile(resolve(INSTALLER_ASSETS_DIR, spec.file), asset)
  }
  await writeFile(WELCOME_BRAND_OUTPUT, await renderWelcomeBrandSvg(master), 'utf8')
  const { width, height } = await sharp(master).metadata()
  console.info(
    `brand icons: wrote ${APPLICATION_ICON_OUTPUTS.join(', ')} (${String(width)}x${String(height)}), `
    + `${TRAY_ICON_PATHS.output}, ${PORTABLE_ICON_OUTPUT}, `
    + `${String(INSTALLER_ASSET_SPECS.length)} installer assets, and ${WELCOME_BRAND_OUTPUT}`,
  )
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) await main()
