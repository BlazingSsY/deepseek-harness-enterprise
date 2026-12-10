/**
 * Language preference row registered into the General section item slot
 * (figma 501:30011 'Setting-Cell'): title + selector pill opening the locale
 * menu. Registered by this package — the locale feature owns its own
 * settings surface.
 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots'
import { AdminLockedBadge, IconChevronDownOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { createLanguageRowStore } from './settings-store.ts'
import css from './LanguageRow.module.css'

/** Empty subscription fallback when no lock snapshot is supplied (isolated tests). */
const NOOP_SUBSCRIBE = () => () => {}
const FALSE_SNAPSHOT = () => false

/** Injected business face: the preference write (t rides the standard locale seat). */
export interface LanguageRowInjected {
  /** Switch the active locale (a registered locale id). */
  setLocale: (id: string) => void
  /** Reactive lock state when system policy locks `locale.preference`. */
  locked?: ObservableSnapshot<boolean> | undefined
}

/** Full component props: runtime share + store share + locale seat + injected face. */
export type LanguageRowComponentProps =
  PropsRuntime<'settings.general.item'> & PropsStore<ReturnType<typeof createLanguageRowStore>>
  & PropsLocale<'settings.locale'> & LanguageRowInjected

/**
 * Render the Language row.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function LanguageRow({ t, setLocale, useStore, locked: lockedSource }: LanguageRowComponentProps) {
  const active = useStore(s => s.active)
  const options = useStore(s => s.options)
  const locked = useSyncExternalStore(
    lockedSource?.subscribe.bind(lockedSource) ?? NOOP_SUBSCRIBE,
    lockedSource?.getSnapshot.bind(lockedSource) ?? FALSE_SNAPSHOT,
    lockedSource?.getSnapshot.bind(lockedSource) ?? FALSE_SNAPSHOT,
  )
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (locked) setOpen(false)
  }, [locked])
  const activeLabel = options.find(o => o.id === active)?.label ?? active

  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.titleRow}>
          <div className={css.title}>{t('language.title')}</div>
          {locked ? <AdminLockedBadge label={t('settings.configuredByAdmin')} /> : null}
        </div>
      </div>
      <Menu
        open={open && !locked}
        onClose={() => { setOpen(false) }}
        items={options.map(o => ({ id: o.id, label: o.label }))}
        selectedId={active}
        onSelect={(id) => {
          setLocale(id)
          setOpen(false)
        }}
        align="end"
        portal
        anchor={(
          <button
            type="button"
            className={css.selector}
            disabled={locked}
            aria-haspopup="menu"
            aria-expanded={open && !locked}
            onClick={() => { setOpen(v => !v) }}
          >
            {activeLabel}
            <IconChevronDownOutlineRegular className={css.chevron} />
          </button>
        )}
      />
    </div>
  )
}
