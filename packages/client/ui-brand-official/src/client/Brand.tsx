import type { SidebarBrandMarkOwnerProps, SidebarBrandNameOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import css from './Brand.module.css'
import avicLogo from './assets/avic-logo.png'

/** Presentation of the official brand mark, shared by every host surface. */
interface OfficialBrandMarkProps extends SidebarBrandMarkOwnerProps {
  /** Host class preserving the surrounding mark geometry. */
  className?: string | undefined
}

/**
 * Render the official AVIC square emblem at the requested size. Every host
 * surface shows the pure icon without a wordmark, so the expanded sidebar
 * pairs the emblem with the product title while the collapsed rail and the
 * conversation hero show it alone.
 * @param props - Host-supplied mark presentation.
 * @returns the official brand mark.
 */
export function OfficialBrandMark({ size, className }: OfficialBrandMarkProps) {
  const classes = className === undefined ? css.mark : `${css.mark} ${className}`
  return <img src={avicLogo} alt="" width={size} height={size} className={classes} draggable={false} />
}

/**
 * Render the official brand name right of the sidebar's brand mark, so
 * official and local builds share one `[mark] [title]` row. The sidebar
 * shell owns the spacing and title typography; this occupant only supplies
 * the localized product title as plain text.
 * @param props - Host-supplied localized product title.
 * @returns the product title text, or nothing when the host supplies none.
 */
export function OfficialBrandName({ title }: SidebarBrandNameOwnerProps) {
  return title === undefined ? null : <>{title}</>
}
