/** Enterprise credentials, account lockout, and refresh-token lifecycle. */
import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { signJwt, verifyJwt, type AccessClaims } from '../crypto/jwt.ts'
import { hashPasswordAsync, verifyPassword } from '../crypto/password.ts'
import {
  clearLoginFailures, findLoginUser, findLoginUserById, findRefreshToken, insertRefreshToken, readAuthSetting,
  recordLoginFailure, replaceUserPassword, revokeRefreshToken, revokeRefreshTokenChain,
  type AuthUser, type LoginUser, type RefreshTokenId,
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

type AccessOnly = TokenIdentity & { mustChangePassword: boolean }

/** Selects the token set and account role required by each authentication route. */
export type AuthAudience = 'client' | 'admin'

type TokenSet = TokenIdentity & {
  mustChangePassword: false
  refreshToken: string
  refreshExpiresAt: number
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
  | { kind: 'unavailable' }

/** The replacement tokens or authentication rejection selected by refresh. */
export type RefreshResult =
  | { kind: 'success'; body: TokenSet }
  | { kind: 'refresh_token_invalid' | 'account_disabled' | 'unavailable' }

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
  | { kind: 'account_locked'; retryAfterSeconds: number }
  | AccessFailure
  | { kind: 'admin_required' | 'password_unchanged' | 'invalid_credentials' | 'conflict' }

function lockRemaining(user: LoginUser, now: number): number {
  return user.lockedUntil === null ? 0 : Math.max(0, Math.ceil((user.lockedUntil - now) / 1000))
}

function hashRefreshToken(refreshToken: string): string {
  return createHash('sha256').update(refreshToken).digest('hex')
}

/** Authenticates enterprise credentials and maintains their token state. */
export class AuthService {
  private readonly pending = new Set<Promise<unknown>>()
  private closing = false

  /**
   * @param db - The enterprise service's open SQLite connection.
   * @param now - The clock in Unix milliseconds.
   */
  constructor(private readonly db: DatabaseSync, private readonly now: () => number) {}

  /**
   * Verify credentials and, on success, issue tokens for the current account.
   * @param username - The submitted username.
   * @param password - The submitted credential.
   * @param audience - Management login requires an administrator and issues access only. Client login is the default.
   * @param companyId - Optional sign-in company selection, enforced only for client-scope regular users.
   * @returns The login response or a public authentication rejection.
   */
  async login(username: string, password: string, audience: AuthAudience = 'client', companyId?: string): Promise<LoginResult> {
    if (this.closing) return { kind: 'unavailable' }
    return this.trackAttempt(this.authenticate(username, password, audience, companyId))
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
   * Verify the old credential and replace it for the authenticated account.
   * @param accessToken - Access token with full or password-change scope.
   * @param oldPassword - The submitted current credential.
   * @param newPassword - The requested replacement credential.
   * @param audience - Management changes require an administrator and issue access only. Client change is the default.
   * @returns The new credentials or a public authentication rejection.
   */
  async changePassword(
    accessToken: string, oldPassword: string, newPassword: string, audience: AuthAudience = 'client',
  ): Promise<ChangePasswordResult> {
    if (this.closing) return { kind: 'unavailable' }
    return this.trackAttempt(this.changeCredential(accessToken, oldPassword, newPassword, audience))
  }

  /**
   * Check whether a current full access token grants administrator access.
   * @param accessToken - The submitted compact JWT.
   * @returns The authorized administrator ID or a public authentication rejection.
   */
  authorizeAdmin(accessToken: string): AdminAuthorizationResult {
    const access = this.authenticateAccess(accessToken)
    if (access.kind !== 'success') return access
    if (access.user.role !== 'admin') return { kind: 'admin_required' }
    if (access.claims.scope !== 'full') return { kind: 'password_change_required' }
    return { kind: 'authorized', userId: access.user.id }
  }

  private authenticateAccess(accessToken: string): AccessResult {
    if (this.closing) return { kind: 'unavailable' }
    const claims = verifyJwt(accessToken, readAuthSetting(this.db, 'jwt_secret'))
    if (claims === undefined) return { kind: 'unauthorized' }
    if (claims.exp <= Math.floor(this.now() / 1000)) return { kind: 'token_expired' }
    const user = findLoginUserById(this.db, claims.sub)
    if (user === undefined) return { kind: 'unauthorized' }
    if (user.status === 'disabled') return { kind: 'account_disabled' }
    if (user.tokenVersion !== claims.tv) return { kind: 'unauthorized' }
    return { kind: 'success', claims, user }
  }

  private async changeCredential(
    accessToken: string, oldPassword: string, newPassword: string, audience: AuthAudience,
  ): Promise<ChangePasswordResult> {
    const access = this.authenticateAccess(accessToken)
    if (access.kind !== 'success') return access
    const { claims, user } = access
    if (audience === 'admin' && user.role !== 'admin') return { kind: 'admin_required' }
    const retryAfterSeconds = lockRemaining(user, this.now())
    if (retryAfterSeconds > 0) return { kind: 'account_locked', retryAfterSeconds }
    if (oldPassword === newPassword) return { kind: 'password_unchanged' }

    const matches = await verifyPassword(oldPassword, user.passwordHash)
    const updatedHash = matches ? await hashPasswordAsync(newPassword) : undefined
    return this.transaction(() => this.completePasswordChange(claims, updatedHash, audience))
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
    if (updatedHash === undefined) {
      this.recordFailure(user.id, now)
      return { kind: 'invalid_credentials' }
    }
    const retryAfterSeconds = lockRemaining(user, now)
    if (retryAfterSeconds > 0) return { kind: 'account_locked', retryAfterSeconds }

    const tokenVersion = user.tokenVersion + 1
    replaceUserPassword(this.db, user.id, updatedHash, tokenVersion, now)
    if (audience === 'admin') {
      const identity = this.issueAccess({ ...user, tokenVersion }, now, 'full')
      return { kind: 'success', body: { ...identity, mustChangePassword: false } }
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
    if (token.revokedAt !== null) return { kind: 'refresh_token_invalid' }

    const now = this.now()
    const refreshTtlSeconds = Number(readAuthSetting(this.db, 'refresh_ttl_seconds'))
    if (token.lastUsedAt + refreshTtlSeconds * 1000 <= now) {
      revokeRefreshToken(this.db, token.refreshId, now, null)
      return { kind: 'refresh_token_invalid' }
    }

    const { id, body } = this.issueTokenSet(token, now, refreshTtlSeconds)
    revokeRefreshToken(this.db, token.refreshId, now, id)
    return { kind: 'success', body }
  }

  private async authenticate(
    username: string, password: string, audience: AuthAudience, companyId: string | undefined,
  ): Promise<LoginResult> {
    const user = findLoginUser(this.db, username)
    if (user === undefined) {
      await verifyPassword(password)
      return { kind: 'invalid_credentials' }
    }
    const retryAfterSeconds = lockRemaining(user, this.now())
    if (retryAfterSeconds > 0) return { kind: 'account_locked', retryAfterSeconds }

    // Requests admitted before a lock can verify concurrently. Each failed verification counts.
    const matches = await verifyPassword(password, user.passwordHash)
    return this.transaction(() => this.completeLogin(user, matches, audience, companyId))
  }

  private transaction<Result>(run: () => Result): Result {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  private completeLogin(
    verified: LoginUser, matches: boolean, audience: AuthAudience, companyId: string | undefined,
  ): LoginResult {
    const user = findLoginUser(this.db, verified.username)
    if (user?.id !== verified.id || user.passwordHash !== verified.passwordHash) return { kind: 'invalid_credentials' }
    const now = this.now()
    if (!matches) {
      if (user.status === 'active') this.recordFailure(user.id, now)
      return { kind: 'invalid_credentials' }
    }

    const retryAfterSeconds = lockRemaining(user, now)
    if (retryAfterSeconds > 0) return { kind: 'account_locked', retryAfterSeconds }
    if (user.status === 'disabled') return { kind: 'account_disabled' }

    if (audience === 'admin' && user.role !== 'admin') return { kind: 'admin_required' }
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
    const mustChangePassword = user.mustChangePassword === 1
    if (mustChangePassword || audience === 'admin') {
      const identity = this.issueAccess(user, now, mustChangePassword ? 'password-change' : 'full')
      return { kind: 'success', body: { ...identity, mustChangePassword } }
    }
    const refreshTtlSeconds = Number(readAuthSetting(this.db, 'refresh_ttl_seconds'))
    return { kind: 'success', body: this.issueTokenSet(user, now, refreshTtlSeconds).body }
  }

  private recordFailure(userId: AuthUser['id'], now: number): void {
    const threshold = Number(readAuthSetting(this.db, 'lock_threshold'))
    const lockSeconds = Number(readAuthSetting(this.db, 'lock_seconds'))
    const lockedUntil = Math.min(now + lockSeconds * 1000, Number.MAX_SAFE_INTEGER)
    recordLoginFailure(this.db, userId, threshold, now, lockedUntil)
  }

  private issueAccess(user: AuthUser, now: number, scope: AccessClaims['scope']): TokenIdentity {
    const iat = Math.floor(now / 1000)
    const ttl = Number(readAuthSetting(this.db, 'access_ttl_seconds'))
    const exp = Math.min(iat + ttl, Math.floor(Number.MAX_SAFE_INTEGER / 1000))
    const accessToken = signJwt({
      sub: user.id,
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

  private issueTokenSet(user: AuthUser, now: number, refreshTtlSeconds: number): { id: RefreshTokenId; body: TokenSet } {
    const identity = this.issueAccess(user, now, 'full')
    const refreshToken = randomBytes(32).toString('base64url')
    const refreshExpiresAt = Math.min(now + refreshTtlSeconds * 1000, Number.MAX_SAFE_INTEGER)
    const tokenHash = hashRefreshToken(refreshToken)
    const id = insertRefreshToken(this.db, user.id, tokenHash, now)
    return { id, body: { ...identity, mustChangePassword: false, refreshToken, refreshExpiresAt } }
  }
}
