/** Enterprise authentication screens mounted inside the shared workspace overlay. */
import { useId, useRef, useState } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import type { EnterpriseAccountView, EnterpriseChangePasswordInput, EnterpriseSignInAttemptId, EnterpriseSignInInput } from '@deepseek-ai/dsh-identity-enterprise/types'
import { enterpriseAttemptBusy, enterpriseAttemptMessage } from './onboarding-state.ts'
import { OnboardingSurface } from './OnboardingSurface.tsx'
import type { AccountKey } from './locales.ts'
import css from './OnboardingSurface.module.css'

/** Credentials and commands accepted by the enterprise login overlay. */
export interface EnterpriseLoginProps {
  view: EnterpriseAccountView | undefined
  t: (key: AccountKey) => string
  start: (input: EnterpriseSignInInput) => Promise<EnterpriseAccountView>
  changePassword: (input: EnterpriseChangePasswordInput) => Promise<EnterpriseAccountView>
  retryStartupRefresh: () => Promise<EnterpriseAccountView>
  cancel: (id: EnterpriseSignInAttemptId) => Promise<EnterpriseAccountView>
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

  return <section className={css.enterprisePanel} role="dialog" aria-modal="true" aria-labelledby={heading}>
    <h1 id={heading}>{t(changing ? 'enterpriseChangeTitle' : 'enterpriseLoginTitle')}</h1>
    {(message !== undefined || view?.canRetryStartupRefresh === true) &&
      <p className={css.enterpriseNotice} role="alert">{message ?? t('enterpriseUnreachable')}</p>}
    {view?.canRetryStartupRefresh === true &&
      <Button variant="outline" disabled={busy} onClick={() => { void send(retryStartupRefresh) }}>{t('platformRetry')}</Button>}
    <form className={css.enterpriseForm} aria-busy={busy} onSubmit={(event) => {
      event.preventDefault()
      if (!valid || busy) return
      void send(() => changing ? changePassword({ oldPassword: password, newPassword }) : start({ username: username.trim(), password }))
    }}>
      {!changing && <label>{t('enterpriseUsername')}
        <Input value={username} onChange={(event) => { setUsername(event.currentTarget.value) }}
          autoComplete="username" disabled={busy} />
      </label>}
      <label>{t(changing ? 'enterpriseOldPassword' : 'enterprisePassword')}
        <Input type="password" value={password} onChange={(event) => { setPassword(event.currentTarget.value) }}
          autoComplete="current-password" disabled={busy} />
      </label>
      {changing && <>
        <label>{t('enterpriseNewPassword')}
          <Input type="password" value={newPassword} onChange={(event) => { setNewPassword(event.currentTarget.value) }}
            autoComplete="new-password" disabled={busy} />
        </label>
        <label>{t('enterpriseConfirmPassword')}
          <Input type="password" value={confirmation} onChange={(event) => { setConfirmation(event.currentTarget.value) }}
            autoComplete="new-password" disabled={busy} aria-invalid={confirmation !== '' && !matches} />
        </label>
        {confirmation !== '' && !matches && <p className={css.enterpriseNotice}>{t('enterprisePasswordMismatch')}</p>}
      </>}
      <Button type="submit" variant="primary" disabled={!valid || busy}>
        {t(changing ? submitting ? 'enterpriseChanging' : 'enterpriseChange' : busy ? 'enterpriseSigningIn' : 'signIn')}
      </Button>
    </form>
    {changing && view.attempt !== null && <Button variant="outline" onClick={() => {
      const id = view.attempt?.attemptId
      if (id !== undefined) void cancel(id).catch(() => { setTransportFailed(true) })
    }}>{t('cancel')}</Button>}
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
  return <OnboardingSurface>
    {view === undefined
      ? <div className={css.enterprisePanel} role="status">{t('loading')}</div>
      : <CredentialsForm key={view.status} {...props} />}
  </OnboardingSurface>
}
