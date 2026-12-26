/**
 * Enterprise authentication screens mounted inside the shared workspace overlay:
 * the aviation controlled-style canvas (LGN-01) with a right-floating light card.
 * The confidentiality banner (SEC-01) appears only on the main app after sign-in.
 */
import { useCallback, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type {
  EnterpriseAccountView, EnterpriseChangePasswordInput, EnterpriseCompanyOption, EnterpriseSignInAttemptId, EnterpriseSignInInput,
} from '@deepseek-ai/dsh-identity-enterprise/types'
import { enterpriseAttemptBusy, enterpriseAttemptMessage } from './onboarding-state.ts'
import { OnboardingSurface } from './OnboardingSurface.tsx'
import type { AccountKey } from './locales.ts'
import logo from './assets/enterprise-login-logo.png'
import css from './EnterpriseLogin.module.css'

/** Credentials and commands accepted by the enterprise login overlay. */
export interface EnterpriseLoginProps {
  view: EnterpriseAccountView | undefined
  t: (key: AccountKey) => string
  start: (input: EnterpriseSignInInput) => Promise<EnterpriseAccountView>
  changePassword: (input: EnterpriseChangePasswordInput) => Promise<EnterpriseAccountView>
  retryStartupRefresh: () => Promise<EnterpriseAccountView>
  cancel: (id: EnterpriseSignInAttemptId) => Promise<EnterpriseAccountView>
  /** Reload the public company options when the selector opens without any. */
  refreshCompanies: () => Promise<EnterpriseAccountView>
}

type Translate = EnterpriseLoginProps['t']

/** Built-in administrator account name that signs in without choosing a company. */
const ADMIN_USERNAME = 'admin'

const noCompanies: readonly EnterpriseCompanyOption[] = []

/** Eye glyph for the password visibility toggle; struck through while the value is hidden. */
function EyeIcon({ hidden }: { hidden: boolean }) {
  return <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
    <path d="M8 3.5C4.6 3.5 2 6.2 1 8c1 1.8 3.6 4.5 7 4.5s6-2.7 7-4.5c-1-1.8-3.6-4.5-7-4.5Z" fill="none" stroke="currentColor" strokeWidth="1.2" />
    <circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.2" />
    {hidden && <path d="M2.5 13.5 13.5 2.5" stroke="currentColor" strokeWidth="1.2" />}
  </svg>
}

/** One labelled field of the login card. */
function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className={css.field}>
    <span className={css.fieldLabel}>{label}</span>
    {children}
  </label>
}

/** Password input with an inline show/hide toggle that never submits the form. */
function PasswordInput({ value, onChange, autoComplete, disabled, invalid, t }: {
  value: string
  onChange: (value: string) => void
  autoComplete: string
  disabled: boolean
  invalid?: boolean
  t: Translate
}) {
  const [visible, setVisible] = useState(false)
  return <span className={css.passwordBox}>
    <input className={css.input} type={visible ? 'text' : 'password'} value={value}
      onChange={(event) => { onChange(event.currentTarget.value) }}
      placeholder={t('enterprisePasswordPlaceholder')} autoComplete={autoComplete} disabled={disabled}
      aria-invalid={invalid} spellCheck={false} />
    <button type="button" className={css.reveal} aria-pressed={visible}
      aria-label={t(visible ? 'enterpriseHidePassword' : 'enterpriseShowPassword')}
      onClick={() => { setVisible(shown => !shown) }}>
      <EyeIcon hidden={!visible} />
    </button>
  </span>
}

/** Chevron glyph for the company selector; points up while the list is open. */
function ChevronIcon({ open }: { open: boolean }) {
  return <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
    <path d={open ? 'M4 10l4-4 4 4' : 'M4 6l4 4 4-4'} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
}

/**
 * Searchable company combobox (LGN-02). It shows only plain company names, starts
 * empty, and becomes disabled for the built-in administrator account.
 */
function CompanySelect({ companies, value, onChange, onOpen, loading, exempt, disabled, t }: {
  companies: readonly EnterpriseCompanyOption[]
  value: string
  onChange: (companyId: string) => void
  onOpen: () => void
  loading: boolean
  exempt: boolean
  disabled: boolean
  t: Translate
}) {
  const inputId = useId()
  const listId = useId()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const locked = disabled || exempt
  const expanded = open && !locked
  const selected = companies.find(company => company.id === value)
  const keyword = query.trim().toLocaleLowerCase()
  const matches = keyword === '' ? companies : companies.filter(company => company.name.toLocaleLowerCase().includes(keyword))
  const show = (): void => {
    if (locked || open) return
    setQuery('')
    setActive(0)
    setOpen(true)
    onOpen()
  }
  const choose = (company: EnterpriseCompanyOption): void => {
    onChange(company.id)
    setQuery('')
    setOpen(false)
  }
  const placeholder = exempt
    ? t('enterpriseCompanyAdminExempt')
    : expanded ? selected?.name ?? t('enterpriseCompanySearch') : t('enterpriseCompanyPlaceholder')
  const optionId = (index: number): string => `${listId}-${index}`

  return <div className={css.field}>
    <label className={css.fieldLabel} htmlFor={inputId}>{t('enterpriseCompanyLabel')}</label>
    <div className={css.combo}>
      <input id={inputId} className={`${css.input} ${css.comboInput}`} role="combobox"
        aria-expanded={expanded} aria-controls={listId} aria-autocomplete="list"
        aria-activedescendant={expanded && matches.length > 0 ? optionId(Math.min(active, matches.length - 1)) : undefined}
        value={exempt ? '' : expanded ? query : selected?.name ?? ''}
        placeholder={placeholder} disabled={locked} autoComplete="off" spellCheck={false}
        onFocus={show} onClick={show} onBlur={() => { setOpen(false) }}
        onChange={(event) => {
          setQuery(event.currentTarget.value)
          setActive(0)
          if (!open) { setOpen(true); onOpen() }
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            if (!expanded) { show(); return }
            const step = event.key === 'ArrowDown' ? 1 : -1
            setActive(index => matches.length === 0 ? 0 : (Math.min(index, matches.length - 1) + step + matches.length) % matches.length)
          } else if (event.key === 'Enter' && expanded) {
            event.preventDefault()
            const company = matches[Math.min(active, matches.length - 1)]
            if (company !== undefined) choose(company)
          } else if (event.key === 'Escape' && expanded) {
            event.preventDefault()
            event.stopPropagation()
            setOpen(false)
          }
        }} />
      {value !== '' && !locked &&
        <button type="button" className={css.comboClear} aria-label={t('enterpriseCompanyClear')}
          onMouseDown={(event) => { event.preventDefault() }}
          onClick={() => { onChange(''); setQuery('') }}>×</button>}
      <span className={css.comboChevron} aria-hidden="true"><ChevronIcon open={expanded} /></span>
      {expanded && <ul id={listId} className={css.listbox} role="listbox" aria-label={t('enterpriseCompanyLabel')}>
        {matches.map((company, index) => <li key={company.id} id={optionId(index)} role="option"
          className={index === Math.min(active, matches.length - 1) ? `${css.option} ${css.optionActive}` : css.option}
          aria-selected={company.id === value}
          onMouseDown={(event) => { event.preventDefault() }}
          onMouseEnter={() => { setActive(index) }}
          onClick={() => { choose(company) }}>{company.name}</li>)}
        {matches.length === 0 && <li className={css.optionEmpty} role="presentation">
          {loading
            ? t('enterpriseCompanyLoading')
            : companies.length === 0 ? t('enterpriseCompanyUnconfigured') : t('enterpriseCompanyEmpty')}
        </li>}
      </ul>}
    </div>
  </div>
}

/** Brand header: AVIC emblem, product name, controlled badge and the platform subtitle. */
function BrandHeader({ t }: { t: Translate }) {
  return <header className={css.brand}>
    <div className={css.brandRow}>
      <img className={css.brandLogo} src={logo} alt="" width={30} height={30} draggable={false} />
      <span className={css.brandName}>{t('enterpriseBrandName')}</span>
      <span className={css.badge}>{t('enterpriseControlledBadge')}</span>
    </div>
    <p className={css.subtitle}>{t('enterpriseBrandSubtitle')}</p>
  </header>
}

function CredentialsForm({ view, t, start, changePassword, retryStartupRefresh, cancel, refreshCompanies }: EnterpriseLoginProps) {
  const heading = useId()
  const changing = view?.status === 'password-change-required'
  const [username, setUsername] = useState('')
  const [companyId, setCompanyId] = useState('')
  const [loadingCompanies, setLoadingCompanies] = useState(false)
  const companies = view?.companies ?? noCompanies
  const adminExempt = username.trim() === ADMIN_USERNAME
  const changeUsername = (next: string): void => {
    setUsername(next)
    // The administrator signs in without a company: drop any earlier choice.
    if (next.trim() === ADMIN_USERNAME) setCompanyId('')
  }
  const loadCompanies = useCallback((): void => {
    if (companies.length > 0 || loadingCompanies) return
    setLoadingCompanies(true)
    void refreshCompanies().catch(() => { /* The selector keeps its empty state; reopening retries. */ })
      .finally(() => { setLoadingCompanies(false) })
  }, [companies.length, loadingCompanies, refreshCompanies])
  const [password, setPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [transportFailed, setTransportFailed] = useState(false)
  const request = useRef(false)
  const busy = submitting || enterpriseAttemptBusy(view?.attempt)
  const matches = newPassword === confirmation
  const valid = password !== '' && (changing ? newPassword !== '' && matches : username.trim() !== '')
  const message = transportFailed ? t('failed') : enterpriseAttemptMessage(view?.attempt, t)
  const send = async (operation: () => Promise<EnterpriseAccountView>) => {
    if (request.current) return
    request.current = true
    setSubmitting(true)
    setTransportFailed(false)
    try {
      const result = await operation()
      if (result.status === 'signed-in' || result.status !== view?.status) {
        setPassword('')
        setNewPassword('')
        setConfirmation('')
      }
    } catch {
      setTransportFailed(true)
    } finally {
      request.current = false
      setSubmitting(false)
    }
  }

  return <section className={css.card} role="dialog" aria-modal="true" aria-labelledby={heading}>
    <BrandHeader t={t} />
    <h2 id={heading} className={css.heading}>{t(changing ? 'enterpriseChangeTitle' : 'enterpriseLoginTitle')}</h2>
    {changing && <p className={css.changeNotice}>
      {view.passwordChangeReason === 'expired' ? t('enterpriseChangeExpiredNotice') : t('enterpriseChangeInitialNotice')}
    </p>}
    {(message !== undefined || view?.canRetryStartupRefresh === true) &&
      <p className={css.notice} role="alert">{message ?? t('enterpriseUnreachable')}</p>}
    {view?.canRetryStartupRefresh === true &&
      <button type="button" className={css.secondary} disabled={busy} onClick={() => { void send(retryStartupRefresh) }}>{t('platformRetry')}</button>}
    <form className={css.form} aria-busy={busy} onSubmit={(event) => {
      event.preventDefault()
      if (!valid || busy) return
      const selectedCompanyId = adminExempt ? '' : companyId
      void send(() => changing
        ? changePassword({ oldPassword: password, newPassword })
        : start({ username: username.trim(), password, ...(selectedCompanyId === '' ? {} : { companyId: selectedCompanyId }) }))
    }}>
      {!changing && <Field label={t('enterpriseUsername')}>
        <input className={css.input} value={username} onChange={(event) => { changeUsername(event.currentTarget.value) }}
          placeholder={t('enterpriseUsernamePlaceholder')} autoComplete="username" disabled={busy} spellCheck={false} />
      </Field>}
      <Field label={t(changing ? 'enterpriseOldPassword' : 'enterprisePassword')}>
        <PasswordInput value={password} onChange={setPassword} autoComplete="current-password" disabled={busy} t={t} />
      </Field>
      {!changing && <CompanySelect companies={companies} value={adminExempt ? '' : companyId} onChange={setCompanyId}
        onOpen={loadCompanies} loading={loadingCompanies} exempt={adminExempt} disabled={busy} t={t} />}
      {changing && <>
        <Field label={t('enterpriseNewPassword')}>
          <PasswordInput value={newPassword} onChange={setNewPassword} autoComplete="new-password" disabled={busy} t={t} />
        </Field>
        <Field label={t('enterpriseConfirmPassword')}>
          <PasswordInput value={confirmation} onChange={setConfirmation} autoComplete="new-password" disabled={busy}
            invalid={confirmation !== '' && !matches} t={t} />
        </Field>
        {confirmation !== '' && !matches && <p className={css.notice}>{t('enterprisePasswordMismatch')}</p>}
      </>}
      <button type="submit" className={css.primary} disabled={!valid || busy}>
        {t(changing ? submitting ? 'enterpriseChanging' : 'enterpriseChange' : busy ? 'enterpriseSigningIn' : 'signIn')}
      </button>
    </form>
    {changing && view.attempt !== null && <button type="button" className={css.secondary} onClick={() => {
      const id = view.attempt?.attemptId
      if (id !== undefined) void cancel(id).catch(() => { setTransportFailed(true) })
    }}>{t('cancel')}</button>}
    <p className={css.footnote}>{t('enterpriseContactAdmin')}</p>
  </section>
}

/**
 * Block workspace interaction until the enterprise account finishes authentication.
 * @param props - authoritative view, credential operations and current locale.
 * @returns the portaled loading or authentication screen, or null after sign-in.
 */
export function EnterpriseLoginOverlay(props: EnterpriseLoginProps) {
  const { view, t } = props
  if (view?.status === 'signed-in') return null
  return <OnboardingSurface variant="enterprise-login">
    {view === undefined
      ? <div className={css.card}><BrandHeader t={t} /><p className={css.loading} role="status">{t('loading')}</p></div>
      : <CredentialsForm key={view.status} {...props} />}
  </OnboardingSurface>
}
