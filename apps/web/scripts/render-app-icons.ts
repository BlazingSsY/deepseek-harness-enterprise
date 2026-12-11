/**
 * Render the install icons of the Web application from the official
 * application artwork.
 *
 * A browser installs a Web App only with a raster 192px and a 512px icon, masks
 * the icon it puts on the home screen, and has no manifest support for iOS,
 * which reads `apple-touch-icon` instead. This script derives every committed
 * PNG under `public/` from the square application master
 * (`apps/desktop/resources/icon.png`, the artwork the desktop application
 * ships): the plain variants composite the 机载 brand mark
 * aspect-preserving (`contain`) onto an opaque white tile, and the maskable
 * variant additionally scales the mark into the safe zone a platform mask may
 * crop. The favicons (`public/favicon.svg` / `public/favicon-dark.svg`) embed
 * a rasterized brand mark, keeping their long-standing file names so every
 * consumer that serves those paths keeps working.
 *
 * The committed PNGs and favicons are the output; rerun
 * `pnpm --filter @deepseek-ai/dsh-web-frontend run render:app-icons` after the
 * application artwork changes.
 * @module render-app-icons
 */

import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import sharp from 'sharp'

/** Square application master owned by the desktop application. */
export const TILE_SOURCE = fileURLToPath(new URL('../../desktop/resources/icon.png', import.meta.url))

/** Directory the generated PNGs are committed to. */
export const ICON_OUTPUT_DIRECTORY = fileURLToPath(new URL('../public/', import.meta.url))

/**
 * Fraction of a maskable icon's edge the artwork keeps: a platform mask may
 * crop the border outside the central circle. The brand mark's ink reaches the
 * corners of its square (half-diagonal ≈ 0.707 of the edge), so this scale
 * keeps it inside the safe circle; `pwa-manifest.e2e.ts` checks the committed
 * artwork against that circle.
 */
export const MASKABLE_ARTWORK_SCALE = 0.56

/** Radius a platform mask is guaranteed to show, as a fraction of the icon edge. */
export const MASKABLE_SAFE_RADIUS_RATIO = 0.4

/** Edge of the raster brand mark embedded in the SVG favicons, in pixels. */
export const FAVICON_MARK_EDGE = 128

/** One committed install icon: the manifest or link member it serves and its edge in pixels. */
export interface AppIconVariant {
  /** File name inside `public/`. */
  readonly file: string
  /** Square edge in pixels. */
  readonly size: number
  /** Which rendering the platform receives. */
  readonly kind: 'tile' | 'maskable'
}

/**
 * Install icons the Web application ships. Chrome requires the 192px and 512px
 * raster pair to offer installation, prefers a maskable icon for the home
 * screen, and iOS reads the touch icon alone.
 */
export const APP_ICON_VARIANTS: readonly AppIconVariant[] = [
  { file: 'icon-192.png', size: 192, kind: 'tile' },
  { file: 'icon-512.png', size: 512, kind: 'tile' },
  { file: 'icon-maskable-512.png', size: 512, kind: 'maskable' },
  { file: 'apple-touch-icon.png', size: 180, kind: 'tile' },
]

/** PNG rendering options shared by every committed raster. */
const PNG_OPTIONS = { compressionLevel: 9 } as const

/**
 * Composite the brand mark onto an opaque white tile.
 * @param source - Square brand artwork (any resolution; the alpha channel carries the mark).
 * @param size - Square edge in pixels.
 * @param scale - Fraction of the edge the mark keeps (1 fills the tile edge to edge).
 * @returns the PNG bytes.
 */
async function compositeOnWhite(source: Buffer, size: number, scale: number): Promise<Buffer> {
  // Downsample from the high-resolution source at the exact mark extent;
  // `contain` keeps the mark's aspect ratio on the square canvas.
  const mark = await sharp(source)
    .resize(Math.round(size * scale), Math.round(size * scale), {
      fit: 'contain',
      background: { r: 255, g: 255, b: 255, alpha: 0 },
      kernel: 'lanczos3',
    })
    .png()
    .toBuffer()
  return sharp({
    create: { width: size, height: size, channels: 4, background: '#FFFFFF' },
  })
    .composite([{ input: mark }])
    .png(PNG_OPTIONS)
    .toBuffer()
}

/**
 * Render one plain install icon: the mark fills the white tile edge to edge.
 * @param source - Square brand artwork.
 * @param size - Square edge in pixels.
 * @returns the PNG bytes.
 */
export async function renderTileIcon(source: Buffer, size: number): Promise<Buffer> {
  return compositeOnWhite(source, size, 1)
}

/**
 * Render one maskable install icon: the mark scales into the safe zone a
 * platform mask may crop, on the same opaque white tile.
 * @param source - Square brand artwork.
 * @param size - Square edge in pixels.
 * @returns the PNG bytes.
 */
export async function renderMaskableIcon(source: Buffer, size: number): Promise<Buffer> {
  return compositeOnWhite(source, size, MASKABLE_ARTWORK_SCALE)
}

/**
 * Render the favicon document: an SVG wrapper embedding the raster brand mark,
 * so the long-standing `favicon.svg` / `favicon-dark.svg` file names keep
 * serving the AVIC mark to browser tabs in both color schemes.
 * @param source - Square brand artwork.
 * @param edge - Edge of the embedded raster mark, in pixels.
 * @returns the SVG document text.
 */
export async function renderFaviconDocument(source: Buffer, edge = FAVICON_MARK_EDGE): Promise<string> {
  const mark = await sharp(source)
    .resize(edge, edge, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
      kernel: 'lanczos3',
    })
    .png(PNG_OPTIONS)
    .toBuffer()
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${String(edge)}" height="${String(edge)}"`
    + ` viewBox="0 0 ${String(edge)} ${String(edge)}" fill="none">`
    + `<image href="data:image/png;base64,${mark.toString('base64')}"`
    + ` x="0" y="0" width="${String(edge)}" height="${String(edge)}"/>`
    + '</svg>'
}

/**
 * Render every install icon from the application artwork.
 * @param source - Square application master PNG.
 * @returns one PNG per {@link APP_ICON_VARIANTS} entry, in declaration order.
 */
export async function renderAppIcons(source: Buffer): Promise<readonly { variant: AppIconVariant; png: Buffer }[]> {
  return Promise.all(APP_ICON_VARIANTS.map(async variant => ({
    variant,
    png: await (variant.kind === 'tile'
      ? renderTileIcon(source, variant.size)
      : variant.kind === 'maskable'
        ? renderMaskableIcon(source, variant.size)
        : assertNever(variant.kind)),
  })))
}

async function main(): Promise<void> {
  const source = await readFile(TILE_SOURCE)
  const icons = await renderAppIcons(source)
  await Promise.all(icons.map(async ({ variant, png }) => {
    await writeFile(resolve(ICON_OUTPUT_DIRECTORY, variant.file), png)
  }))
  const favicon = await renderFaviconDocument(source)
  await writeFile(resolve(ICON_OUTPUT_DIRECTORY, 'favicon.svg'), favicon)
  await writeFile(resolve(ICON_OUTPUT_DIRECTORY, 'favicon-dark.svg'), favicon)
  console.info(`app icons: wrote ${icons.map(icon => icon.variant.file).join(', ')} and favicon.svg/favicon-dark.svg to ${ICON_OUTPUT_DIRECTORY}`)
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) await main()
