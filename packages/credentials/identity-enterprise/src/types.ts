/** Client-safe enterprise account views and Cordis lifecycle events. */
import type { Branded } from '@deepseek-ai/dsh-brand'

/** Server-assigned user id with the `usr_` prefix. */
export type EnterpriseUserId = Branded<'EnterpriseUserId'>

/** Server-assigned notification id with the `ntf_` prefix. */
export type EnterpriseNotificationId = Branded<'EnterpriseNotificationId'>

/** Published product update delivered to signed-in clients. */
export interface EnterpriseNotificationItem {
  readonly id: EnterpriseNotificationId
  readonly title: string
  /** Optional release or version capsule; empty when the administrator leaves it blank. */
  readonly versionTag: string
  /** Plain-text update body whose line breaks are preserved by clients. */
  readonly content: string
  readonly publishedAt: number
  readonly updatedAt: number
}

/** Monotonic id for an enterprise sign-in attempt. */
export type EnterpriseSignInAttemptId = Branded<'EnterpriseSignInAttemptId'>

/** Credentials submitted for one enterprise sign-in request. */
export interface EnterpriseSignInInput {
  readonly username: string
  readonly password: string
  /** Company selected on the sign-in form; omitted for administrator sign-ins. */
  readonly companyId?: string
}

/** Public company option for the sign-in company selector. */
export interface EnterpriseCompanyOption {
  readonly id: string
  readonly name: string
}

/** Credentials submitted for one enterprise password change request. */
export interface EnterpriseChangePasswordInput {
  readonly oldPassword: string
  readonly newPassword: string
}

/** Progress of one enterprise sign-in attempt. */
export type EnterpriseSignInPhase =
  | 'initializing'
  | 'exchanging'
  | 'committing'
  | 'succeeded'
  | 'cancelled'
  | 'failed'

/** Sign-in failure code for client presentation. */
export type EnterpriseSignInErrorCode =
  | 'invalid-credentials'
  | 'account-locked'
  | 'account-disabled'
  | 'company-required'
  | 'company-mismatch'
  | 'password-unchanged'
  | 'session-expired'
  | 'session-revoked'
  | 'insecure-auth-url'
  | 'tls-cert-error'
  | 'auth-unreachable'
  | 'protocol'

/** Client-visible progress and retry information for one sign-in attempt. */
export interface EnterpriseSignInAttemptView {
  readonly attemptId: EnterpriseSignInAttemptId
  readonly phase: EnterpriseSignInPhase
  readonly errorCode?: EnterpriseSignInErrorCode
  readonly retryAfterSeconds?: number
}

/** Account profile supplied by the enterprise identity server. */
export interface EnterpriseProfile {
  readonly userId: EnterpriseUserId
  /** Login account name, distinct from the display name. */
  readonly username: string
  /** Real or display name of the employee. */
  readonly displayName: string
  /** Employee number with leading zeros preserved; empty when an older server omits it. */
  readonly employeeNo: string
  readonly company: string
  readonly department: string
}

/** Why the local enterprise account session ended. */
export type EnterpriseSignOutReason = 'user' | 'expired' | 'disabled' | 'revoked'

/** Whether the account has completed enterprise sign-in. */
export type EnterpriseAccountStatus = 'signed-out' | 'password-change-required' | 'signed-in'

/** Why the authentication server requires the account to change its password. */
export type EnterprisePasswordChangeReason = 'initial' | 'expired'

/** Credential-free enterprise account snapshot for `account/watch`. */
export interface EnterpriseAccountView {
  readonly status: EnterpriseAccountStatus
  readonly attempt: EnterpriseSignInAttemptView | null
  readonly profile: EnterpriseProfile | null
  /** Company options for the sign-in selector, once the authentication server has supplied them. */
  readonly companies?: readonly EnterpriseCompanyOption[]
  /** Whether a startup refresh blocked by a network or TLS failure can be retried. */
  readonly canRetryStartupRefresh?: boolean
  /** Why the account must change its password while in the password-change-required state. */
  readonly passwordChangeReason?: EnterprisePasswordChangeReason
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Enterprise sign-in or startup refresh has established an account session.
     * @mode emit
     * @param profile - current enterprise account profile.
     */
    'enterprise-identity/signed-in'(profile: EnterpriseProfile): void
    /**
     * Local enterprise credentials have been removed.
     * @mode emit
     * @param reason - why the local account session ended.
     * @param previousUsername - username before sign-out, when available.
     */
    'enterprise-identity/signed-out'(reason: EnterpriseSignOutReason, previousUsername?: string): void
    /**
     * A rejected credential ended the enterprise session. Follows `enterprise-identity/signed-out`.
     * @mode emit
     */
    'enterprise-identity/session-expired'(): void
  }
}
