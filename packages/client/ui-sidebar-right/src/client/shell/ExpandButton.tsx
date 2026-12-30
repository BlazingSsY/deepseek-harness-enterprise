/**
 * The way into a hidden panel: one button in the frame's top-right trailing
 * seat, visible beside notifications while the on-screen Session's right
 * Sidebar is collapsed.
 *
 * On mobile devices, the disabled button stays mounted and hidden while the
 * panel is shown, preserving layout stability during the overlay slide.
 * Desktop devices collapse the button while the panel is shown so notifications
 * remain cleanly aligned at the top-right edge.
 *
 * The glyph is the left sidebar's collapse icon mirrored: the same affordance,
 * on the other edge.
 */
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { InjectFace, HostObservable, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ReactNode } from 'react'
import clsx from 'clsx'
import { Button, IconPanelLeftOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
// Type-only: the `useMobile` standard prop merge.
import type {} from '@deepseek-ai/dsh-client-ui-responsive/client'
import css from './ExpandButton.module.css'

/** Live right-Sidebar availability and expansion state for the on-screen Session. */
export interface ExpandButtonState {
  /** Whether a Session currently fills the main column and can expand the right Sidebar. */
  readonly available: boolean
  /** Whether the on-screen Session's right Sidebar is expanded. */
  readonly expanded: boolean
}

/** Host-injected shortcut catalog, live expansion state, and expand trigger. */
export interface ExpandButtonInjected {
  readonly hooks: {
    readonly shortcuts: HostObservable<readonly ShortcutCatalogEntry[]>
    readonly expandState: HostObservable<ExpandButtonState>
  }
  readonly expand: () => void
}

/** The button's props: the shell trailing seat, injected state/action, and copy. */
export type ExpandButtonProps =
  & PropsRuntime<'shell.trailing'>
  & PropsLocale<'sidebarRight'>
  & InjectFace<ExpandButtonInjected>

/** Opens a collapsed panel; when expanded, hides and disables on mobile devices and renders nothing on desktop devices. */
export function ExpandButton({ useExpandState, expand, t, useShortcuts, useMobile }: ExpandButtonProps): ReactNode {
  const shortcut = useShortcuts(entries => entries.find(entry => entry.id === 'sidebar.right.toggle'))
  const { available, expanded } = useExpandState(state => state)
  const mobile = useMobile()
  if (!available || (expanded && !mobile)) return null
  return (
    <Tooltip label={t('chrome.expand')} shortcutKeys={shortcut?.keys} side="bottom" align="end" portal delayMs={500} disabled={expanded}>
      <Button
        size="sm"
        className={clsx(css.button, expanded && css.expanded)}
        disabled={expanded}
        aria-label={t('chrome.expandAria')}
        aria-keyshortcuts={shortcut?.aria}
        data-sidebar-right-expand
        onClick={expand}
      >
        <IconPanelLeftOutlineRegular className={css.icon} />
      </Button>
    </Tooltip>
  )
}
