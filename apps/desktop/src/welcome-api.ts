/** Operations available to the isolated native welcome renderer. */

import type { ProductEventMap } from '@deepseek-ai/dsh-client-product-analytics/types'
import type { DesktopLocale } from './locale.ts'

/** Opaque login attempt identifier accepted by account commands. */
export type DesktopSignInAttemptId = string

/** UI-safe login attempt projection without credentials. */
export interface DesktopAccountAttempt {
  readonly id: DesktopSignInAttemptId
  readonly phase:
    | 'initializing'
    | 'waiting-browser'
    | 'exchanging'
    | 'committing'
    | 'succeeded'
    | 'cancelled'
    | 'expired'
    | 'failed'
  readonly authorizeUrl?: string
  readonly expiresAt?: number
  readonly errorCode?:
    | 'no-response'
    | 'network'
    | 'protocol'
    | 'expired'
    | 'storage'
    | 'invalid-credentials'
    | 'account-locked'
    | 'account-disabled'
    | 'company-required'
    | 'company-mismatch'
    | 'password-unchanged'
    | 'session-revoked'
    | 'session-expired'
    | 'insecure-auth-url'
    | 'tls-cert-error'
    | 'auth-unreachable'
}

/** UI-safe account projection without public platform links or credentials. */
export interface DesktopAccountView {
  readonly status: 'signed-out' | 'credential-stored' | 'password-change-required' | 'signed-in'
  readonly attempt: DesktopAccountAttempt | null
  /** Why the account must change its password, present only when the server supplied a reason. */
  readonly passwordChangeReason?: 'initial' | 'expired'
}

/** Credential writes return a safe outcome without exposing Host diagnostics. */
export type WelcomeSaveResult = { readonly ok: true } | { readonly ok: false }

/** One-time notification retained by the main process until Welcome receives it. */
export type WelcomeNotice = 'session-expired'

type WelcomeEventName = 'auth_page_view' | 'auth_page_click' | 'api_key_save_click'

/** Host-owned operations used by the welcome window. */
export interface WelcomeOperations {
  /** @param eventName - allowed welcome event. @param attributes - approved fields without credentials. */
  analytics?<K extends WelcomeEventName>(eventName: K, attributes: ProductEventMap[K]): Promise<void>
  /** @returns the Host's current effective collection policy. */
  analyticsEnabled(): Promise<boolean>
  /** @returns the pending notification, clearing it before another renderer can receive it. */
  takeNotice(): Promise<WelcomeNotice | undefined>
  /** @returns account state after starting a login attempt. */
  startSignIn(): Promise<DesktopAccountView>
  /** @param id - attempt to cancel. @returns the settled state. */
  cancelSignIn(id: DesktopSignInAttemptId): Promise<DesktopAccountView>
  /** @param id - current waiting attempt whose authorization URL is copied to the system clipboard. */
  copySignInLink(id: DesktopSignInAttemptId): Promise<void>

  /**
   * Store the official provider's key before entering the workspace.
   * @param value - validated, trimmed API key.
   * @returns whether the write completed, without private error details.
   */
  saveApiKey(value: string): Promise<WelcomeSaveResult>
  /**
   * Enter the workspace without writing an onboarding-completion setting.
   * @returns completion after the workspace opens.
   */
  skip(): Promise<void>
}

/** The renderer receives localized copy, login operations, and safe account snapshots. */
export type WelcomeApi = DesktopLocale & WelcomeOperations & {
  /** @param listener - safe account snapshot recipient. @returns subscription disposer. */
  onAccountState(listener: (state: DesktopAccountView) => void): () => void
}

/** Authentication facts supplied at cold start or after a completed sign-out. */
export interface WelcomeAuthentication {
  readonly loggedIn: boolean
  readonly hasApiKey: boolean
}

/**
 * Decide whether a startup or sign-out requires the welcome entry.
 * @param authentication - current account and independently stored API-key facts.
 * @returns true only when neither authentication route is configured.
 */
export function needsWelcome(_authentication: WelcomeAuthentication): boolean {
  // 内网定制版始终无需外网引导与登录，直接打开桌面工作区主窗口。
  return false
}
