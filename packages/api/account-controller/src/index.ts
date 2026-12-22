/** Authenticated Remote operations for enterprise account UI consumers. */
import { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { isRunningEnterpriseTask } from '@deepseek-ai/dsh-identity-enterprise'
import type {} from '@deepseek-ai/dsh-agent'
import type {
  EnterpriseAccountView, EnterpriseChangePasswordInput, EnterpriseNotificationItem,
  EnterpriseProfile, EnterpriseSignInAttemptId, EnterpriseSignInInput,
} from '@deepseek-ai/dsh-identity-enterprise/types'

/** Account commands and reconnect-safe state stream. */
export class AccountController extends TypertRemoteService {
  static inject = ['enterpriseIdentity', 'agents']

  /** @param ctx - Host with the enterprise identity provider mounted. */
  constructor(ctx: Context) { super(ctx, 'accountController', { namespace: 'account' }) }

  /**
   * Read the account snapshot.
   * @returns the current account and attempt state.
   */
  @Remote
  getState(): Promise<EnterpriseAccountView> { return Promise.resolve(this.ctx.enterpriseIdentity.getState()) }

  /**
   * Read the latest public profile from the identity service.
   * @returns the cached profile of the signed-in account, or null while signed out.
   */
  @Remote
  getProfile(): Promise<EnterpriseProfile | null> {
    return Promise.resolve(this.ctx.enterpriseIdentity.profile ?? null)
  }

  /**
   * Pull published notifications for the signed-in account.
   * @param signal - optional cancellation signal for the network request.
   * @returns published notifications, or an empty list while signed out.
   */
  @Remote
  listNotifications(signal?: AbortSignal): Promise<EnterpriseNotificationItem[]> {
    return this.ctx.enterpriseIdentity.listNotifications(signal)
  }

  /**
   * Authenticate an enterprise account.
   * @param input - username and password for this attempt.
   * @returns account state after the attempt settles.
   */
  @Remote
  startSignIn(input: EnterpriseSignInInput): Promise<EnterpriseAccountView> {
    return this.ctx.enterpriseIdentity.startSignIn(input)
  }

  /**
   * Change the current account's password.
   * @param input - current and replacement passwords.
   * @returns state after the password change attempt.
   */
  @Remote
  changePassword(input: EnterpriseChangePasswordInput): Promise<EnterpriseAccountView> {
    return this.ctx.enterpriseIdentity.changePassword(input)
  }

  /**
   * Cancel the named local attempt.
   * @param attemptId - attempt to cancel.
   * @returns settled cancellation or commit state.
   */
  @Remote
  cancelSignIn(attemptId: EnterpriseSignInAttemptId): Promise<EnterpriseAccountView> {
    return this.ctx.enterpriseIdentity.cancelSignIn(attemptId)
  }

  /**
   * Retry startup renewal with the retained grant.
   * @returns account state after a retained startup grant is retried.
   */
  @Remote
  retryStartupRefresh(): Promise<EnterpriseAccountView> { return this.ctx.enterpriseIdentity.retryStartupRefresh() }

  /**
   * Reload the public company options for the sign-in selector.
   * @returns account state after the company options settle.
   */
  @Remote
  refreshCompanies(): Promise<EnterpriseAccountView> { return this.ctx.enterpriseIdentity.refreshCompanies() }

  /**
   * Check for active enterprise account tasks.
   * @returns whether signing out will interrupt running workspace work.
   */
  @Remote
  hasRunningAccountTasks(): boolean { return this.ctx.agents.list().some(isRunningEnterpriseTask) }

  /**
   * Sign out of the active enterprise account.
   * @returns account state after the local grant is removed.
   */
  @Remote
  signOut(): Promise<EnterpriseAccountView> { return this.ctx.enterpriseIdentity.signOut() }

  /**
   * Subscribe to credential expiry without replaying prior notifications.
   * @param signal - stream lifetime.
   * @returns notifications emitted while subscribed.
   */
  @Remote({ mode: 'stream' })
  async *watchExpiry(signal: AbortSignal): AsyncIterable<'session-expired'> {
    let pending = 0
    let wake: (() => void) | undefined
    const stop = this.ctx.on('enterprise-identity/session-expired', () => { pending++; wake?.() })
    const abort = (): void => { wake?.() }
    signal.addEventListener('abort', abort, { once: true })
    try {
      while (!signal.aborted) {
        if (pending > 0) { pending--; yield 'session-expired'; continue }
        await new Promise<void>((resolve) => { wake = resolve })
      }
    } finally {
      stop()
      signal.removeEventListener('abort', abort)
    }
  }
  /**
   * Stream the safe account projection.
   * @param signal - stream lifetime.
   * @returns initial snapshot and subsequent changes.
   */
  @Remote({ mode: 'stream' })
  watch(signal: AbortSignal): AsyncIterable<EnterpriseAccountView> { return this.ctx.enterpriseIdentity.watch(signal) }
}
export default AccountController
