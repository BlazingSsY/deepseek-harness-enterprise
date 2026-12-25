/** Installed release version in General Settings (public nightly channel unlock removed for enterprise builds). */
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { DesktopChannelSource } from './desktop-channel-source.ts'
import css from './CurrentVersionRow.module.css'

/** Channel observation kept optional for slot compatibility in Web and Desktop builds. */
export interface CurrentVersionRowInjected {
  hooks: { channel: DesktopChannelSource['store'] }
  unlock?: () => Promise<void>
}

/** Props for CurrentVersionRow in Web and Desktop. */
export type CurrentVersionRowProps =
  PropsRuntime<'settings.general.group.updates.item'> &
  PropsLocale<'settings'> &
  InjectFace<CurrentVersionRowInjected>

/**
 * Render the version embedded by the client build.
 * @param props - runtime share and localized copy.
 * @returns the current release label, or nothing when build metadata is absent.
 */
export function CurrentVersionRow({ t }: CurrentVersionRowProps) {
  const version = process.env.DSH_CLIENT_VERSION
  if (version === undefined) return null
  return (
    <div className={css.row}>
      {t('general.currentVersion', { version })}
    </div>
  )
}
