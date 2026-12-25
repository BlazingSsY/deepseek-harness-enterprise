import type { ReactElement } from 'react'

/** Props for {@link siteGlyph}: the destination plus the shared icon sizing seat. */
interface SiteGlyphProps {
  /** The link destination; external destinations use the neutral built-in glyph. */
  href: string | undefined
  /** Square edge in px. */
  size: number
  /** Layout class applied by the shared icon seat. */
  className?: string | undefined
}

/**
 * Resolve an optional site mark for an external destination.
 * @param _props - The destination and the icon sizing seat.
 * @returns Always undefined so LinkIcon renders its built-in neutral globe glyph.
 */
export function siteGlyph(_props: SiteGlyphProps): ReactElement | undefined {
  return undefined
}
