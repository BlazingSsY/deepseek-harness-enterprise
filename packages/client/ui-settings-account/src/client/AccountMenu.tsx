/** Settings launcher and enterprise session-expiry handling. */
import { useEffect } from 'react'
import { Tooltip, IconSettingsOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { EnterpriseAccountSectionInjected } from './AccountSection.tsx'
import css from './AccountMenu.module.css'

/** Account launcher operations that follow the current Remote access grant. */
export interface AccountMenuInjected extends EnterpriseAccountSectionInjected {
  subscribeSessionExpired: (listener: () => void) => () => void
}

/** Settings launcher composed by the settings shell. */
export type AccountMenuProps = PropsRuntime<'settings.launcher'> & PropsLocale<'settings.account'> & InjectFace<AccountMenuInjected>

/**
 * Open Settings and dismiss it when the enterprise session ends.
 * @param props - sidebar geometry, settings navigation and account state.
 * @returns the Settings launcher.
 */
export function AccountMenu({
  wide, settingsShortcut, openSettings, closeSettings, settingsOpen, useAccount, subscribeSessionExpired, t,
}: AccountMenuProps) {
  const status = useAccount(snapshot => snapshot.view?.status)
  useEffect(() => {
    if (settingsOpen && status === 'signed-out') closeSettings?.()
  }, [closeSettings, settingsOpen, status])
  useEffect(() => settingsOpen ? subscribeSessionExpired(() => closeSettings?.()) : undefined,
    [closeSettings, settingsOpen, subscribeSessionExpired])
  return <div className={css.root}>
    <Tooltip disabled={settingsOpen} label={t('settings')} shortcutKeys={settingsShortcut?.keys} side="top" portal>
      <button type="button" className={css.trigger} data-collapsed={!wide} aria-label={t('settings')}
        aria-haspopup="dialog" aria-expanded={settingsOpen}
        aria-keyshortcuts={settingsShortcut?.aria} onClick={(event) => { event.currentTarget.focus(); openSettings() }}>
        <IconSettingsOutlineMedium size={20} />
        {wide && <span className={css.label}>{t('settings')}</span>}
      </button>
    </Tooltip>
  </div>
}
