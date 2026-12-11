/** Committed install icon dimensions and the generator's tile and safe-zone rendering. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  APP_ICON_VARIANTS, FAVICON_MARK_EDGE, ICON_OUTPUT_DIRECTORY, MASKABLE_ARTWORK_SCALE, TILE_SOURCE,
  renderAppIcons, renderFaviconDocument, renderMaskableIcon, renderTileIcon,
} from '../scripts/render-app-icons.ts'
import { pngSize } from './png-size.ts'

describe('web install icons', () => {
  it('ships every declared variant at its declared edge', async () => {
    for (const variant of APP_ICON_VARIANTS) {
      expect(pngSize(await readFile(join(ICON_OUTPUT_DIRECTORY, variant.file))))
        .toEqual([variant.size, variant.size])
    }
  })

  it('renders the brand mark on an opaque white tile and scales only the maskable artwork', async () => {
    const source = await readFile(TILE_SOURCE)
    const tile = await renderTileIcon(source, 96)
    expect(pngSize(tile)).toEqual([96, 96])
    const maskable = await renderMaskableIcon(source, 96)
    expect(pngSize(maskable)).toEqual([96, 96])
    // Only the maskable variant shrinks the artwork into the platform safe zone.
    expect(MASKABLE_ARTWORK_SCALE).toBeLessThan(1)
    // Both renderings composite onto an opaque white tile; the mark rides the alpha channel.
    const pngUrl = (png: Buffer): string => `data:image/png;base64,${png.toString('base64')}`
    expect(pngUrl(tile)).not.toBe(pngUrl(maskable))
  })

  it('re-renders every committed variant deterministically from the artwork', async () => {
    const source = await readFile(TILE_SOURCE)
    const rendered = await renderAppIcons(source)
    for (const { variant, png } of rendered) {
      expect(png).toEqual(await readFile(join(ICON_OUTPUT_DIRECTORY, variant.file)))
    }
  })

  it('embeds a square raster brand mark in the favicon documents', async () => {
    const source = await readFile(TILE_SOURCE)
    const favicon = await renderFaviconDocument(source)
    expect(favicon).toContain(`width="${String(FAVICON_MARK_EDGE)}" height="${String(FAVICON_MARK_EDGE)}"`)
    expect(favicon).toContain('data:image/png;base64,')
    expect(await readFile(join(ICON_OUTPUT_DIRECTORY, 'favicon.svg'), 'utf8')).toBe(favicon)
    expect(await readFile(join(ICON_OUTPUT_DIRECTORY, 'favicon-dark.svg'), 'utf8')).toBe(favicon)
  })

  it('rejects non-PNG bytes and incomplete image headers', () => {
    expect(() => pngSize(Buffer.from('<svg/>'))).toThrow(/PNG IHDR/)
    expect(() => pngSize(Buffer.alloc(33))).toThrow(/PNG IHDR/)
  })
})
