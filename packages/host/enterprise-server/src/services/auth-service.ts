/** Enterprise credentials, account lockout, and refresh-token lifecycle. */
import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { signJwt, verifyJwt, type AccessClaims } from '../crypto/jwt.ts'
import { hashPasswordAsync, verifyPassword } from '../crypto/password.ts'
import {
  clearLoginFailures, findLoginUser, findLoginUserById, findRefreshToken, insertRefreshToken, readAuthSetting,
  readPasswordMaxAgeDays, replaceUserPassword, resolvePasswordChangeRequirement, revokeRefreshToken,
  revokeRefreshTokenChain, type AuthUser, type LoginUser, type PasswordChangeReason, type RefreshTokenId,
} from '../db/repository.ts'

interface TokenIdentity {
  userId: AuthUser['id']
  username: string
  displayName: string
  employeeNo: string
  companyId: string
  company: string
  department: string
  accessToken: string
  accessExpiresAt: number
}

type AccessOnly = TokenIdentity & {
  mustChangePassword: boolean
  passwordChangeReason?: PasswordChangeReason
  sessionExpiresAt?: number
}

/** Selects the token set and account role required by each authentication route. */
export type AuthAudience = 'client' | 'admin'

type TokenSet = TokenIdentity & {
  mustChangePassword: false
  refreshToken: string
  refreshExpiresAt: number
}

/** Maximum accepted username length across every authentication and management surface. */
export const MAX_USERNAME_LENGTH = 128

/** Maximum accepted credential length across every authentication and management surface. */
export const MAX_PASSWORD_LENGTH = 1024

/** Maximum accepted sign-in company identifier length. */
export const MAX_COMPANY_ID_LENGTH = 128

/** Default absolute administrator session lifetime in seconds (8 hours). */
export const DEFAULT_ADMIN_MAX_SESSION_SECONDS = 8 * 60 * 60

/** Absolute lifetime cap for one refresh-token rotation chain in milliseconds (30 days). */
export const REFRESH_CHAIN_MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000

/** Optional authentication protection limits injected by tests and callers. */
export interface AuthRateLimitConfig {
  /** Sliding window for per-IP login attempts in milliseconds. Default: 60 seconds. */
  ipWindowMs?: number
  /** Maximum login attempts accepted from one IP per window. Default: 30. */
  maxAttemptsPerIp?: number
  /** Maximum concurrently running scrypt operations. Default: 8. */
  maxConcurrentScrypt?: number
  /** Maximum scrypt operations waiting in the FIFO queue. Default: 32. */
  maxQueuedScrypt?: number
  /** Absolute administrator session cap in seconds. Default: 8 hours. */
  adminMaxSessionSeconds?: number
  /** Failure accumulation window for unlocked accounts in milliseconds. Default: 24 hours. */
  adminFailureWindowMs?: number
  /** Sliding window for cross-IP account failure protection in milliseconds. Default: 15 minutes. */
  adminGlobalFailureWindowMs?: number
  /** Cross-IP failures within the global window that trigger a 429 for untrusted IPs. Default: 15. */
  adminGlobalFailureThreshold?: number
  /** Maximum tracked IP and account entries in rate-limit maps. Default: 10,000. */
  maxTrackedIps?: number
  /** Grace period for accepting a concurrently replayed rotated refresh token in milliseconds. Default: 5 seconds. */
  refreshReplayGraceMs?: number
}

const DEFAULT_ADMIN_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000
const DEFAULT_ADMIN_GLOBAL_FAILURE_WINDOW_MS = 15 * 60 * 1000
const DEFAULT_ADMIN_GLOBAL_FAILURE_THRESHOLD = 15
const DEFAULT_MAX_TRACKED_IPS = 10_000
const DEFAULT_REFRESH_REPLAY_GRACE_MS = 5_000
const TRUSTED_IP_LIMIT = 16
const TRUSTED_IP_TTL_MS = 30 * 24 * 60 * 60 * 1000
const PASSWORD_CHANGE_FAILURE_WINDOW_MS = 15 * 60 * 1000

/**
 * Check whether a submitted new credential satisfies the unified length policy.
 * @param password - Submitted credential kept verbatim for hashing.
 * @returns True when the credential is non-blank and between eight and {MAX_PASSWORD_LENGTH} characters long.
 */
export function isValidPasswordLength(password: string): boolean {
  return password.trim().length > 0
    && password.length >= 8
    && password.length <= MAX_PASSWORD_LENGTH
}

/** The public success fields or authentication rejection selected by login. */
export type LoginResult =
  | {
    kind: 'success'
    body: AccessOnly | TokenSet
  }
  | { kind: 'invalid_credentials' | 'account_disabled' | 'admin_required' }
  | { kind: 'company_required' | 'company_mismatch' }
  | { kind: 'account_locked'; retryAfterSeconds: number }
  | { kind: 'too_many_requests'; retryAfterSeconds: number }
  | { kind: 'invalid_request'; field: 'username' | 'password' | 'companyId' }
  | { kind: 'unavailable' }

/** The replacement tokens or authentication rejection selected by refresh. */
export type RefreshResult =
  | { kind: 'success'; body: TokenSet }
  | { kind: 'refresh_token_invalid' | 'account_disabled' | 'password_change_required' | 'unavailable' }

/** The renewed administrator token metadata or public rejection selected by refresh. */
export type AdminRefreshResult =
  | {
    kind: 'success'
    body: {
      accessToken: string
      expiresIn: number
      accessExpiresAt: number
      expiresAt: number
      sessionExpiresAt: number
    }
  }
  | { kind: 'unauthorized' | 'token_expired' | 'account_disabled' | 'admin_required' | 'password_change_required' | 'unavailable' }

/** The administrator logout outcome carrying the authenticated user for auditing. */
export type AdminLogoutResult =
  | { kind: 'success'; userId: AuthUser['id'] }
  | { kind: 'unauthorized' | 'token_expired' | 'account_disabled' | 'unavailable' }

type AccessFailure = { kind: 'account_disabled' | 'unauthorized' | 'token_expired' | 'unavailable' }
type AccessResult = { kind: 'success'; claims: AccessClaims; user: LoginUser } | AccessFailure

/** Authorization outcome for a protected management request. */
export type AdminAuthorizationResult =
  | { kind: 'authorized'; userId: AuthUser['id'] }
  | AccessFailure
  | { kind: 'admin_required' | 'password_change_required' }

/** The issued credentials or public rejection selected by a password change. */
export type ChangePasswordResult =
  | { kind: 'success'; body: AccessOnly | TokenSet }
  | { kind: 'invalid_request'; field: 'oldPassword' | 'newPassword' }
  | { kind: 'too_many_requests'; retryAfterSeconds: number }
  | AccessFailure
  | { kind: 'admin_required' | 'password_unchanged' | 'invalid_credentials' | 'conflict' }

interface LoginFailureRecord {
  count: number
  lockedUntil: number | null
  lastFailureAt: number
}

type SlotProbe = { ok: true; victim?: string } | { ok: false; retryAfterSeconds: number }

type GlobalThrottle =
  | { kind: 'ok'; trackFailure: false }
  | { kind: 'ok'; trackFailure: true; victim?: string }
  | { kind: 'throttled'; retryAfterSeconds: number }

function failureExpired(record: LoginFailureRecord, now: number, windowMs: number): boolean {
  return record.lockedUntil !== null
    ? record.lockedUntil <= now
    : record.lastFailureAt + windowMs <= now
}

function lockRemaining(user: LoginUser, now: number): number {
  return user.lockedUntil === null ? 0 : Math.max(0, Math.ceil((user.lockedUntil - now) / 1000))
}

function hashRefreshToken(refreshToken: string): string {
  return createHash('sha256').update(refreshToken).digest('hex')
}

/** Authenticates enterprise credentials and maintains their token state. */
export class AuthService {
  /**
   * Clear in-memory per-IP lock records for one account after an administrator unlock.
   * @param userId - Account whose failure records should be removed.
   */
  clearLoginLock(userId: AuthUser['id']): void {
    this.passwordChangeFailures.delete(userId)
    const user = findLoginUserById(this.db, userId)
    if (user === undefined) return
    const suffix = '\u0000' + user.username
    for (const key of [...this.loginFailures.keys()]) {
      if (key.endsWith(suffix)) this.loginFailures.delete(key)
    }
    this.globalFailuresByUser.delete(user.username)
  }

  private readonly pending = new Set<Promise<unknown>>()
  private readonly ipAttempts = new Map<string, number[]>()
  private readonly loginFailures = new Map<string, LoginFailureRecord>()
  private readonly passwordChangeFailures = new Map<string, LoginFailureRecord>()
  private readonly globalFailuresByUser = new Map<string, number[]>()
  private readonly trustedIpsByUser = new Map<string, Map<string, number>>()
  private readonly revokedAdminSessions = new Map<string, number>()
  private readonly ipWindowMs: number
  private readonly maxAttemptsPerIp: number
  private readonly maxConcurrentScrypt: number
  private readonly maxQueuedScrypt: number
  private readonly adminMaxSessionSeconds: number
  private readonly adminFailureWindowMs: number
  private readonly adminGlobalFailureWindowMs: number
  private readonly adminGlobalFailureThreshold: number
  private readonly maxTrackedIps: number
  private readonly refreshReplayGraceMs: number
  private activeScrypt = 0
  private readonly scryptQueue: Array<() => void> = []
  private lastIpSweepAt = Number.NEGATIVE_INFINITY
  private lastFailureSweepAt = Number.NEGATIVE_INFINITY
  private closing = false

  /**
   * @param db - The enterprise service's open SQLite connection.
   * @param now - The clock in Unix milliseconds.
   * @param config - Optional injected rate-limit, concurrency, and session-lifetime limits.
   */
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
    config: AuthRateLimitConfig = {},
  ) {
    this.ipWindowMs = config.ipWindowMs ?? 60_000
    this.maxAttemptsPerIp = config.maxAttemptsPerIp ?? 30
    this.maxConcurrentScrypt = config.maxConcurrentScrypt ?? 8
    this.maxQueuedScrypt = config.maxQueuedScrypt ?? 32
    this.adminMaxSessionSeconds = config.adminMaxSessionSeconds ?? DEFAULT_ADMIN_MAX_SESSION_SECONDS
    this.adminFailureWindowMs = config.adminFailureWindowMs ?? DEFAULT_ADMIN_FAILURE_WINDOW_MS
    this.adminGlobalFailureWindowMs = config.adminGlobalFailureWindowMs ?? DEFAULT_ADMIN_GLOBAL_FAILURE_WINDOW_MS
    this.adminGlobalFailureThreshold = config.adminGlobalFailureThreshold ?? DEFAULT_ADMIN_GLOBAL_FAILURE_THRESHOLD
    this.maxTrackedIps = config.maxTrackedIps ?? DEFAULT_MAX_TRACKED_IPS
    this.refreshReplayGraceMs = config.refreshReplayGraceMs ?? DEFAULT_REFRESH_REPLAY_GRACE_MS
  }

  /**
   * Verify credentials and, on success, issue tokens for the current account.
   * @param username - The submitted username.
   * @param password - The submitted credential.
   * @param audience - Management login requires an administrator and issues access only. Client login is the default.
   * @param companyId - Optional sign-in company selection, enforced only for client-scope regular users.
   * @param clientIp - Client address used for per-IP rate limiting and administrator lock isolation.
   * @returns The login response or a public authentication rejection.
   */
  async login(
    username: string, password: string, audience: AuthAudience = 'client', companyId?: string, clientIp: string = 'unknown',
  ): Promise<LoginResult> {
    if (this.closing) return { kind: 'unavailable' }
    if (username.length === 0 || username.length > MAX_USERNAME_LENGTH) return { kind: 'invalid_request', field: 'username' }
    if (password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
      return { kind: 'invalid_request', field: 'password' }
    }
    if (companyId !== undefined && companyId.length > MAX_COMPANY_ID_LENGTH) {
      return { kind: 'invalid_request', field: 'companyId' }
    }
    const retryAfterSeconds = this.recordIpAttempt(clientIp, this.now())
    if (retryAfterSeconds !== undefined) return { kind: 'too_many_requests', retryAfterSeconds }
    return this.trackAttempt(this.authenticate(username, password, audience, companyId, clientIp))
  }

  private async trackAttempt<Result>(attempt: Promise<Result>): Promise<Result> {
    this.pending.add(attempt)
    try {
      return await attempt
    } finally {
      this.pending.delete(attempt)
    }
  }

  /** Refuse new attempts and wait for admitted attempts before SQLite closes. */
  async close(): Promise<void> {
    this.closing = true
    await Promise.allSettled(this.pending)
  }

  /**
   * Rotate a refresh token and read the account's current profile.
   * @param refreshToken - The submitted refresh token.
   * @returns The replacement tokens or a public authentication rejection.
   */
  refresh(refreshToken: string): RefreshResult {
    if (this.closing) return { kind: 'unavailable' }
    const tokenHash = hashRefreshToken(refreshToken)
    return this.transaction(() => this.completeRefresh(tokenHash))
  }

  /**
   * Revoke the device's submitted refresh token and any rotation successors.
   * @param refreshToken - The submitted refresh token.
   * @returns Whether logout completed or the service is closing.
   */
  logout(refreshToken: string): 'success' | 'unavailable' {
    if (this.closing) return 'unavailable'
    const tokenHash = hashRefreshToken(refreshToken)
    this.transaction(() => {
      revokeRefreshTokenChain(this.db, tokenHash, this.now())
    })
    return 'success'
  }

  /**
   * Renew one active administrator access token while preserving its session identity.
   * @param accessToken - The administrator access token presented by the management UI.
   * @returns A replacement access token bound to the same session, or a public rejection.
   */
  refreshAdmin(accessToken: string): AdminRefreshResult {
    if (this.closing) return { kind: 'unavailable' }
    const now = this.now()
    const nowSec = Math.floor(now / 1000)
    const claims = verifyJwt(accessToken, readAuthSetting(this.db, 'jwt_secret'))
    if (claims === undefined || claims.aud !== 'admin') return { kind: 'unauthorized' }
    const sid = claims.sid as string
    const ssa = claims.ssa as number
    this.pruneRevokedAdminSessions(nowSec)
    if (this.revokedAdminSessions.has(sid)) return { kind: 'unauthorized' }
    if (claims.exp <= nowSec) return { kind: 'token_expired' }
    if (nowSec >= ssa + this.adminMaxSessionSeconds) return { kind: 'token_expired' }
    const user = findLoginUserById(this.db, claims.sub)
    if (user === undefined) return { kind: 'unauthorized' }
    if (user.tokenVersion !== claims.tv) return { kind: 'unauthorized' }
    if (user.status === 'disabled') return { kind: 'account_disabled' }
    if (user.role !== 'admin') return { kind: 'admin_required' }
    if (claims.scope !== 'full'
      || resolvePasswordChangeRequirement(user, readPasswordMaxAgeDays(this.db), now) !== undefined) {
      return { kind: 'password_change_required' }
    }
    const issued = this.issueAdminAccess(user, now, 'full', { sid, ssa })
    const expiresAt = issued.identity.accessExpiresAt
    return {
      kind: 'success',
      body: {
        accessToken: issued.identity.accessToken,
        expiresIn: Math.floor(expiresAt / 1000) - nowSec,
        accessExpiresAt: expiresAt,
        expiresAt,
        sessionExpiresAt: issued.sessionExpiresAt,
      },
    }
  }

  /**
   * Revoke the entire administrator session identified by the presented access token.
   * @param accessToken - The administrator access token presented by the management UI.
   * @returns The authenticated administrator ID on success, or a public rejection.
   */
  logoutAdmin(accessToken: string): AdminLogoutResult {
    const access = this.authenticateAccess(accessToken, 'admin')
    if (access.kind !== 'success') return access
    const nowSec = Math.floor(this.now() / 1000)
    this.pruneRevokedAdminSessions(nowSec)
    this.revokedAdminSessions.set(
      access.claims.sid as string,
      (access.claims.ssa as number) + this.adminMaxSessionSeconds,
    )
    return { kind: 'success', userId: access.user.id }
  }

  /**
   * Verify the old credential and replace it for the authenticated account.
   * @param accessToken - Access token with full or password-change scope.
   * @param oldPassword - The submitted current credential.
   * @param newPassword - The requested replacement credential.
   * @param audience - Management changes require an administrator and issue access only. Client change is the default.
   * @param clientIp - Client address used for per-IP rate limiting and change-failure isolation.
   * @returns The new credentials or a public authentication rejection.
   */
  async changePassword(
    accessToken: string, oldPassword: string, newPassword: string, audience: AuthAudience = 'client',
    clientIp: string = 'unknown',
  ): Promise<ChangePasswordResult> {
    if (this.closing) return { kind: 'unavailable' }
    if (oldPassword.length === 0 || oldPassword.length > MAX_PASSWORD_LENGTH) {
      return { kind: 'invalid_request', field: 'oldPassword' }
    }
    if (!isValidPasswordLength(newPassword)) return { kind: 'invalid_request', field: 'newPassword' }
    const retryAfterSeconds = this.recordIpAttempt(clientIp, this.now())
    if (retryAfterSeconds !== undefined) return { kind: 'too_many_requests', retryAfterSeconds }
    return this.trackAttempt(this.changeCredential(accessToken, oldPassword, newPassword, audience))
  }

  /**
   * Check whether a current full access token grants administrator access.
   * @param accessToken - The submitted compact JWT.
   * @returns The authorized administrator ID or a public authentication rejection.
   */
  authorizeAdmin(accessToken: string): AdminAuthorizationResult {
    const access = this.authenticateAccess(accessToken, 'admin')
    if (access.kind !== 'success') return access
    if (access.user.role !== 'admin') return { kind: 'admin_required' }
    if (access.claims.scope !== 'full') return { kind: 'password_change_required' }
    if (resolvePasswordChangeRequirement(access.user, readPasswordMaxAgeDays(this.db), this.now()) !== undefined) {
      return { kind: 'password_change_required' }
    }
    return { kind: 'authorized', userId: access.user.id }
  }

  private authenticateAccess(accessToken: string, expectedAudience: AuthAudience): AccessResult {
    if (this.closing) return { kind: 'unavailable' }
    const claims = verifyJwt(accessToken, readAuthSetting(this.db, 'jwt_secret'))
    if (claims === undefined || claims.aud !== expectedAudience) return { kind: 'unauthorized' }
    const nowSec = Math.floor(this.now() / 1000)
    if (expectedAudience === 'admin') {
      this.pruneRevokedAdminSessions(nowSec)
      if (this.revokedAdminSessions.has(claims.sid as string)) return { kind: 'unauthorized' }
    }
    if (claims.exp <= nowSec) return { kind: 'token_expired' }
    const user = findLoginUserById(this.db, claims.sub)
    if (user === undefined) return { kind: 'unauthorized' }
    if (user.status === 'disabled') return { kind: 'account_disabled' }
    if (user.tokenVersion !== claims.tv) return { kind: 'unauthorized' }
    return { kind: 'success', claims, user }
  }

  private async changeCredential(
    accessToken: string, oldPassword: string, newPassword: string, audience: AuthAudience,
  ): Promise<ChangePasswordResult> {
    const access = this.authenticateAccess(accessToken, audience)
    if (access.kind !== 'success') return access
    const { claims, user } = access
    if (audience === 'admin' && user.role !== 'admin') return { kind: 'admin_required' }
    if (oldPassword === newPassword) return { kind: 'password_unchanged' }
    const now = this.now()
    const lockRemaining = this.failureLockRemainingIn(
      this.passwordChangeFailures, user.id, now, PASSWORD_CHANGE_FAILURE_WINDOW_MS,
    )
    if (lockRemaining > 0) return { kind: 'too_many_requests', retryAfterSeconds: lockRemaining }
    const preSlot = this.probeFailureMapSlot(
      this.passwordChangeFailures, user.id, now, PASSWORD_CHANGE_FAILURE_WINDOW_MS,
    )
    if (!preSlot.ok) return { kind: 'too_many_requests', retryAfterSeconds: preSlot.retryAfterSeconds }

    const result = await this.withScryptSlot(async () => {
      const matches = await verifyPassword(oldPassword, user.passwordHash)
      return matches ? hashPasswordAsync(newPassword) : undefined
    })
    if (!result.ok) return { kind: 'unavailable' }
    return this.transaction(() => this.completePasswordChange(claims, result.value, audience))
  }

  private completePasswordChange(
    claims: AccessClaims, updatedHash: string | undefined, audience: AuthAudience,
  ): ChangePasswordResult {
    const user = findLoginUserById(this.db, claims.sub)
    if (user === undefined) return { kind: 'unauthorized' }
    if (user.status === 'disabled') return { kind: 'account_disabled' }
    if (user.tokenVersion !== claims.tv) return { kind: 'conflict' }
    if (audience === 'admin' && user.role !== 'admin') return { kind: 'admin_required' }

    const now = this.now()
    const postLock = this.failureLockRemainingIn(
      this.passwordChangeFailures, user.id, now, PASSWORD_CHANGE_FAILURE_WINDOW_MS,
    )
    if (postLock > 0) return { kind: 'too_many_requests', retryAfterSeconds: postLock }
    if (updatedHash === undefined) {
      const slot = this.probeFailureMapSlot(
        this.passwordChangeFailures, user.id, now, PASSWORD_CHANGE_FAILURE_WINDOW_MS,
      )
      if (!slot.ok) return { kind: 'too_many_requests', retryAfterSeconds: slot.retryAfterSeconds }
      this.recordFailureInMap(
        this.passwordChangeFailures, user.id, now, PASSWORD_CHANGE_FAILURE_WINDOW_MS, slot.victim,
      )
      return { kind: 'invalid_credentials' }
    }
    this.passwordChangeFailures.delete(user.id)

    const tokenVersion = user.tokenVersion + 1
    replaceUserPassword(this.db, user.id, updatedHash, tokenVersion, now)
    if (audience === 'admin') {
      const issued = this.issueAdminAccess({ ...user, tokenVersion }, now, 'full')
      return { kind: 'success', body: { ...issued.identity, mustChangePassword: false, sessionExpiresAt: issued.sessionExpiresAt } }
    }
    const refreshTtlSeconds = Number(readAuthSetting(this.db, 'refresh_ttl_seconds'))
    const { body } = this.issueTokenSet({ ...user, tokenVersion }, now, refreshTtlSeconds)
    return { kind: 'success', body }
  }

  private completeRefresh(tokenHash: string): RefreshResult {
    const token = findRefreshToken(this.db, tokenHash)
    if (token === undefined) return { kind: 'refresh_token_invalid' }
    // Disabling an account revokes its tokens before the client discovers the status change.
    if (token.status === 'disabled') return { kind: 'account_disabled' }
    if (token.revokedAt !== null) {
      if (token.replacedBy !== null && this.now() - token.revokedAt > this.refreshReplayGraceMs) {
        revokeRefreshTokenChain(this.db, tokenHash, this.now())
      }
      return { kind: 'refresh_token_invalid' }
    }

    const now = this.now()
    const refreshTtlSeconds = Number(readAuthSetting(this.db, 'refresh_ttl_seconds'))
    const absoluteExpiresAt = token.tokenCreatedAt + REFRESH_CHAIN_MAX_LIFETIME_MS
    const idleExpiresAt = token.lastUsedAt + refreshTtlSeconds * 1000
    if (idleExpiresAt <= now || absoluteExpiresAt <= now) {
      revokeRefreshToken(this.db, token.refreshId, now, null)
      return { kind: 'refresh_token_invalid' }
    }
    if (resolvePasswordChangeRequirement(token, readPasswordMaxAgeDays(this.db), now) !== undefined) {
      revokeRefreshToken(this.db, token.refreshId, now, null)
      return { kind: 'password_change_required' }
    }

    const { id, body } = this.issueTokenSet(token, now, refreshTtlSeconds, token.tokenCreatedAt)
    revokeRefreshToken(this.db, token.refreshId, now, id)
    return { kind: 'success', body }
  }

  private async authenticate(
    username: string, password: string, audience: AuthAudience, companyId: string | undefined, clientIp: string,
  ): Promise<LoginResult> {
    const user = findLoginUser(this.db, username)
    // Unknown names, locked accounts, rate-limited accounts and live accounts all pay the same
    // scrypt cost so a rejected login reveals neither account existence nor its lock state.
    const verified = await this.withScryptSlot(() => verifyPassword(password, user?.passwordHash))
    if (!verified.ok) return { kind: 'unavailable' }
    return this.transaction(() => this.completeLogin(username, user, verified.value, audience, companyId, clientIp))
  }

  private transaction<Result>(run: () => Result): Result {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private completeLogin(
    username: string, verified: LoginUser | undefined, matches: boolean,
    audience: AuthAudience, companyId: string | undefined, clientIp: string,
  ): LoginResult {
    const now = this.now()
    const failureKey = this.failureKey(clientIp, username)
    let globalTrack = false
    let globalVictim: string | undefined
    // Administrator cross-IP throttling is evaluated before credential comparison and is keyed
    // by the submitted username, so it never reveals whether the account exists.
    if (audience === 'admin') {
      const globalThrottle = this.checkGlobalThrottle(username, clientIp, now)
      if (globalThrottle.kind === 'throttled') {
        return { kind: 'too_many_requests', retryAfterSeconds: globalThrottle.retryAfterSeconds }
      }
      globalTrack = globalThrottle.trackFailure
      globalVictim = globalThrottle.trackFailure ? globalThrottle.victim : undefined
    }
    const user = findLoginUser(this.db, username)
    const dbLock = user !== undefined ? lockRemaining(user, now) : 0
    const memoryLock = this.failureLockRemainingIn(this.loginFailures, failureKey, now, this.adminFailureWindowMs)
    const retryAfterSeconds = Math.max(dbLock, memoryLock)
    // Lock state is decided before credential comparison so a locked account returns the same
    // response for a correct or incorrect credential.
    if (retryAfterSeconds > 0) return { kind: 'account_locked', retryAfterSeconds }

    const localSlot = this.probeFailureMapSlot(this.loginFailures, failureKey, now, this.adminFailureWindowMs)
    if (!localSlot.ok) return { kind: 'too_many_requests', retryAfterSeconds: localSlot.retryAfterSeconds }

    // Client-side administrator logins share the cross-IP guard, but never reveal its state:
    // every throttled or saturated attempt looks identical to wrong credentials.
    if (audience === 'client' && user?.role === 'admin') {
      const clientThrottle = this.checkGlobalThrottle(user.username, clientIp, now)
      if (clientThrottle.kind === 'throttled') {
        this.recordFailureInMap(
          this.loginFailures, failureKey, now, this.adminFailureWindowMs, localSlot.victim,
        )
        return { kind: 'invalid_credentials' }
      }
      globalTrack = clientThrottle.trackFailure
      globalVictim = clientThrottle.trackFailure ? clientThrottle.victim : undefined
    }

    if (user === undefined
      || verified === undefined
      || user.id !== verified.id
      || user.passwordHash !== verified.passwordHash
      || !matches
      || (audience === 'admin' && user.role !== 'admin')) {
      this.recordFailureInMap(
        this.loginFailures, failureKey, now, this.adminFailureWindowMs, localSlot.victim,
      )
      if (globalTrack) {
        this.recordGlobalFailure(username, now, globalVictim)
      } else if (audience === 'client' && user?.role !== 'admin' && this.globalFailureRetrySeconds(username, now) === undefined) {
        const globalSlot = this.probeGlobalFailureSlot(username, now)
        if (globalSlot.ok) this.recordGlobalFailure(username, now, globalSlot.victim)
      }
      return { kind: 'invalid_credentials' }
    }
    if (user.status === 'disabled') return { kind: 'account_disabled' }

    // Company selection is enforced only after every credential check succeeded, so a wrong
    // company can never reveal whether an account exists, is locked, or is an administrator.
    // Administrators sign in without selecting a company; company refusals never count as
    // credential failures, so they cannot advance the lockout counter.
    if (audience === 'client' && user.role !== 'admin') {
      const submitted = companyId?.trim() ?? ''
      if (submitted === '') return { kind: 'company_required' }
      if (submitted !== user.companyId) return { kind: 'company_mismatch' }
    }
    clearLoginFailures(this.db, user.id)
    this.loginFailures.delete(failureKey)
    if (user.role === 'admin') this.rememberTrustedIp(user.username, clientIp, now)
    const reason = resolvePasswordChangeRequirement(user, readPasswordMaxAgeDays(this.db), now)
    const mustChangePassword = reason !== undefined
    if (mustChangePassword) {
      if (audience === 'admin') {
        const issued = this.issueAdminAccess(user, now, 'password-change')
        return {
          kind: 'success',
          body: {
            ...issued.identity, mustChangePassword: true, passwordChangeReason: reason, sessionExpiresAt: issued.sessionExpiresAt,
          },
        }
      }
      const identity = this.issueClientAccess(user, now, 'password-change')
      return { kind: 'success', body: { ...identity, mustChangePassword: true, passwordChangeReason: reason } }
    }
    if (audience === 'admin') {
      const issued = this.issueAdminAccess(user, now, 'full')
      return {
        kind: 'success',
        body: { ...issued.identity, mustChangePassword: false, sessionExpiresAt: issued.sessionExpiresAt },
      }
    }
    const refreshTtlSeconds = Number(readAuthSetting(this.db, 'refresh_ttl_seconds'))
    return { kind: 'success', body: this.issueTokenSet(user, now, refreshTtlSeconds).body }
  }

  private failureKey(clientIp: string, username: string): string {
    return clientIp + '\u0000' + username
  }

  private sweepIpAttempts(now: number): void {
    const cutoff = now - this.ipWindowMs
    this.lastIpSweepAt = now
    for (const [ip, timestamps] of this.ipAttempts) {
      while (timestamps.length > 0 && (timestamps[0] as number) <= cutoff) timestamps.shift()
      if (timestamps.length === 0) this.ipAttempts.delete(ip)
    }
  }

  private sweepFailureMap(map: Map<string, LoginFailureRecord>, now: number, windowMs: number): void {
    for (const [key, record] of map) {
      if (failureExpired(record, now, windowMs)) map.delete(key)
    }
  }

  private sweepAllFailures(now: number): void {
    this.lastFailureSweepAt = now
    this.sweepFailureMap(this.loginFailures, now, this.adminFailureWindowMs)
    this.sweepFailureMap(this.passwordChangeFailures, now, PASSWORD_CHANGE_FAILURE_WINDOW_MS)
  }

  private pruneFailureEntry(
    map: Map<string, LoginFailureRecord>, key: string, now: number, windowMs: number,
  ): LoginFailureRecord | undefined {
    const record = map.get(key)
    if (record === undefined) return undefined
    if (!failureExpired(record, now, windowMs)) return record
    map.delete(key)
    return undefined
  }

  private failureLockRemainingIn(
    map: Map<string, LoginFailureRecord>, key: string, now: number, windowMs: number,
  ): number {
    if (now - this.lastFailureSweepAt >= this.ipWindowMs) this.sweepAllFailures(now)
    const record = this.pruneFailureEntry(map, key, now, windowMs)
    if (record === undefined || record.lockedUntil === null) return 0
    return Math.max(1, Math.ceil((record.lockedUntil - now) / 1000))
  }

  private probeFailureMapSlot(
    map: Map<string, LoginFailureRecord>, key: string, now: number, windowMs: number,
  ): SlotProbe {
    if (map.has(key) || map.size < this.maxTrackedIps) return { ok: true }
    this.sweepFailureMap(map, now, windowMs)
    if (map.size < this.maxTrackedIps) return { ok: true }
    let victim: string | undefined
    let victimCount = Number.POSITIVE_INFINITY
    let retryAfterSeconds = Number.POSITIVE_INFINITY
    for (const [candidateKey, candidate] of map) {
      if (candidate.lockedUntil === null) {
        if (candidate.count < victimCount) {
          victim = candidateKey
          victimCount = candidate.count
        }
      } else {
        retryAfterSeconds = Math.min(
          retryAfterSeconds, Math.max(1, Math.ceil((candidate.lockedUntil - now) / 1000)),
        )
      }
    }
    if (victim === undefined) return { ok: false, retryAfterSeconds }
    return { ok: true, victim }
  }

  private recordFailureInMap(
    map: Map<string, LoginFailureRecord>, key: string, now: number, windowMs: number, victim?: string,
  ): void {
    this.pruneFailureEntry(map, key, now, windowMs)
    const threshold = Number(readAuthSetting(this.db, 'lock_threshold'))
    const lockSeconds = Number(readAuthSetting(this.db, 'lock_seconds'))
    const previous = map.get(key)
    const count = (previous === undefined ? 0 : previous.count) + 1
    const lockedUntil = count >= threshold ? Math.min(now + lockSeconds * 1000, Number.MAX_SAFE_INTEGER) : null
    map.delete(key)
    if (victim !== undefined) map.delete(victim)
    map.set(key, { count, lockedUntil, lastFailureAt: now })
  }

  private sweepGlobalFailures(now: number): void {
    const cutoff = now - this.adminGlobalFailureWindowMs
    for (const [candidateUsername, timestamps] of this.globalFailuresByUser) {
      while (timestamps.length > 0 && (timestamps[0] as number) <= cutoff) timestamps.shift()
      if (timestamps.length === 0) this.globalFailuresByUser.delete(candidateUsername)
    }
  }

  private globalFailureRetrySeconds(username: string, now: number): number | undefined {
    const failures = this.globalFailuresByUser.get(username)
    if (failures === undefined) return undefined
    const cutoff = now - this.adminGlobalFailureWindowMs
    while (failures.length > 0 && (failures[0] as number) <= cutoff) failures.shift()
    if (failures.length === 0) {
      this.globalFailuresByUser.delete(username)
      return undefined
    }
    if (failures.length < this.adminGlobalFailureThreshold) return undefined
    return Math.max(1, Math.ceil(((failures[0] as number) + this.adminGlobalFailureWindowMs - now) / 1000))
  }

  private probeGlobalFailureSlot(username: string, now: number): SlotProbe {
    if (this.globalFailuresByUser.has(username) || this.globalFailuresByUser.size < this.maxTrackedIps) return { ok: true }
    this.sweepGlobalFailures(now)
    if (this.globalFailuresByUser.size < this.maxTrackedIps) return { ok: true }
    let victim: string | undefined
    let retryAfterSeconds = Number.POSITIVE_INFINITY
    for (const [candidateUsername, timestamps] of this.globalFailuresByUser) {
      if (timestamps.length < this.adminGlobalFailureThreshold) {
        victim = candidateUsername
        break
      }
      const oldest = timestamps[0] as number
      retryAfterSeconds = Math.min(
        retryAfterSeconds,
        Math.max(1, Math.ceil((oldest + this.adminGlobalFailureWindowMs - now) / 1000)),
      )
    }
    if (victim === undefined) return { ok: false, retryAfterSeconds }
    return { ok: true, victim }
  }

  private recordGlobalFailure(username: string, now: number, victim?: string): void {
    if (victim !== undefined) this.globalFailuresByUser.delete(victim)
    let failures = this.globalFailuresByUser.get(username)
    if (failures === undefined) {
      failures = []
      this.globalFailuresByUser.set(username, failures)
    } else {
      this.globalFailuresByUser.delete(username)
      this.globalFailuresByUser.set(username, failures)
    }
    failures.push(now)
  }

  private checkGlobalThrottle(username: string, clientIp: string, now: number): GlobalThrottle {
    if (clientIp !== 'unknown' && this.isTrustedIp(username, clientIp, now)) {
      return { kind: 'ok', trackFailure: false }
    }
    const retryAfterSeconds = this.globalFailureRetrySeconds(username, now)
    if (retryAfterSeconds !== undefined) return { kind: 'throttled', retryAfterSeconds }
    const slot = this.probeGlobalFailureSlot(username, now)
    if (!slot.ok) return { kind: 'throttled', retryAfterSeconds: slot.retryAfterSeconds }
    return { kind: 'ok', trackFailure: true, ...(slot.victim === undefined ? {} : { victim: slot.victim }) }
  }

  private isTrustedIp(username: string, clientIp: string, now: number): boolean {
    const trusted = this.trustedIpsByUser.get(username)
    if (trusted === undefined) return false
    const seenAt = trusted.get(clientIp)
    if (seenAt === undefined) return false
    if (now - seenAt > TRUSTED_IP_TTL_MS) {
      trusted.delete(clientIp)
      return false
    }
    trusted.delete(clientIp)
    trusted.set(clientIp, now)
    return true
  }

  private rememberTrustedIp(username: string, clientIp: string, now: number): void {
    if (clientIp === 'unknown') return
    let trusted = this.trustedIpsByUser.get(username)
    if (trusted === undefined) {
      if (this.trustedIpsByUser.size >= this.maxTrackedIps) {
        for (const oldest of this.trustedIpsByUser.keys()) {
          this.trustedIpsByUser.delete(oldest)
          break
        }
      }
      trusted = new Map()
      this.trustedIpsByUser.set(username, trusted)
    }
    trusted.delete(clientIp)
    trusted.set(clientIp, now)
    if (trusted.size > TRUSTED_IP_LIMIT) {
      for (const oldest of trusted.keys()) {
        trusted.delete(oldest)
        break
      }
    }
  }

  private recordIpAttempt(clientIp: string, now: number): number | undefined {
    if (now - this.lastIpSweepAt >= this.ipWindowMs) this.sweepIpAttempts(now)
    const cutoff = now - this.ipWindowMs
    let attempts = this.ipAttempts.get(clientIp)
    if (attempts !== undefined) {
      while (attempts.length > 0 && (attempts[0] as number) <= cutoff) attempts.shift()
      if (attempts.length === 0) {
        this.ipAttempts.delete(clientIp)
        attempts = undefined
      }
    }
    if (attempts !== undefined) {
      if (attempts.length >= this.maxAttemptsPerIp) {
        this.ipAttempts.delete(clientIp)
        this.ipAttempts.set(clientIp, attempts)
        return Math.max(1, Math.ceil(((attempts[0] as number) + this.ipWindowMs - now) / 1000))
      }
      attempts.push(now)
      this.ipAttempts.delete(clientIp)
      this.ipAttempts.set(clientIp, attempts)
      return undefined
    }
    if (this.ipAttempts.size >= this.maxTrackedIps) {
      for (const oldest of this.ipAttempts.keys()) {
        this.ipAttempts.delete(oldest)
        break
      }
    }
    this.ipAttempts.set(clientIp, [now])
    return undefined
  }

  private pruneRevokedAdminSessions(nowSec: number): void {
    for (const [sid, expSec] of this.revokedAdminSessions) {
      if (expSec <= nowSec) this.revokedAdminSessions.delete(sid)
    }
  }

  private async withScryptSlot<T>(
    operation: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    if (this.activeScrypt < this.maxConcurrentScrypt) {
      this.activeScrypt += 1
    } else {
      if (this.scryptQueue.length >= this.maxQueuedScrypt) return { ok: false }
      await new Promise<void>((resolve) => { this.scryptQueue.push(resolve) })
    }
    try {
      return { ok: true, value: await operation() }
    } finally {
      this.releaseScryptSlot()
    }
  }

  private releaseScryptSlot(): void {
    const next = this.scryptQueue.shift()
    if (next !== undefined) {
      next()
      return
    }
    this.activeScrypt -= 1
  }

  private issueClientAccess(user: AuthUser, now: number, scope: AccessClaims['scope']): TokenIdentity {
    const iat = Math.floor(now / 1000)
    const ttl = Number(readAuthSetting(this.db, 'access_ttl_seconds'))
    const exp = Math.min(iat + ttl, Math.floor(Number.MAX_SAFE_INTEGER / 1000))
    const accessToken = signJwt({
      sub: user.id,
      aud: 'client',
      scope,
      tv: user.tokenVersion,
      iat,
      exp,
    }, readAuthSetting(this.db, 'jwt_secret'))
    return {
      userId: user.id,
      username: user.username,
      displayName: user.displayName,
      employeeNo: user.employeeNo,
      companyId: user.companyId,
      company: user.company,
      department: user.department,
      accessToken,
      accessExpiresAt: exp * 1000,
    }
  }

  private issueAdminAccess(
    user: AuthUser,
    now: number,
    scope: AccessClaims['scope'],
    session?: { sid: string; ssa: number },
  ): { identity: TokenIdentity; sessionExpiresAt: number } {
    const iat = Math.floor(now / 1000)
    const ttl = Number(readAuthSetting(this.db, 'access_ttl_seconds'))
    const ssa = session?.ssa ?? iat
    const sid = session?.sid ?? 'adm_' + randomBytes(16).toString('hex')
    const exp = Math.min(iat + ttl, ssa + this.adminMaxSessionSeconds, Math.floor(Number.MAX_SAFE_INTEGER / 1000))
    const accessToken = signJwt({
      sub: user.id,
      aud: 'admin',
      scope,
      tv: user.tokenVersion,
      iat,
      exp,
      sid,
      ssa,
    }, readAuthSetting(this.db, 'jwt_secret'))
    return {
      identity: {
        userId: user.id,
        username: user.username,
        displayName: user.displayName,
        employeeNo: user.employeeNo,
        companyId: user.companyId,
        company: user.company,
        department: user.department,
        accessToken,
        accessExpiresAt: exp * 1000,
      },
      sessionExpiresAt: (ssa + this.adminMaxSessionSeconds) * 1000,
    }
  }

  private issueTokenSet(
    user: AuthUser, now: number, refreshTtlSeconds: number, chainCreatedAt: number = now,
  ): { id: RefreshTokenId; body: TokenSet } {
    const identity = this.issueClientAccess(user, now, 'full')
    const refreshToken = randomBytes(32).toString('base64url')
    const refreshExpiresAt = Math.min(
      chainCreatedAt + REFRESH_CHAIN_MAX_LIFETIME_MS,
      now + refreshTtlSeconds * 1000,
      Number.MAX_SAFE_INTEGER,
    )
    const tokenHash = hashRefreshToken(refreshToken)
    const id = insertRefreshToken(this.db, user.id, tokenHash, now, chainCreatedAt)
    return { id, body: { ...identity, mustChangePassword: false, refreshToken, refreshExpiresAt } }
  }
}
