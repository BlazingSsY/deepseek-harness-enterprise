import type { IconProps } from './icons/props.ts'
import { FISH_LOGO_PATH } from './FishLogo.tsx'

/** Display options for the neutral product wordmark. */
export interface BrandWordmarkProps extends IconProps {
  /** Whether to include the leading geometric emblem; defaults to true. */
  includeMark?: boolean | undefined
}

/**
 * Render the neutral geometric product wordmark.
 * @param props.size - height in px (default 24; width follows the selected artwork).
 * @param props.className - extra class for layout placement.
 * @param props.includeMark - whether to include the leading geometric emblem.
 * @returns the wordmark svg (aria-hidden decorative product art).
 */
export function BrandWordmark({ size = 24, className, includeMark = true }: BrandWordmarkProps) {
  const width = includeMark ? 182 : 156
  return (
    <svg
      width={(size * width) / 24}
      height={size}
      className={className}
      viewBox={includeMark ? '0 0 182 24' : '26 0 156 24'}
      fill="none"
      aria-hidden="true"
    >
      {includeMark ? <path d={FISH_LOGO_PATH} transform="translate(0 3.4)" fill="currentColor" /> : null}
      <path d="M36 7h8l4 5-4 5h-8l4-5z" fill="currentColor" />
      <path d="M54 7h14l4 5-4 5H54l4-5z" fill="currentColor" />
      <path d="M80 7h10l4 5-4 5H80l4-5z" fill="currentColor" />
      <path d="M102 7h18l4 5-4 5h-18l4-5z" fill="currentColor" />
      <rect x="132" y="5" width="44" height="14" rx="3" fill="currentColor" />
      <path d="M140 9h4v6h-4zM148 9h4v6h-4zM156 9h12v2.4h-12zM156 13h9v2.4h-9z" fill="var(--dsw-alias-label-primary-inverted)" />
    </svg>
  )
}
