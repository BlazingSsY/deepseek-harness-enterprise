import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import css from './Brand.module.css'
import avicAirborneLogo from './assets/avic-airborne-logo.png'
import avicLogo from './assets/avic-logo.png'

/** Width/height ratio of the horizontal brand mark artwork. */
const HORIZONTAL_MARK_ASPECT = 310 / 96

/** Presentation of the official brand mark, shared by every host surface. */
interface OfficialBrandMarkProps extends SidebarBrandMarkOwnerProps {
  /** Host class preserving the surrounding mark geometry. */
  className?: string | undefined
}

/**
 * Render the official 机载 mark with the presentation requested
 * by its host surface: the horizontal combination wordmark for the expanded
 * sidebar brand row, or the square emblem everywhere else (the collapsed rail
 * and the conversation hero).
 * @param props - Host-supplied mark presentation.
 * @returns the official brand mark.
 */
export function OfficialBrandMark({ size, variant = 'square', className }: OfficialBrandMarkProps) {
  const classes = className === undefined ? css.mark : `${css.mark} ${className}`
  if (variant === 'horizontal') {
    return (
      <img
        src={avicAirborneLogo}
        alt=""
        width={Math.round(size * HORIZONTAL_MARK_ASPECT)}
        height={size}
        className={classes}
        draggable={false}
      />
    )
  }
  return <img src={avicLogo} alt="" width={size} height={size} className={classes} draggable={false} />
}

/**
 * Render the official brand name beside its independently slotted mark.
 * The horizontal mark artwork already carries the full brand wordmark, so the
 * expanded row renders no text beside it; the name stays available in the
 * accessible name of the product (window title, About panel) and for hosts
 * that request it separately.
 * @returns nothing — the mark carries the wordmark.
 */
export function OfficialBrandName() {
  return null
}
