/**
 * Sidebar trailing badge showing the count of installed plugins with available updates.
 * Renders a pure HTML `<span>` (no `<svg>`) so enterprise sidebar SVG overrides never affect it.
 */

import type { ReactNode } from 'react'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { UpdateCheckerState } from './update-checker.ts'
import css from './PluginsUpdateBadge.module.css'

/** Slot-injected face consumed by {@link PluginsUpdateBadge}. */
export interface PluginsUpdateBadgeFace {
  /** Reactive snapshot store for available installed plugin updates. */
  readonly hooks: { readonly updateChecker: ObservableSnapshot<UpdateCheckerState> }
}

/** Props assembled by the `sidebar.panellist.trailing` slot renderer. */
export type PluginsUpdateBadgeProps =
  PropsRuntime<'sidebar.panellist.trailing'>
  & PropsLocale<'pluginManager'>
  & InjectFace<PluginsUpdateBadgeFace>

/**
 * Render the restrained airborne-blue update count pill on the Plugins sidebar entry.
 * Returns `null` when no updates are available.
 * @param props - sidebar row state (`wide`, `active`), locale translator, and update checker hook.
 * @returns a pure HTML `<span>` pill or `null`.
 */
export function PluginsUpdateBadge({ wide, t, useUpdateChecker }: PluginsUpdateBadgeProps): ReactNode {
  const count = useUpdateChecker(state => state.updates.length)
  if (count <= 0) return null
  const label = t('updateBadgeAria', { count: String(count) })
  const display = count > 99 ? '99+' : String(count)
  return (
    <span
      className={wide ? css.badge : `${css.badge} ${css.compact}`}
      data-testid="plugins-update-badge"
      data-update-count={String(count)}
      aria-label={label}
      title={label}
    >
      {display}
    </span>
  )
}
