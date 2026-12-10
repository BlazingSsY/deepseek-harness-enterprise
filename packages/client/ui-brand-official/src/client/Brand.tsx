import { FishLogo } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import css from './Brand.module.css'
import { OFFICIAL_BRAND_NAME } from './locales.ts'

/**
 * Render the official mark with the presentation requested by its host surface.
 * @param props - Host-supplied mark presentation.
 * @returns the official whale mark.
 */
export function OfficialBrandMark({ size }: SidebarBrandMarkOwnerProps) {
  return <FishLogo size={size} />
}

/**
 * Render the official brand name beside its independently slotted mark.
 * @returns the official wordmark label.
 */
export function OfficialBrandName() {
  return <span className={css.wordmark}>{OFFICIAL_BRAND_NAME}</span>
}
