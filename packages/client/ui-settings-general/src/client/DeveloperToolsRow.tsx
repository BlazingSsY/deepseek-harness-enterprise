/** General Settings control for shared developer-tool visibility and previews. */
import { useCallback, useState, useSyncExternalStore } from 'react'
import { AdminLockedBadge, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './DeveloperToolsRow.module.css'

const NOOP_SUBSCRIBE = () => () => {}
const FALSE_SNAPSHOT = () => false

/** Accepted setting and ordered mutation supplied by the settings owner. */
export interface DeveloperToolsRowInjected {
  hooks: { developerTools: ObservableSnapshot<boolean> }
  setEnabled(enabled: boolean): Promise<void>
  /** Reactive lock state when system policy locks `ui-settings.enabled`. */
  locked?: ObservableSnapshot<boolean> | undefined
  /** Reactive localized refusal message when the latest write hit `settings/policy-locked`. */
  policyLockedError?: ObservableSnapshot<string | null> | undefined
}

/**
 * Render the developer-tool toggle.
 * @param props - accepted preference, writer and localized copy.
 * @returns the General Settings row.
 */
export function DeveloperToolsRow({ useDeveloperTools, setEnabled, t, locked: lockedSource, policyLockedError }:
  PropsRuntime<'settings.general.group.display.item'> & PropsLocale<'settings'> & InjectFace<DeveloperToolsRowInjected>) {
  const enabled = useDeveloperTools(value => value)
  const locked = useSyncExternalStore(
    lockedSource?.subscribe.bind(lockedSource) ?? NOOP_SUBSCRIBE,
    lockedSource?.getSnapshot.bind(lockedSource) ?? FALSE_SNAPSHOT,
    lockedSource?.getSnapshot.bind(lockedSource) ?? FALSE_SNAPSHOT,
  )
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<'generic' | 'policy-locked' | false>(false)
  const changeEnabled = useCallback((next: boolean): void => {
    setFailed(false)
    setBusy(true)
    void setEnabled(next)
      .catch(() => {
        const policyError = policyLockedError?.getSnapshot()
        setFailed(typeof policyError === 'string' && policyError.length > 0 ? 'policy-locked' : 'generic')
      })
      .finally(() => { setBusy(false) })
  }, [setEnabled, policyLockedError])
  return <div className={css.row}>
    <div>
      <div className={css.titleRow}>
        <div className={css.title}>{t('developerTools.title')}</div>
        {locked ? <AdminLockedBadge label={t('configuredByAdmin')} /> : null}
      </div>
      <div className={css.description}>{t('developerTools.description')}</div>
      {failed !== false && <div role="alert">{t(failed === 'policy-locked' ? 'policyLocked' : 'developerTools.error')}</div>}
    </div>
    <Switch checked={enabled} disabled={busy || locked} label={t('developerTools.title')}
      onChange={changeEnabled} />
  </div>
}
