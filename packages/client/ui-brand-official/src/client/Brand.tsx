import type { SidebarBrandMarkOwnerProps, SidebarBrandNameOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import css from './Brand.module.css'
import avicAirborneLogo from './assets/avic-airborne-logo.png'
import avicLogo from './assets/avic-logo.png'

/**
 * Width/height ratio of the horizontal brand mark artwork. The expanded
 * sidebar requests the horizontal mark at 20px tall, which renders 65px wide.
 */
const HORIZONTAL_MARK_ASPECT = 310 / 96

/** Presentation of the official brand mark, shared by every host surface. */
interface OfficialBrandMarkProps extends SidebarBrandMarkOwnerProps {
  /** Host class preserving the surrounding mark geometry. */
  className?: string | undefined
}

/**
 * Render the official 机载 mark with the presentation requested
 * by its host surface: the horizontal logo left of the expanded sidebar
 * row's divider and title, or the square emblem everywhere else (the
 * collapsed rail and the conversation hero).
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
 * Render the official brand name right of the sidebar's hairline divider, so
 * official and local builds share one `[logo] | [title]` row. The sidebar
 * shell owns the divider and the title typography; this occupant only
 * supplies the localized product title as plain text.
 * @param props - Host-supplied localized product title.
 * @returns the product title text, or nothing when the host supplies none.
 */
export function OfficialBrandName({ title }: SidebarBrandNameOwnerProps) {
  return title === undefined ? null : <>{title}</>
}
