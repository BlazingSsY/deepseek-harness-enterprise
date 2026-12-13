/**
 * Enterprise authentication screens mounted inside the shared workspace overlay:
 * the aviation controlled-style canvas (LGN-01) with a right-floating light card,
 * and the non-dismissible confidentiality banner (SEC-01) above it.
 */
import { useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { EnterpriseAccountView, EnterpriseChangePasswordInput, EnterpriseSignInAttemptId, EnterpriseSignInInput } from '@deepseek-ai/dsh-identity-enterprise/types'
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
}

type Translate = EnterpriseLoginProps['t']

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

/** Brand header: AVIC emblem, product name, controlled badge and the platform subtitle. */
function BrandHeader({ t }: { t: Translate }) {
  return <header className={css.brand}>
    <div className={css.brandRow}>
      <img className={css.brandLogo} src={logo} alt="" width={34} height={34} draggable={false} />
      <span className={css.brandName}>{t('enterpriseBrandName')}</span>
      <span className={css.badge}>{t('enterpriseControlledBadge')}</span>
    </div>
    <p className={css.subtitle}>{t('enterpriseBrandSubtitle')}</p>
  </header>
}

function CredentialsForm({ view, t, start, changePassword, retryStartupRefresh, cancel }: EnterpriseLoginProps) {
  const heading = useId()
  const changing = view?.status === 'password-change-required'
  const [username, setUsername] = useState('')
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
    {(message !== undefined || view?.canRetryStartupRefresh === true) &&
      <p className={css.notice} role="alert">{message ?? t('enterpriseUnreachable')}</p>}
    {view?.canRetryStartupRefresh === true &&
      <button type="button" className={css.secondary} disabled={busy} onClick={() => { void send(retryStartupRefresh) }}>{t('platformRetry')}</button>}
    <form className={css.form} aria-busy={busy} onSubmit={(event) => {
      event.preventDefault()
      if (!valid || busy) return
      void send(() => changing ? changePassword({ oldPassword: password, newPassword }) : start({ username: username.trim(), password }))
    }}>
      {!changing && <Field label={t('enterpriseUsername')}>
        <input className={css.input} value={username} onChange={(event) => { setUsername(event.currentTarget.value) }}
          placeholder={t('enterpriseUsernamePlaceholder')} autoComplete="username" disabled={busy} spellCheck={false} />
      </Field>}
      <Field label={t(changing ? 'enterpriseOldPassword' : 'enterprisePassword')}>
        <PasswordInput value={password} onChange={setPassword} autoComplete="current-password" disabled={busy} t={t} />
      </Field>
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

/** Non-dismissible confidentiality warning shown before sign-in. */
function ClassifiedBanner({ t }: { t: Translate }) {
  return <div className={css.classifiedBanner} role="note" data-classified-banner>
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path d="M8 1.2 14.6 13.6a.6.6 0 0 1-.53.88H1.93a.6.6 0 0 1-.53-.88Z" fill="currentColor" />
      <path d="M7.25 5.5h1.5v4.25h-1.5Zm0 5.5h1.5v1.5h-1.5Z" fill="#fff" />
    </svg>
    <span>{t('classifiedWarning')}</span>
  </div>
}

/**
 * Block workspace interaction until the enterprise account finishes authentication.
 * @param props - authoritative view, credential operations and current locale.
 * @returns the portaled loading or authentication screen, or null after sign-in.
 */
export function EnterpriseLoginOverlay(props: EnterpriseLoginProps) {
  const { view, t } = props
  if (view?.status === 'signed-in') return null
  return <OnboardingSurface variant="enterprise-login" banner={<ClassifiedBanner t={t} />}>
    {view === undefined
      ? <div className={css.card}><BrandHeader t={t} /><p className={css.loading} role="status">{t('loading')}</p></div>
      : <CredentialsForm key={view.status} {...props} />}
  </OnboardingSurface>
}
