/** Host service definition and Cordis provider for enterprise identity. */
import { type Context, type Events, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'
import { brandString } from '@deepseek-ai/dsh-brand'
import { credentialKey, type GrantRecord } from '@deepseek-ai/dsh-credentials'
import Schema from '@deepseek-ai/schemastery'
import { installEnterpriseTaskCancellation } from './account-tasks.ts'
import { revokeInBackground, revokeOnceBounded } from './logout.ts'
import { EnterpriseNotificationsError, fetchEnterpriseNotifications } from './notifications.ts'
import {
  assertHttpsAuthBase, AUTH_TIMEOUT_MS, EnterpriseAuthError, fetchEnterpriseCompanies, requestTokenSet, type TokenSet,
} from './protocol.ts'
import { exchangeRefreshGrant, readRefreshGrant, waitForAccessToken, type FullTokenSet, type RefreshGrant } from './refresh.ts'
import type {
  EnterpriseAccountView, EnterpriseChangePasswordInput, EnterpriseCompanyOption, EnterpriseNotificationItem,
  EnterprisePasswordChangeReason, EnterpriseProfile, EnterpriseSignInAttemptId, EnterpriseSignInAttemptView,
  EnterpriseSignInErrorCode, EnterpriseSignInInput, EnterpriseSignOutReason, EnterpriseUserId,
} from './types.ts'

export { isRunningEnterpriseTask } from './account-tasks.ts'

export type {
  EnterpriseAccountStatus,
  EnterpriseAccountView,
  EnterpriseChangePasswordInput,
  EnterpriseCompanyOption,
  EnterpriseNotificationId,
  EnterpriseNotificationItem,
  EnterprisePasswordChangeReason,
  EnterpriseProfile,
  EnterpriseSignInAttemptId,
  EnterpriseSignInAttemptView,
  EnterpriseSignInErrorCode,
  EnterpriseSignInInput,
  EnterpriseSignInPhase,
  EnterpriseSignOutReason,
  EnterpriseUserId,
} from './types.ts'

/** Configuration for the enterprise identity provider. */
export interface Config {
  /** Persist refresh grants in the local credential store across restarts. */
  persistSession?: boolean
}

/** Validated enterprise identity provider configuration; sessions stay in memory unless persistence is requested. */
export const Config = Schema.object({
  persistSession: Schema.boolean().default(false),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    enterpriseIdentity: EnterpriseIdentity
  }
}

/** Access token unavailable for a Host request. */
export class EnterpriseIdentityError extends Error {
  /** @param code - reason the token is unavailable. */
  constructor(readonly code: 'signed-out' | 'expired' | 'disabled' | 'network') {
    super('enterprise identity: ' + code)
  }
}

/** Enterprise identity and access credentials for Host consumers. */
export abstract class EnterpriseIdentity extends Service {
  /** @param ctx - context owning the identity provider. */
  protected constructor(ctx: Context) { super(ctx, 'enterpriseIdentity') }

  /** Current signed-in account profile, or undefined before full sign-in. */
  abstract readonly profile: EnterpriseProfile | undefined

  /**
   * Read the identity service's current account projection.
   * @returns current status, public profile and latest attempt.
   */
  abstract getState(): EnterpriseAccountView

  /**
   * Submit a username and password to the configured authentication server.
   * @param input - username and password for this request.
   * @returns account state after the attempt settles or is superseded.
   */
  abstract startSignIn(input: EnterpriseSignInInput): Promise<EnterpriseAccountView>

  /**
   * Change the password using the current account's access token.
   * @param input - current and replacement passwords.
   * @returns current account state, including any pending password change.
   */
  abstract changePassword(input: EnterpriseChangePasswordInput): Promise<EnterpriseAccountView>

  /**
   * Cancel the named attempt before its credential commit. Cancelling a first-login password change clears the challenge.
   * @param attemptId - attempt to cancel.
   * @returns current account state.
   */
  abstract cancelSignIn(attemptId: EnterpriseSignInAttemptId): Promise<EnterpriseAccountView>

  /**
   * Remove the local enterprise grant and revoke its refresh token in the background.
   * @returns account state after local sign-out.
   * @throws EnterpriseIdentityError when the local credential cannot be removed.
   */
  abstract signOut(): Promise<EnterpriseAccountView>

  /**
   * Stream credential-free account snapshots.
   * @param signal - subscription lifetime.
   * @returns the initial snapshot and subsequent changes.
   */
  abstract watch(signal: AbortSignal): AsyncIterable<EnterpriseAccountView>

  /**
   * Retry startup authentication after a network or TLS failure.
   * @returns current account state after any startup refresh settles.
   */
  abstract retryStartupRefresh(): Promise<EnterpriseAccountView>

  /**
   * Reload the public company options for the sign-in selector.
   * @returns current account state after the company options settle.
   */
  abstract refreshCompanies(): Promise<EnterpriseAccountView>

  /**
   * Pull published client notifications for the signed-in account.
   * @param signal - optional cancellation signal for the network request.
   * @returns published notifications, or an empty list while signed out.
   */
  abstract listNotifications(signal?: AbortSignal): Promise<EnterpriseNotificationItem[]>

  /**
   * Resolve a full-scope access token, refreshing it when within 60 seconds of expiry.
   * @param signal - optional cancellation signal for the caller's wait.
   * @returns an access token for the Host request.
   * @throws EnterpriseIdentityError when the current session is absent or cannot refresh.
   */
  abstract accessToken(signal?: AbortSignal): Promise<string>

  /**
   * Handle a gateway refusal of the current full-scope token. A disabled account
   * expires immediately. Other refusals allow one shared refresh before expiry.
   * @param token - access token rejected by the gateway.
   * @param serverCode - rejection code from the gateway, when available.
   * @throws EnterpriseIdentityError when the local credential cannot be removed.
   */
  abstract invalidateAccessToken(
    token: string,
    serverCode?: 'unauthorized' | 'token_expired' | 'account_disabled' | 'password_change_required',
  ): Promise<void>
}

const KEY = credentialKey('identity-enterprise', 'default')

const expiryErrorCodes = {
  disabled: 'account-disabled',
  expired: 'session-expired',
  revoked: 'session-revoked',
} as const satisfies Record<Exclude<EnterpriseSignOutReason, 'user'>, string>

/** Sign-in failures that make the company selector's data stale or unavailable. */
const companyRefreshCodes = new Set<EnterpriseSignInErrorCode>([
  'auth-unreachable',
  'tls-cert-error',
  'company-required',
  'company-mismatch',
])

function profileFromTokens({ userId, username, displayName, employeeNo, company, department }: TokenSet): EnterpriseProfile {
  return { userId, username, displayName, employeeNo, company, department }
}

interface Attempt {
  view: EnterpriseSignInAttemptView
  readonly controller: AbortController
  readonly endpoint: 'login' | 'change-password' | 'refresh'
}

interface Session {
  readonly status: 'password-change-required' | 'signed-in'
  readonly profile: EnterpriseProfile
  readonly accessToken: string
  readonly accessExpiresAt: number
  readonly passwordChangeReason?: EnterprisePasswordChangeReason
}

/** Enterprise authentication provider backed by the configured HTTPS service and local credential store. */
export default class LocalEnterpriseIdentity extends EnterpriseIdentity {
  static inject = ['credentials', 'enterpriseConfig']
  static Config = Config

  private readonly authBase: string
  private readonly clientKey: string
  private readonly persistSession: boolean
  private readonly listeners = new Set<() => void>()
  private readonly revocationLifetime = new AbortController()
  private readonly revocations = new Set<Promise<void>>()
  private session: Session | undefined
  private memoryGrant: RefreshGrant | undefined
  private active: Attempt | undefined
  private lastAttempt: EnterpriseSignInAttemptView | null = null
  private committing: Promise<void> | undefined
  private removing: Promise<void> | undefined
  private refreshInFlight: { readonly controller: AbortController; readonly promise: Promise<string> } | undefined
  private sessionGeneration = 0
  private companies: readonly EnterpriseCompanyOption[] | undefined
  private companiesTask: Promise<void> | undefined
  private canRetryStartupRefresh = false
  private nextAttemptId = 0
  private closed = false

  /**
   * @param ctx - context providing credentials and enterprise configuration.
   * @param config - provider options; sessions stay in memory by default.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx)
    if (ctx.enterpriseConfig === undefined) throw new Error('enterprise identity requires enterpriseConfig')
    this.authBase = ctx.enterpriseConfig.authBase
    this.clientKey = ctx.enterpriseConfig.clientKey
    this.persistSession = Config(config).persistSession
    installEnterpriseTaskCancellation(ctx)
    ctx.effect(() => async () => {
      this.closed = true
      const active = this.active
      this.active = undefined
      this.session = undefined
      const activeGrant = this.memoryGrant
      this.memoryGrant = undefined
      this.supersedeRefresh()
      active?.controller.abort()
      this.revocationLifetime.abort()
      this.changed()
      await this.committing
      await Promise.all(this.revocations)
      if (!this.persistSession && activeGrant?.authBase === this.authBase) {
        await revokeOnceBounded(this.authBase, activeGrant.refreshToken, 2_500)
      }
    }, 'enterprise identity: active attempt lifetime')
  }

  /** Read the stored grant before admitting callers. The network request settles in the background.
   * Signed-out startup also loads the public company options for the sign-in selector.
   * @returns completion of the local credential check.
   */
  async [Service.init](): Promise<void> {
    const generation = this.sessionGeneration
    if (!this.persistSession) {
      const record = await this.ctx.credentials.readRecord(KEY)
      if (record !== undefined) {
        const grant = readRefreshGrant(record)
        await this.settleCredentialChange(this.ctx.credentials.deleteRecord(KEY), () => undefined)
        if (grant?.authBase === this.authBase) void revokeOnceBounded(this.authBase, grant.refreshToken)
      }
      void this.loadCompanies(false)
      return
    }
    const grant = readRefreshGrant(await this.ctx.credentials.readRecord(KEY))
    if (this.closed || generation !== this.sessionGeneration || grant === undefined) {
      void this.loadCompanies(false)
      return
    }
    if (grant.authBase !== this.authBase) {
      await this.settleCredentialChange(this.ctx.credentials.deleteRecord(KEY), () => undefined)
      void this.loadCompanies(false)
      return
    }
    const attempt = this.begin('refresh')
    void this.refreshTokenSingleFlight(attempt, grant).catch(() => undefined)
  }

  override getState(): EnterpriseAccountView { return this.snapshot() }

  override get profile(): EnterpriseProfile | undefined {
    return this.session?.status === 'signed-in' ? this.session.profile : undefined
  }

  override async startSignIn(input: EnterpriseSignInInput): Promise<EnterpriseAccountView> {
    while (this.committing !== undefined) await this.committing
    if (this.closed) return this.snapshot()
    const previous = this.active
    if (this.session?.status === 'password-change-required') this.session = undefined
    const attempt = this.begin('login')
    this.supersedeRefresh()
    previous?.controller.abort()
    const username = input.username.trim()
    const { password } = input
    if (username === '' || password === '') return this.fail(attempt, new EnterpriseAuthError('protocol'))
    const companyId = input.companyId?.trim()
    const body = companyId === undefined || companyId === '' ? { username, password } : { username, password, companyId }
    return this.exchange(attempt, body)
  }

  override async changePassword(input: EnterpriseChangePasswordInput): Promise<EnterpriseAccountView> {
    if (this.active?.endpoint === 'change-password') return this.snapshot()
    while (this.committing !== undefined) await this.committing
    if (this.closed || this.active !== undefined || this.session === undefined) return this.snapshot()
    const { oldPassword, newPassword } = input
    if (this.session.status === 'signed-in') {
      // A signed-in change must carry a live access token: complete the single-flight
      // refresh first when the held token is stale, then re-read the session it committed.
      const generation = this.sessionGeneration
      await this.accessToken().catch(() => undefined)
      if (!this.changePasswordMayProceed(generation)) return this.snapshot()
    }
    const attempt = this.begin('change-password')
    if (oldPassword === '' || newPassword === '') return this.fail(attempt, new EnterpriseAuthError('protocol'))
    this.supersedeRefresh()
    return this.exchange(attempt, { oldPassword, newPassword }, this.session.accessToken)
  }

  /**
   * Whether a password change can still start after an awaited refresh settled: a
   * concurrent sign-out or sign-in supersedes the session generation or starts a removal, and
   * neither the superseded change nor the revived session may reach the wire or disk.
   */
  private changePasswordMayProceed(generation: number): boolean {
    return !this.closed
      && this.active === undefined
      && this.removing === undefined
      && this.committing === undefined
      && this.session?.status === 'signed-in'
      && this.sessionGeneration === generation
  }

  override async cancelSignIn(attemptId: EnterpriseSignInAttemptId): Promise<EnterpriseAccountView> {
    if (this.lastAttempt?.attemptId !== attemptId) return this.snapshot()
    if (this.committing !== undefined) {
      await this.committing
      return this.snapshot()
    }
    if (this.active !== undefined || this.session?.status === 'password-change-required') {
      if (this.active?.endpoint === 'refresh') this.supersedeRefresh()
      this.active?.controller.abort()
      this.active = undefined
      if (this.session?.status === 'password-change-required') this.session = undefined
      this.lastAttempt = { attemptId, phase: 'cancelled' }
      this.changed()
    }
    return this.snapshot()
  }

  override async signOut(): Promise<EnterpriseAccountView> {
    if (this.closed) return this.snapshot()
    if (this.removing !== undefined) {
      await this.removing
      return this.snapshot()
    }

    const active = this.active
    const hadSession = this.session !== undefined
    const previousUsername = this.session?.profile.username
    const credentials = this.ctx.credentials
    const memoryGrant = this.memoryGrant
    this.memoryGrant = undefined
    const write = Promise.resolve(this.committing).then(async (): Promise<{ present: boolean; grant: RefreshGrant | undefined }> => {
      if (!this.persistSession) return { present: memoryGrant !== undefined, grant: memoryGrant }
      const record = await credentials.readRecord(KEY)
      if (record !== undefined) await credentials.deleteRecord(KEY)
      return { present: record !== undefined, grant: readRefreshGrant(record) }
    })
    const removal = this.settleCredentialChange(write, ({ present, grant }) => {
      if (this.closed || (active === undefined && !hadSession && !present)) return
      this.session = undefined
      this.lastAttempt = null
      this.changed()
      // Signing out returns to the selector: load company options when they were never fetched.
      void this.loadCompanies(false)
      if (hadSession || present) {
        this.notify('enterprise-identity/signed-out', 'user', previousUsername ?? grant?.profile.username)
      }
      if (grant?.authBase === this.authBase && !this.revocationLifetime.signal.aborted) {
        const task = revokeInBackground(this.authBase, grant.refreshToken, this.revocationLifetime.signal)
          .catch(() => {
            if (!this.revocationLifetime.signal.aborted) this.ctx.logger.warn('enterprise identity: remote revocation failed')
          })
          .finally(() => { this.revocations.delete(task) })
        this.revocations.add(task)
      }
    }).catch(() => {
      throw new EnterpriseIdentityError('network')
    }).finally(() => {
      this.removing = undefined
    })
    this.removing = removal
    this.active = undefined
    this.supersedeRefresh()
    active?.controller.abort()
    await removal
    return this.snapshot()
  }

  override async *watch(signal: AbortSignal): AsyncIterable<EnterpriseAccountView> {
    let dirty = true
    let wake: (() => void) | undefined
    const changed = (): void => { dirty = true; wake?.() }
    this.listeners.add(changed)
    signal.addEventListener('abort', changed, { once: true })
    try {
      while (!this.closed && !signal.aborted) {
        if (dirty) { dirty = false; yield this.snapshot(); continue }
        await new Promise<void>((resolve) => { wake = resolve })
      }
    } finally {
      this.listeners.delete(changed)
      signal.removeEventListener('abort', changed)
    }
  }

  override async retryStartupRefresh(): Promise<EnterpriseAccountView> {
    if (this.active?.endpoint === 'refresh') {
      await this.refreshInFlight?.promise.catch(() => undefined)
    } else if (!this.closed && this.active === undefined && this.canRetryStartupRefresh) {
      this.canRetryStartupRefresh = false
      const attempt = this.begin('refresh')
      await this.refreshTokenSingleFlight(attempt).catch(() => undefined)
    }
    return this.snapshot()
  }

  override async refreshCompanies(): Promise<EnterpriseAccountView> {
    await this.loadCompanies(true)
    return this.snapshot()
  }

  override async listNotifications(signal?: AbortSignal): Promise<EnterpriseNotificationItem[]> {
    const owner = this.notificationOwner()
    if (owner === undefined) return []
    if (signal?.aborted) throw new DOMException('Enterprise notification request was aborted', 'AbortError')
    for (let attempt = 0; ; attempt++) {
      const token = await this.notificationToken(signal)
      if (token === undefined) return []
      try {
        const items = await fetchEnterpriseNotifications(this.authBase, this.clientKey, token, signal)
        return this.isNotificationOwner(owner) ? items : []
      } catch (error) {
        if (!(error instanceof EnterpriseNotificationsError)) throw error
        if (error.code === 'account_disabled' || error.code === 'password_change_required') {
          await this.invalidateAccessToken(token, error.code)
          return []
        }
        if (attempt === 0 && (error.code === 'unauthorized' || error.code === 'token_expired')) {
          await this.invalidateAccessToken(token, error.code)
          if (!this.isNotificationOwner(owner)) return []
          continue
        }
        throw new EnterpriseIdentityError('network')
      }
    }
  }

  private notificationOwner(): EnterpriseUserId | undefined {
    if (this.session?.status !== 'signed-in' || this.removing !== undefined) return undefined
    return this.session.profile.userId
  }

  private isNotificationOwner(owner: EnterpriseUserId): boolean {
    return this.notificationOwner() === owner
  }

  private async notificationToken(signal?: AbortSignal): Promise<string | undefined> {
    try {
      return await this.accessToken(signal)
    } catch (error) {
      if (error instanceof EnterpriseIdentityError && error.code === 'signed-out') return undefined
      throw error
    }
  }

  override accessToken(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) return Promise.reject(new DOMException('Enterprise token request was aborted', 'AbortError'))
    if (this.session?.status !== 'signed-in' || this.removing !== undefined) {
      return Promise.reject(new EnterpriseIdentityError('signed-out'))
    }
    if (this.session.accessExpiresAt - Date.now() > 60_000) return Promise.resolve(this.session.accessToken)
    if (this.active !== undefined) {
      if (this.active.endpoint === 'refresh' && this.refreshInFlight !== undefined) {
        return waitForAccessToken(this.refreshInFlight.promise, signal)
      }
      return Promise.reject(new EnterpriseIdentityError('expired'))
    }
    return waitForAccessToken(this.refreshTokenSingleFlight(), signal)
  }

  override async invalidateAccessToken(
    token: string,
    serverCode?: 'unauthorized' | 'token_expired' | 'account_disabled' | 'password_change_required',
  ): Promise<void> {
    if (this.session?.status !== 'signed-in' || this.session.accessToken !== token || this.active !== undefined) return
    if (this.removing !== undefined) return this.removing
    this.session = { ...this.session, accessExpiresAt: 0 }
    if (serverCode === 'account_disabled') return this.expireSession('disabled')
    if (serverCode === 'password_change_required') return this.expireSession('expired')

    const generation = this.sessionGeneration
    try {
      await this.refreshTokenSingleFlight()
    } catch (error) {
      // A transient auth-service outage keeps the saved refresh token and the signed-in
      // session: `accessExpiresAt` is already zeroed, so the next `accessToken()` retries
      // the single-flight refresh once the network recovers.
      if (error instanceof EnterpriseIdentityError && error.code === 'network') return
      if (generation === this.sessionGeneration) await this.expireSession('expired')
    }
  }

  private supersedeRefresh(): void {
    this.sessionGeneration += 1
    const previous = this.refreshInFlight
    this.refreshInFlight = undefined
    this.canRetryStartupRefresh = false
    previous?.controller.abort()
  }

  private refreshTokenSingleFlight(attempt?: Attempt, saved?: RefreshGrant): Promise<string> {
    if (this.refreshInFlight !== undefined) return this.refreshInFlight.promise
    const generation = this.sessionGeneration
    const controller = attempt?.controller ?? new AbortController()
    const promise = Promise.resolve().then(() => this.refresh(generation, controller.signal, attempt, saved)).finally(() => {
      if (this.refreshInFlight?.controller === controller) this.refreshInFlight = undefined
    })
    this.refreshInFlight = { controller, promise }
    return promise
  }

  private isCurrentRefresh(generation: number, signal: AbortSignal): boolean {
    return generation === this.sessionGeneration && !signal.aborted
  }

  private async refresh(
    generation: number, signal: AbortSignal, attempt: Attempt | undefined, saved: RefreshGrant | undefined,
  ): Promise<string> {
    if (!this.isCurrentRefresh(generation, signal)) throw new EnterpriseIdentityError('signed-out')
    let grant: RefreshGrant | undefined
    try {
      grant = saved
      if (grant === undefined) {
        grant = this.persistSession
          ? readRefreshGrant(await this.ctx.credentials.readRecord(KEY))
          : this.memoryGrant
      }
      if (!this.isCurrentRefresh(generation, signal)) throw new EnterpriseIdentityError('signed-out')
      if (grant?.authBase !== this.authBase) throw new EnterpriseAuthError('session-expired')
      const tokens = await exchangeRefreshGrant(this.authBase, grant.refreshToken, signal)
      if (!this.isCurrentRefresh(generation, signal)) throw new EnterpriseIdentityError('signed-out')
      await this.commit(attempt, tokens)
      if (!this.isCurrentRefresh(generation, signal)) throw new EnterpriseIdentityError('signed-out')
      return tokens.accessToken
    } catch (error) {
      if (!this.isCurrentRefresh(generation, signal)) throw new EnterpriseIdentityError('signed-out')
      const failure = error instanceof EnterpriseAuthError ? error : new EnterpriseAuthError('protocol')
      return await this.failRefresh(attempt, grant, failure)
    }
  }

  private async failRefresh(
    attempt: Attempt | undefined, grant: RefreshGrant | undefined, failure: EnterpriseAuthError,
  ): Promise<never> {
    if (failure.code === 'account-disabled') {
      await this.expireSession('disabled', attempt)
      throw new EnterpriseIdentityError('disabled')
    }
    if (failure.code === 'session-expired') {
      // The server uses one code for invalid grants. A live grant within its saved lifetime is treated as revoked.
      const reason = attempt === undefined && grant !== undefined && grant.refreshExpiresAt > Date.now() ? 'revoked' : 'expired'
      await this.expireSession(reason, attempt)
      throw new EnterpriseIdentityError('expired')
    }
    if (attempt !== undefined) {
      // The retry action can be called as soon as the failed snapshot is published.
      this.refreshInFlight = undefined
      this.canRetryStartupRefresh = failure.code === 'auth-unreachable' || failure.code === 'tls-cert-error'
      this.fail(attempt, failure)
    }
    throw new EnterpriseIdentityError('network')
  }

  private expireSession(reason: keyof typeof expiryErrorCodes, attempt?: Attempt): Promise<void> {
    if (this.removing !== undefined) return this.removing
    const previousUsername = this.profile?.username
    const credentials = this.ctx.credentials
    this.memoryGrant = undefined
    // Finish an admitted rotation before deleting its replacement grant.
    const write = Promise.resolve(this.committing).then(async () => {
      if (!this.persistSession) return
      await credentials.deleteRecord(KEY)
    })
    const removal = this.settleCredentialChange(write, () => {
      if (this.closed) return
      this.session = undefined
      this.fail(attempt ?? this.begin('refresh'), new EnterpriseAuthError(expiryErrorCodes[reason]))
      this.notify('enterprise-identity/signed-out', reason, previousUsername)
      this.notify('enterprise-identity/session-expired')
    }).catch(() => {
      if (attempt !== undefined) this.fail(attempt, new EnterpriseAuthError('protocol'))
      throw new EnterpriseIdentityError('network')
    }).finally(() => {
      this.removing = undefined
    })
    this.removing = removal
    this.supersedeRefresh()
    return removal
  }

  /**
   * Load the public company options for the sign-in selector. A concurrent load is
   * shared; a failure keeps the last successful list, and the first success is
   * published to account watchers through the snapshot.
   * @param force - reload even when options are already available.
   * @returns completion of the company options request.
   */
  private loadCompanies(force: boolean): Promise<void> {
    if (this.companiesTask !== undefined) return this.companiesTask
    if (!force && this.companies !== undefined) return Promise.resolve()
    const task = (async () => {
      try {
        const signal = AbortSignal.timeout(AUTH_TIMEOUT_MS)
        this.companies = await fetchEnterpriseCompanies(this.authBase, signal)
      } catch {
        // Company options are auxiliary: transport, TLS, and validation failures keep
        // the last successful list instead of surfacing an account-level error.
      } finally {
        this.companiesTask = undefined
      }
      this.changed()
    })()
    this.companiesTask = task
    return task
  }

  private begin(endpoint: Attempt['endpoint']): Attempt {
    const attempt: Attempt = {
      view: { attemptId: brandString<EnterpriseSignInAttemptId>(String(++this.nextAttemptId)), phase: 'initializing' },
      controller: new AbortController(),
      endpoint,
    }
    this.active = attempt
    this.update(attempt.view)
    return attempt
  }

  private async exchange(attempt: Attempt, body: object, accessToken?: string): Promise<EnterpriseAccountView> {
    try {
      const base = assertHttpsAuthBase(this.authBase)
      this.update({ ...attempt.view, phase: 'exchanging' })
      const signal = AbortSignal.any([attempt.controller.signal, AbortSignal.timeout(AUTH_TIMEOUT_MS)])
      const tokens = await requestTokenSet(base + '/' + attempt.endpoint, body, signal, accessToken)
      if (this.active !== attempt) return this.snapshot()
      if (signal.aborted) throw new EnterpriseAuthError('auth-unreachable')
      if (tokens.mustChangePassword && attempt.endpoint === 'change-password') throw new EnterpriseAuthError('protocol')
      if (tokens.mustChangePassword) {
        this.establish(attempt, tokens, profileFromTokens(tokens))
      } else {
        await this.commit(attempt, tokens)
      }
      return this.snapshot()
    } catch (error) {
      const failure = error instanceof EnterpriseAuthError ? error : new EnterpriseAuthError('protocol')
      // An expired first-login challenge has no refresh token to recover with: clear the
      // stale session so the account view returns to sign-in instead of a protocol error.
      if (failure.code === 'session-expired' && this.session?.status === 'password-change-required') {
        this.session = undefined
      }
      return this.fail(attempt, failure)
    }
  }

  private commit(attempt: Attempt | undefined, tokens: FullTokenSet): Promise<void> {
    const generation = this.sessionGeneration
    const profile = profileFromTokens(tokens)
    if (attempt !== undefined) this.update({ ...attempt.view, phase: 'committing' })
    const grant: RefreshGrant = {
      version: 1, authBase: this.authBase, refreshToken: tokens.refreshToken,
      refreshExpiresAt: tokens.refreshExpiresAt, profile,
    }
    if (!this.persistSession) {
      return this.settleCredentialChange(Promise.resolve(grant), () => {
        if (generation === this.sessionGeneration) {
          this.memoryGrant = grant
          this.establish(attempt, tokens, profile)
        }
      })
    }
    const write = this.ctx.credentials.modifyRecord(KEY, () => Promise.resolve<GrantRecord>({
      kind: 'grant',
      payload: grant,
    }))
    return this.settleCredentialChange(write, () => {
      if (generation === this.sessionGeneration) this.establish(attempt, tokens, profile)
    })
  }

  private settleCredentialChange<T>(write: Promise<T>, publish: (value: T) => void): Promise<void> {
    // Login waits once a mutation has been admitted by the atomic credential store.
    const settlement = write.then(publish)
    const clear = (): void => { if (this.committing === barrier) this.committing = undefined }
    const barrier = settlement.then(clear, clear)
    this.committing = barrier
    return settlement
  }

  private establish(attempt: Attempt | undefined, tokens: TokenSet, profile: EnterpriseProfile): void {
    const status = tokens.mustChangePassword ? 'password-change-required' : 'signed-in'
    const passwordChangeReason = tokens.mustChangePassword ? tokens.passwordChangeReason : undefined
    this.session = {
      status, profile, accessToken: tokens.accessToken, accessExpiresAt: tokens.accessExpiresAt,
      ...(passwordChangeReason === undefined ? {} : { passwordChangeReason }),
    }
    if (attempt === undefined) {
      this.changed()
      return
    }
    this.active = undefined
    this.update({ ...attempt.view, phase: 'succeeded' })
    if (status === 'signed-in') this.notify('enterprise-identity/signed-in', profile)
  }

  private notify<Event extends 'enterprise-identity/signed-in' | 'enterprise-identity/signed-out' | 'enterprise-identity/session-expired'>(
    event: Event, ...args: Parameters<Events[Event]>
  ): void {
    const failed = (): void => { this.ctx.logger.warn('enterprise identity: %s listener failed', event) }
    const listeners = this.ctx.events.dispatch('emit', [event, ...args]) as Array<(...args: Parameters<Events[Event]>) => unknown>
    for (const listener of listeners) {
      try {
        void Promise.resolve(listener(...args)).catch(failed)
      } catch {
        failed()
      }
    }
  }

  private fail(attempt: Attempt, error: EnterpriseAuthError): EnterpriseAccountView {
    if (this.active === attempt) {
      this.active = undefined
      this.update({
        ...attempt.view, phase: 'failed', errorCode: error.code,
        ...(error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: error.retryAfterSeconds }),
      })
      // A network or company rejection may leave the selector without options: reload
      // them when no list has been published yet.
      if (attempt.endpoint === 'login' && companyRefreshCodes.has(error.code) && this.companies === undefined) {
        void this.loadCompanies(true)
      }
    }
    return this.snapshot()
  }

  private update(attempt: EnterpriseSignInAttemptView): void {
    this.lastAttempt = attempt
    this.changed()
  }

  private changed(): void {
    for (const listener of this.listeners) listener()
  }

  private snapshot(): EnterpriseAccountView {
    return {
      status: this.session?.status ?? 'signed-out',
      attempt: this.lastAttempt,
      profile: this.session?.profile ?? null,
      ...(this.session?.status === 'password-change-required' && this.session.passwordChangeReason !== undefined
        ? { passwordChangeReason: this.session.passwordChangeReason }
        : {}),
      ...(this.companies === undefined ? {} : { companies: this.companies }),
      ...(this.canRetryStartupRefresh ? { canRetryStartupRefresh: true } : {}),
    }
  }
}
