/** Enterprise bootstrap records and SQL operations for authentication and model visibility. */
import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { hashPassword } from '../crypto/password.ts'
import {
  DEFAULT_COMPANY_NAME, DEFAULT_DEPARTMENT_NAME, DEFAULT_PASSWORD_MAX_AGE_DAYS, DEFAULT_PROVIDER_DISPLAY_NAME,
  PASSWORD_MAX_AGE_DAYS_MAX, PASSWORD_MAX_AGE_DAYS_MIN, PROVIDER_DISPLAY_NAME_MAX_LENGTH,
} from './schema.ts'
import type { ClientKeyId, EnterpriseCompanyId, EnterpriseDepartmentId, EnterpriseUserId } from '../types.ts'

/**
 * Create a new branded company identifier.
 * @returns A freshly generated branded company identifier.
 */
export function newCompanyId(): EnterpriseCompanyId {
  return brandString<EnterpriseCompanyId>('cmp_' + randomBytes(16).toString('hex'))
}

/**
 * Create a new branded department identifier.
 * @returns A freshly generated branded department identifier.
 */
export function newDepartmentId(): EnterpriseDepartmentId {
  return brandString<EnterpriseDepartmentId>('dept_' + randomBytes(16).toString('hex'))
}

/**
 * Write the initial administrator, default company and department, and settings
 * in the caller's transaction.
 * @param db - Open database with the v3 tables and an active bootstrap transaction.
 * @param username - Configured administrator username.
 * @param bootstrapPassword - Initial administrator credential.
 * @param upstreamTimeoutMs - Startup upstream timeout seeded into settings.
 */
export function seedEnterpriseDb(
  db: DatabaseSync, username: string, bootstrapPassword: string, upstreamTimeoutMs: number = 30_000,
): void {
  const passwordHash = hashPassword(bootstrapPassword)
  const id = brandString<EnterpriseUserId>('usr_' + randomBytes(16).toString('hex'))
  const companyId = newCompanyId()
  const departmentId = newDepartmentId()
  const now = Date.now()

  db.prepare(`
    INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at)
    VALUES (?, ?, NULL, 0, ?, ?)
  `).run(companyId, DEFAULT_COMPANY_NAME, now, now)
  db.prepare(`
    INSERT INTO departments (id, company_id, name, sort_order, created_at, updated_at)
    VALUES (?, ?, ?, 0, ?, ?)
  `).run(departmentId, companyId, DEFAULT_DEPARTMENT_NAME, now, now)

  db.prepare(`
    INSERT INTO users (
      id, username, display_name, employee_no, company_id, company, department_id, department, password_hash,
      role, status, must_change_password, password_changed_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'admin', 'active', 1, ?, ?, ?)
  `).run(id, username, username, username, companyId, DEFAULT_COMPANY_NAME, departmentId, DEFAULT_DEPARTMENT_NAME,
    passwordHash, now, now, now)

  db.prepare(`
    INSERT INTO settings (key, value) VALUES
      ('lock_threshold', '5'),
      ('lock_seconds', '900'),
      ('access_ttl_seconds', '900'),
      ('refresh_ttl_seconds', '2592000'),
      ('upstream_timeout_ms', ?),
      ('provider_display_name', ?),
      ('jwt_secret', ?),
      ('password_max_age_days', ?)
  `).run(String(upstreamTimeoutMs), DEFAULT_PROVIDER_DISPLAY_NAME, randomBytes(32).toString('hex'),
    String(DEFAULT_PASSWORD_MAX_AGE_DAYS))
}

/** Stored account fields used for token issuance. */
export type AuthUser = {
  id: EnterpriseUserId
  username: string
  displayName: string
  employeeNo: string
  companyId: EnterpriseCompanyId
  company: string
  departmentId: EnterpriseDepartmentId
  department: string
  status: 'active' | 'disabled'
  role: 'admin' | 'user'
  tokenVersion: number
}

/** Account and credential fields used to verify a login. */
export type LoginUser = AuthUser & {
  passwordHash: string
  mustChangePassword: number
  passwordChangedAt: number
  createdAt: number
  lockedUntil: number | null
}

/** Reason the account must change its password before normal use. */
export type PasswordChangeReason = 'initial' | 'expired'

/**
 * Decide whether an account must change its password for a first-login flag or age policy.
 * @param account - Stored flags and timestamps for the account.
 * @param maxAgeDays - Maximum allowed days since the last password change.
 * @param now - Current time in Unix milliseconds.
 * @returns The change requirement reason, or undefined when the credential is usable.
 */
export function resolvePasswordChangeRequirement(
  account: { mustChangePassword: number; passwordChangedAt: number; createdAt: number },
  maxAgeDays: number,
  now: number,
): PasswordChangeReason | undefined {
  if (account.mustChangePassword === 1) return 'initial'
  const effectiveChangedAt = account.passwordChangedAt > 0 ? account.passwordChangedAt : account.createdAt
  return now - effectiveChangedAt >= maxAgeDays * 86_400_000 ? 'expired' : undefined
}

/** Internal identifier of a stored refresh token. */
export type RefreshTokenId = Branded<'RefreshTokenId'>

const LOGIN_COLUMNS = 'id, username, display_name AS displayName, employee_no AS employeeNo, company_id AS companyId, company, '
  + 'department_id AS departmentId, department, password_hash AS passwordHash, status, role, '
  + 'must_change_password AS mustChangePassword, password_changed_at AS passwordChangedAt, '
  + 'created_at AS createdAt, locked_until AS lockedUntil, token_version AS tokenVersion'

/**
 * Read the current login record for a username.
 * @param db - Open enterprise database.
 * @param username - Submitted username.
 * @returns The record if the username exists.
 */
export function findLoginUser(db: DatabaseSync, username: string): LoginUser | undefined {
  return db.prepare('SELECT ' + LOGIN_COLUMNS + ' FROM users WHERE username = ?').get(username) as LoginUser | undefined
}

/**
 * Read a required authentication setting as stored.
 * @param db - Open enterprise database.
 * @param key - The required setting name.
 * @returns The stored value.
 */
export function readAuthSetting(
  db: DatabaseSync,
  key: 'lock_threshold' | 'lock_seconds' | 'access_ttl_seconds' | 'refresh_ttl_seconds' | 'jwt_secret',
): string {
  const value = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.['value']
  if (typeof value !== 'string') throw new Error('Missing enterprise authentication setting: ' + key)
  return value
}

/**
 * Clear a user's failed attempts and lock after successful verification.
 * @param db - Open enterprise database in the login transaction.
 * @param userId - User whose password was accepted.
 */
export function clearLoginFailures(db: DatabaseSync, userId: EnterpriseUserId): void {
  db.prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?').run(userId)
}

/**
 * Store the digest of a newly issued refresh token.
 * @param db - Open enterprise database in the authentication transaction.
 * @param userId - User receiving the token.
 * @param tokenHash - SHA-256 digest of the refresh token, encoded as hex.
 * @param now - Token issuance time in Unix milliseconds.
 * @param chainCreatedAt - Original login timestamp of the rotation chain in Unix milliseconds. Defaults to now.
 * @returns The ID of the inserted refresh token row.
 */
export function insertRefreshToken(
  db: DatabaseSync, userId: EnterpriseUserId, tokenHash: string, now: number, chainCreatedAt: number = now,
): RefreshTokenId {
  const id = brandString<RefreshTokenId>('rt_' + randomBytes(16).toString('hex'))
  db.prepare('INSERT INTO refresh_tokens (id, user_id, token_hash, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, userId, tokenHash, chainCreatedAt, now)
  return id
}

type RefreshRecord = AuthUser & {
  refreshId: RefreshTokenId
  lastUsedAt: number
  revokedAt: number | null
  replacedBy: RefreshTokenId | null
  tokenCreatedAt: number
  mustChangePassword: number
  passwordChangedAt: number
  createdAt: number
}

/**
 * Read a refresh token and its current account in the caller's transaction.
 * @param db - Open enterprise database.
 * @param tokenHash - SHA-256 digest of the submitted token, encoded as hex.
 * @returns The refresh record if the digest exists.
 */
export function findRefreshToken(db: DatabaseSync, tokenHash: string): RefreshRecord | undefined {
  return db.prepare(`
    SELECT u.id, u.username, u.display_name AS displayName, u.employee_no AS employeeNo, u.company_id AS companyId,
      u.company, u.department_id AS departmentId, u.department, u.status, u.role, u.token_version AS tokenVersion,
      u.must_change_password AS mustChangePassword, u.password_changed_at AS passwordChangedAt,
      u.created_at AS createdAt, t.id AS refreshId, t.last_used_at AS lastUsedAt, t.revoked_at AS revokedAt,
      t.created_at AS tokenCreatedAt, t.replaced_by AS replacedBy
    FROM refresh_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?
  `).get(tokenHash) as RefreshRecord | undefined
}

/**
 * Revoke a refresh token within the caller's transaction.
 * @param db - Open enterprise database in the refresh transaction.
 * @param id - Row ID of the revoked token.
 * @param now - Revocation time in Unix milliseconds.
 * @param successor - Row ID of the replacement, or null for expiration.
 */
export function revokeRefreshToken(db: DatabaseSync, id: RefreshTokenId, now: number, successor: RefreshTokenId | null): void {
  db.prepare('UPDATE refresh_tokens SET revoked_at = ?, replaced_by = ? WHERE id = ?').run(now, successor, id)
}

/**
 * Revoke the submitted token and any retained rotation successors.
 * @param db - Open enterprise database in the logout transaction.
 * @param tokenHash - SHA-256 digest of the submitted refresh token, encoded as hex.
 * @param now - Revocation time in Unix milliseconds.
 */
export function revokeRefreshTokenChain(db: DatabaseSync, tokenHash: string, now: number): void {
  db.prepare(`
    WITH RECURSIVE chain(id, replaced_by) AS (
      SELECT id, replaced_by FROM refresh_tokens WHERE token_hash = ?
      UNION ALL
      SELECT token.id, token.replaced_by FROM refresh_tokens AS token
      JOIN chain ON token.id = chain.replaced_by
    )
    UPDATE refresh_tokens SET revoked_at = ?
    WHERE revoked_at IS NULL AND id IN (SELECT id FROM chain)
  `).run(tokenHash, now)
}

/**
 * Read the credential record identified by an authenticated access token.
 * @param db - Open enterprise database.
 * @param userId - User ID in the token.
 * @returns The record if the account still exists.
 */
export function findLoginUserById(db: DatabaseSync, userId: EnterpriseUserId): LoginUser | undefined {
  return db.prepare('SELECT ' + LOGIN_COLUMNS + ' FROM users WHERE id = ?').get(userId) as LoginUser | undefined
}

/**
 * Replace a credential and revoke the account's active refresh tokens.
 * @param db - Open enterprise database in the password change transaction.
 * @param userId - Account whose token version was checked in the transaction.
 * @param passwordHash - Salted hash of the replacement credential.
 * @param tokenVersion - New token version for the account.
 * @param now - Change and revocation time in Unix milliseconds.
 * @param mustChangePassword - Whether the replacement is an initial credential. Defaults to false.
 */
export function replaceUserPassword(
  db: DatabaseSync, userId: EnterpriseUserId, passwordHash: string, tokenVersion: number, now: number, mustChangePassword = false,
): void {
  db.prepare(
    'UPDATE users SET password_hash = ?, must_change_password = ?, password_changed_at = ?, '
      + 'failed_attempts = 0, locked_until = NULL, token_version = ?, updated_at = ? WHERE id = ?',
  ).run(passwordHash, Number(mustChangePassword), now, tokenVersion, now, userId)
  revokeUserRefreshTokens(db, userId, now)
}

/**
 * Find an active client key by its SHA-256 digest.
 * @param db - Open enterprise database.
 * @param keyHash - Digest of the supplied installation key, encoded as hex.
 * @returns The key's ID if it is active.
 */
export function findActiveClientKeyId(db: DatabaseSync, keyHash: string): ClientKeyId | undefined {
  const id = db.prepare("SELECT id FROM client_keys WHERE key_hash = ? AND status = 'active'").get(keyHash)?.id
  return typeof id === 'string' ? brandString<ClientKeyId>(id) : undefined
}

/**
 * Read the account fields needed to authorize gateway access.
 * @param db - Open enterprise database.
 * @param userId - Account ID in the verified access token.
 * @returns The current company, status and token version, or undefined if the account is absent.
 */
export function findGatewayAccount(
  db: DatabaseSync, userId: EnterpriseUserId,
): Pick<AuthUser, 'companyId' | 'status' | 'tokenVersion'>
  & { mustChangePassword: number; passwordChangedAt: number; createdAt: number } | undefined {
  return db.prepare(`
    SELECT company_id AS companyId, status, token_version AS tokenVersion,
      must_change_password AS mustChangePassword, password_changed_at AS passwordChangedAt,
      created_at AS createdAt
    FROM users WHERE id = ?
  `).get(userId) as Pick<AuthUser, 'companyId' | 'status' | 'tokenVersion'>
    & { mustChangePassword: number; passwordChangedAt: number; createdAt: number } | undefined
}

/**
 * Record a successful gateway authentication against its installation key.
 * @param db - Open enterprise database.
 * @param keyId - ID of the validated installation key.
 * @param now - Authentication time in Unix milliseconds.
 */
export function recordClientKeyUsage(db: DatabaseSync, keyId: ClientKeyId, now: number): void {
  db.prepare('UPDATE client_keys SET last_used_at = ? WHERE id = ?').run(now, keyId)
}

type VisibleModelRow = {
  id: string
  displayName: string | null
  description: string
  contextLength: number
  maxOutputTokens: number | null
  supportsTools: number
  supportsImage: number
  supportsReasoning: number
}

const VISIBLE_MODEL_FILTER = `
  model.status = 'online' AND (
    model.visibility = 'all'
    OR (model.visibility = 'companies' AND EXISTS (
      SELECT 1 FROM model_grants AS grant_row
      WHERE grant_row.model_id = model.id AND grant_row.company_id = ?
    ))
  )
`

/**
 * Read public metadata for visible online models from one SQLite snapshot.
 * @param db - Open enterprise database.
 * @param companyId - Current company eligible for company grants.
 * @returns Rows in model ID order containing display, limit and capability fields.
 */
export function listVisibleModels(db: DatabaseSync, companyId: EnterpriseCompanyId): VisibleModelRow[] {
  return db.prepare(`
    SELECT model.id, model.display_name AS displayName, model.description AS description,
      model.context_length AS contextLength, model.max_output_tokens AS maxOutputTokens, model.supports_tools AS supportsTools,
      model.supports_image AS supportsImage, model.supports_reasoning AS supportsReasoning
    FROM models AS model
    WHERE ${VISIBLE_MODEL_FILTER}
    ORDER BY model.id ASC
  `).all(companyId) as VisibleModelRow[]
}

/** Upstream endpoint and credentials resolved for an authorized chat model. */
export interface UpstreamModelTarget {
  /** Public model identifier. */
  id: string
  /** Configured display name for the model, or null when unset. */
  displayName: string | null
  /** Upstream OpenAI-compatible base URL. */
  upstreamBaseUrl: string
  /** Upstream bearer credential kept strictly server-side. */
  upstreamApiKey: string
  /** Model identifier forwarded in the upstream payload. */
  upstreamModel: string
  /** Maximum accepted context length for boundary checks. */
  contextLength: number
  /** Optional maximum output tokens configured for the model. */
  maxOutputTokens: number | null
}

/**
 * Read fresh upstream routing and credentials for a visible online model.
 * @param db - Open enterprise database.
 * @param modelId - Requested public model identifier.
 * @param companyId - Current company eligible for company grants.
 * @returns Upstream target details when the model is online and visible, or undefined otherwise.
 */
export function findVisibleUpstreamModel(
  db: DatabaseSync, modelId: string, companyId: EnterpriseCompanyId,
): UpstreamModelTarget | undefined {
  return db.prepare(`
    SELECT model.id, model.display_name AS displayName, model.upstream_base_url AS upstreamBaseUrl,
      model.upstream_api_key AS upstreamApiKey, model.upstream_model AS upstreamModel,
      model.context_length AS contextLength, model.max_output_tokens AS maxOutputTokens
    FROM models AS model
    WHERE model.id = ? AND (${VISIBLE_MODEL_FILTER})
  `).get(modelId, companyId) as UpstreamModelTarget | undefined
}

/** Client key metadata safe to expose to the management UI. */
export type ClientKeyMetadata = {
  id: ClientKeyId
  name: string
  last4: string
  status: 'active' | 'disabled'
  createdAt: number
  lastUsedAt: number | null
}

/**
 * List client key metadata without credential digests.
 * @param db - Open enterprise database.
 * @returns The key metadata in creation order.
 */
export function listClientKeys(db: DatabaseSync): ClientKeyMetadata[] {
  return db.prepare(`
    SELECT id, name, last4, status, created_at AS createdAt, last_used_at AS lastUsedAt
    FROM client_keys ORDER BY created_at, id
  `).all() as ClientKeyMetadata[]
}

/**
 * Store a new active client key.
 * @param db - Open enterprise database.
 * @param name - Administrator-supplied name.
 * @param keyHash - SHA-256 digest of the client key.
 * @param last4 - Public suffix of the client key.
 * @param now - Creation time in Unix milliseconds.
 * @returns The ID of the inserted key.
 */
export function insertClientKey(db: DatabaseSync, name: string, keyHash: string, last4: string, now: number): ClientKeyId {
  const id = brandString<ClientKeyId>('ck_' + randomBytes(8).toString('hex'))
  db.prepare(
    "INSERT INTO client_keys (id, name, key_hash, last4, status, created_at) VALUES (?, ?, ?, ?, 'active', ?)",
  ).run(id, name, keyHash, last4, now)
  return id
}

/**
 * Read the current state of a client key.
 * @param db - Open enterprise database in the disable transaction.
 * @param id - Requested key ID.
 * @returns The state when the key exists.
 */
export function readClientKeyStatus(db: DatabaseSync, id: string): ClientKeyMetadata['status'] | undefined {
  return db.prepare('SELECT status FROM client_keys WHERE id = ?').get(id)?.['status'] as ClientKeyMetadata['status'] | undefined
}

/**
 * Count the keys that are currently usable.
 * @param db - Open enterprise database in the disable transaction.
 * @returns The number of active keys.
 */
export function countActiveClientKeys(db: DatabaseSync): number {
  return Number(db.prepare("SELECT COUNT(*) AS count FROM client_keys WHERE status = 'active'").get()?.['count'])
}

/**
 * Mark a client key as disabled.
 * @param db - Open enterprise database in the disable transaction.
 * @param id - The key whose current status has been checked.
 */
export function disableClientKey(db: DatabaseSync, id: string): void {
  db.prepare("UPDATE client_keys SET status = 'disabled' WHERE id = ?").run(id)
}

/** Mapping from public numeric policy fields to the stored settings keys. */
export const SECURITY_SETTING_KEYS = {
  lockThreshold: 'lock_threshold',
  lockSeconds: 'lock_seconds',
  accessTtlSeconds: 'access_ttl_seconds',
  refreshTtlSeconds: 'refresh_ttl_seconds',
  upstreamTimeoutMs: 'upstream_timeout_ms',
  passwordMaxAgeDays: 'password_max_age_days',
} as const

/** Mapping from every administrator runtime setting field to its stored settings key. */
export const RUNTIME_SETTING_KEYS = {
  ...SECURITY_SETTING_KEYS,
  providerDisplayName: 'provider_display_name',
} as const

/** The runtime settings that administrators can read and modify. */
export type SecuritySettings = Record<keyof typeof SECURITY_SETTING_KEYS, number> & {
  providerDisplayName: string
}

/** Fallback upstream timeout used when the settings row is absent. */
export const FALLBACK_UPSTREAM_TIMEOUT_MS = 30_000

/**
 * Read all policy settings from one SQLite snapshot.
 * @param db - Open enterprise database.
 * @returns The current numeric policy settings and provider display name.
 */
export function readSecuritySettings(db: DatabaseSync): SecuritySettings {
  return db.prepare(`
    SELECT
      (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'lock_threshold') AS lockThreshold,
      (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'lock_seconds') AS lockSeconds,
      (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'access_ttl_seconds') AS accessTtlSeconds,
      (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'refresh_ttl_seconds') AS refreshTtlSeconds,
      (SELECT COALESCE(CAST(value AS INTEGER), ?) FROM settings WHERE key = 'upstream_timeout_ms') AS upstreamTimeoutMs,
      (SELECT COALESCE(CAST(value AS INTEGER), 90) FROM settings WHERE key = 'password_max_age_days') AS passwordMaxAgeDays,
      COALESCE(
        NULLIF(TRIM((SELECT value FROM settings WHERE key = 'provider_display_name')), ''),
        ?
      ) AS providerDisplayName
  `).get(FALLBACK_UPSTREAM_TIMEOUT_MS, DEFAULT_PROVIDER_DISPLAY_NAME) as SecuritySettings
}

/**
 * Read the effective provider display name for one model catalog request.
 * Missing, blank, or overlong legacy values fall back to the default name.
 * @param db - Open enterprise database.
 * @param fallback - Value used when the settings row is absent or invalid.
 * @returns The current provider display name.
 */
export function readProviderDisplayName(db: DatabaseSync, fallback: string = DEFAULT_PROVIDER_DISPLAY_NAME): string {
  const value = db.prepare("SELECT value FROM settings WHERE key = 'provider_display_name'").get()?.['value']
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed.length >= 1 && trimmed.length <= PROVIDER_DISPLAY_NAME_MAX_LENGTH ? trimmed : fallback
}

/**
 * Read the effective upstream request timeout for one gateway request.
 * @param db - Open enterprise database.
 * @param fallback - Value used when the settings row is absent.
 * @returns The timeout in milliseconds.
 */
export function readUpstreamTimeoutMs(db: DatabaseSync, fallback: number): number {
  const value = db.prepare("SELECT value FROM settings WHERE key = 'upstream_timeout_ms'").get()?.['value']
  const parsed = typeof value === 'string' ? Number(value) : NaN
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback
}

/**
 * Read the effective password maximum age in days for one authentication check.
 * Missing, non-integer, or out-of-range stored values fall back to 90 days.
 * @param db - Open enterprise database.
 * @param fallback - Value used when the settings row is absent or invalid.
 * @returns The password maximum age in days.
 */
export function readPasswordMaxAgeDays(db: DatabaseSync, fallback: number = DEFAULT_PASSWORD_MAX_AGE_DAYS): number {
  const value = db.prepare("SELECT value FROM settings WHERE key = 'password_max_age_days'").get()?.['value']
  const parsed = typeof value === 'string' ? Number(value) : NaN
  return Number.isSafeInteger(parsed) && parsed >= PASSWORD_MAX_AGE_DAYS_MIN && parsed <= PASSWORD_MAX_AGE_DAYS_MAX
    ? parsed
    : fallback
}

/**
 * Update the supplied runtime settings, inserting missing legacy rows and leaving other settings intact.
 * @param db - Open enterprise database in the settings transaction.
 * @param patch - Validated settings to update.
 */
export function writeSecuritySettings(db: DatabaseSync, patch: Partial<SecuritySettings>): void {
  const write = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  )
  for (const field of Object.keys(patch) as Array<keyof SecuritySettings>) {
    const value = patch[field]
    if (value !== undefined) write.run(RUNTIME_SETTING_KEYS[field], String(value))
  }
}

/** User profile and account controls shown in the administration list. */
export type AdminUser = {
  id: EnterpriseUserId
  username: string
  displayName: string
  employeeNo: string
  companyId: EnterpriseCompanyId
  company: string
  departmentId: EnterpriseDepartmentId
  department: string
  role: AuthUser['role']
  status: AuthUser['status']
  mustChangePassword: boolean
  failedAttempts: number
  lockedUntil: number | null
  createdAt: number
  updatedAt: number
}

type AdminUserRow = Omit<AdminUser, 'mustChangePassword'> & { mustChangePassword: number }

/** Resolved organization placement applied with a profile write. */
export type UserOrgPlacement = {
  companyId: EnterpriseCompanyId
  company: string
  departmentId: EnterpriseDepartmentId
  department: string
}

/** Profile fields editable through the administration API. */
export type UserProfilePatch = Partial<Pick<AdminUser, 'displayName' | 'employeeNo' | 'role'>> & Partial<UserOrgPlacement>

/** Filters accepted by the administration user list. */
export type AdminUserQuery = {
  search?: string
  companyId?: string
  departmentId?: string
}

const ADMIN_USER_COLUMNS = 'id, username, display_name AS displayName, employee_no AS employeeNo, company_id AS companyId, '
  + 'company, department_id AS departmentId, department, role, status, '
  + 'must_change_password AS mustChangePassword, failed_attempts AS failedAttempts, '
  + 'locked_until AS lockedUntil, created_at AS createdAt, updated_at AS updatedAt'

function adminUser(row: AdminUserRow): AdminUser {
  return { ...row, mustChangePassword: row.mustChangePassword === 1 }
}

/**
 * List profiles with optional literal substring and organization filters.
 * @param db - Open enterprise database.
 * @param query - Text matched against username, name, employee number, company, or
 *   department plus optional company and department scoping.
 * @returns Matching account views in username order.
 */
export function listAdminUsers(db: DatabaseSync, query: AdminUserQuery): AdminUser[] {
  const conditions: string[] = []
  const params: Record<string, string> = {}
  const search = query.search ?? ''
  if (search !== '') {
    params.q = search
    conditions.push('(instr(lower(username), lower(:q)) > 0 OR instr(lower(display_name), lower(:q)) > 0 '
      + 'OR instr(lower(employee_no), lower(:q)) > 0 OR instr(lower(company), lower(:q)) > 0 '
      + 'OR instr(lower(department), lower(:q)) > 0)')
  }
  if (query.companyId !== undefined && query.companyId !== '') {
    params.companyId = query.companyId
    conditions.push('company_id = :companyId')
  }
  if (query.departmentId !== undefined && query.departmentId !== '') {
    params.departmentId = query.departmentId
    conditions.push('department_id = :departmentId')
  }
  const where = conditions.length === 0 ? '' : ' WHERE ' + conditions.join(' AND ')
  const rows = db.prepare('SELECT ' + ADMIN_USER_COLUMNS + ' FROM users' + where + ' ORDER BY username')
    .all(params) as AdminUserRow[]
  return rows.map(adminUser)
}

/**
 * Read an account view by ID.
 * @param db - Open enterprise database.
 * @param id - The requested user.
 * @returns The user view if the account exists.
 */
export function readAdminUser(db: DatabaseSync, id: EnterpriseUserId): AdminUser | undefined {
  const row = db.prepare('SELECT ' + ADMIN_USER_COLUMNS + ' FROM users WHERE id = ?').get(id) as AdminUserRow | undefined
  return row === undefined ? undefined : adminUser(row)
}

/**
 * Find the ID of the account holding a username.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param username - The username to look up.
 * @returns The owning account ID, or undefined when the username is free.
 */
export function findUserIdByUsername(db: DatabaseSync, username: string): EnterpriseUserId | undefined {
  const id = db.prepare('SELECT id FROM users WHERE username = ?').get(username)?.['id']
  return typeof id === 'string' ? brandString<EnterpriseUserId>(id) : undefined
}

/**
 * Find the ID of the account holding an employee number.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param employeeNo - The employee number to look up.
 * @returns The owning account ID, or undefined when the employee number is free.
 */
export function findUserIdByEmployeeNo(db: DatabaseSync, employeeNo: string): EnterpriseUserId | undefined {
  const id = db.prepare('SELECT id FROM users WHERE employee_no = ?').get(employeeNo)?.['id']
  return typeof id === 'string' ? brandString<EnterpriseUserId>(id) : undefined
}

/** Input fields for inserting a five-field user. */
export type NewAdminUser = {
  username: string
  displayName: string
  employeeNo: string
} & UserOrgPlacement & { role: AdminUser['role'] }

/**
 * Insert a user requiring first change. The caller has verified that neither the
 * username nor the employee number is taken inside the same transaction.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param profile - Username, employee number, organization, and role fields.
 * @param hash - Salted initial credential hash.
 * @param now - Creation time in Unix milliseconds.
 * @param mustChangePassword - Whether the initial credential requires a first change.
 * @returns The inserted view.
 */
export function insertAdminUser(
  db: DatabaseSync, profile: NewAdminUser, hash: string, now: number, mustChangePassword = true,
): AdminUser {
  const id = brandString<EnterpriseUserId>('usr_' + randomBytes(16).toString('hex'))
  const row = db.prepare(
    'INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, '
      + 'password_hash, role, status, must_change_password, password_changed_at, created_at, updated_at) '
      + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?) RETURNING " + ADMIN_USER_COLUMNS,
  ).get(
    id, profile.username, profile.displayName, profile.employeeNo, profile.companyId, profile.company,
    profile.departmentId, profile.department, hash, profile.role, Number(mustChangePassword), now, now, now,
  ) as AdminUserRow
  return adminUser(row)
}

/**
 * Check for an active administrator other than the proposed target.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param id - The administrator who may lose the active role.
 * @returns Whether another active administrator remains.
 */
export function hasOtherActiveAdmin(db: DatabaseSync, id: EnterpriseUserId): boolean {
  return db.prepare("SELECT 1 FROM users WHERE id <> ? AND role = 'admin' AND status = 'active' LIMIT 1").get(id) !== undefined
}

/**
 * Replace selected profile fields, keeping the stored company and department name
 * snapshots in sync with the organization tables, and advance the access-token
 * version on role changes.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param current - The current account view read in that transaction.
 * @param patch - The selected profile fields with resolved organization placement.
 * @param now - Update time in Unix milliseconds.
 */
export function updateAdminUserProfile(db: DatabaseSync, current: AdminUser, patch: UserProfilePatch, now: number): void {
  const role = patch.role ?? current.role
  const companyId = patch.companyId ?? current.companyId
  const company = patch.company ?? current.company
  const departmentId = patch.departmentId ?? current.departmentId
  const department = patch.department ?? current.department
  db.prepare(
    'UPDATE users SET display_name = ?, employee_no = ?, company_id = ?, company = ?, department_id = ?, '
      + 'department = ?, role = ?, token_version = token_version + ?, updated_at = ? WHERE id = ?',
  ).run(patch.displayName ?? current.displayName, patch.employeeNo ?? current.employeeNo, companyId, company,
    departmentId, department, role, Number(role !== current.role), now, current.id)
}

/**
 * Write account status and revoke its refresh tokens when disabling it. Disabling also
 * advances the access-token version so tokens issued before the disable stay invalid
 * after the account is re-enabled.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param id - The target account.
 * @param status - The requested status.
 * @param now - Update and revocation time in Unix milliseconds.
 */
export function updateAdminUserStatus(db: DatabaseSync, id: EnterpriseUserId, status: AdminUser['status'], now: number): void {
  db.prepare('UPDATE users SET status = ?, token_version = token_version + ?, updated_at = ? WHERE id = ?')
    .run(status, Number(status === 'disabled'), now, id)
  if (status === 'disabled') revokeUserRefreshTokens(db, id, now)
}

function revokeUserRefreshTokens(db: DatabaseSync, id: EnterpriseUserId, now: number): void {
  db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, id)
}

/** Model configuration and the company grants applied by the gateway. */
export type ModelConfiguration = {
  id: string
  displayName: string | null
  description: string
  upstreamBaseUrl: string
  upstreamModel: string
  contextLength: number
  maxOutputTokens: number | null
  capabilities: { tools: boolean; image: boolean; reasoning: boolean }
  status: 'online' | 'offline'
  visibility: 'all' | 'companies'
  grants: string[]
}

/** A company name resolved for one granted company ID. */
export type GrantedCompany = { id: string; name: string }

/** Model configuration safe to return through management endpoints. */
export type AdminModel = ModelConfiguration & {
  hasUpstreamApiKey: boolean
  upstreamKeyLast4: string | null
  updatedAt: number
  grantedCompanies: GrantedCompany[]
}

type AdminModelRow = Omit<AdminModel, 'capabilities' | 'grants' | 'grantedCompanies' | 'hasUpstreamApiKey'> & {
  grants: string
  tools: number
  image: number
  reasoning: number
  hasUpstreamApiKey: number
}

const ADMIN_MODEL_COLUMNS = `
  id, display_name AS displayName, description, upstream_base_url AS upstreamBaseUrl, upstream_model AS upstreamModel,
  context_length AS contextLength, max_output_tokens AS maxOutputTokens,
  supports_tools AS tools, supports_image AS image, supports_reasoning AS reasoning, status, visibility, updated_at AS updatedAt,
  upstream_key_last4 AS upstreamKeyLast4, upstream_api_key IS NOT NULL AND length(upstream_api_key) > 0 AS hasUpstreamApiKey,
  (SELECT json_group_array(company_id ORDER BY company_id) FROM model_grants WHERE model_id = models.id) AS grants
`

function adminModel(row: AdminModelRow, companyNames: Map<string, string>): AdminModel {
  const { tools, image, reasoning, grants, hasUpstreamApiKey, ...model } = row
  const grantIds = JSON.parse(grants) as string[]
  return {
    ...model,
    hasUpstreamApiKey: hasUpstreamApiKey === 1,
    capabilities: { tools: tools === 1, image: image === 1, reasoning: reasoning === 1 },
    grants: grantIds,
    grantedCompanies: grantIds.map(id => ({ id, name: companyNames.get(id) ?? id })),
  }
}

/** Company ID to display-name lookup shared by the model management reads. */
function companyNameMap(db: DatabaseSync): Map<string, string> {
  return new Map(db.prepare('SELECT id, name FROM companies').all().map(row => [row['id'] as string, row['name'] as string]))
}

/**
 * Derive the masked upstream key suffix stored beside the credential.
 * @param key - Plaintext upstream credential kept strictly server-side.
 * @returns The last four characters, or null when the key is too short to mask.
 */
export function upstreamKeyLast4(key: string): string | null {
  return key.length >= 4 ? key.slice(-4) : null
}

/**
 * List model configuration and grants while projecting only masked key metadata.
 * @param db - Open enterprise database.
 * @returns The models ordered by public ID.
 */
export function listAdminModels(db: DatabaseSync): AdminModel[] {
  const rows = db.prepare('SELECT ' + ADMIN_MODEL_COLUMNS + ' FROM models ORDER BY id').all() as AdminModelRow[]
  const names = companyNameMap(db)
  return rows.map(row => adminModel(row, names))
}

/**
 * Read one model configuration and its grants.
 * @param db - Open enterprise database.
 * @param id - Public model ID.
 * @returns The masked model view, or undefined when the ID does not exist.
 */
export function readAdminModel(db: DatabaseSync, id: string): AdminModel | undefined {
  const row = db.prepare('SELECT ' + ADMIN_MODEL_COLUMNS + ' FROM models WHERE id = ?').get(id) as AdminModelRow | undefined
  return row === undefined ? undefined : adminModel(row, companyNameMap(db))
}

function replaceModelGrants(db: DatabaseSync, model: ModelConfiguration): void {
  db.prepare('DELETE FROM model_grants WHERE model_id = ?').run(model.id)
  if (model.visibility === 'all') return
  const insert = db.prepare('INSERT INTO model_grants (model_id, company_id) VALUES (?, ?)')
  for (const companyId of model.grants) insert.run(model.id, companyId)
}

function modelValues(model: ModelConfiguration, now: number) {
  return [
    model.displayName, model.description, model.upstreamBaseUrl, model.upstreamModel, model.contextLength, model.maxOutputTokens,
    Number(model.capabilities.tools), Number(model.capabilities.image), Number(model.capabilities.reasoning),
    model.status, model.visibility, now,
  ] as const
}

/**
 * Insert a model and grants, leaving a previously created model intact.
 * @param db - Open database in the caller's write transaction.
 * @param model - Validated model configuration and grants.
 * @param key - Credential for the inference provider.
 * @param now - Update time in Unix milliseconds.
 * @returns Whether this transaction inserted the model.
 */
export function insertAdminModel(db: DatabaseSync, model: ModelConfiguration, key: string, now: number): boolean {
  const result = db.prepare(`
    INSERT INTO models (id, upstream_api_key, upstream_key_last4, display_name, description, upstream_base_url, upstream_model,
      context_length, max_output_tokens, supports_tools, supports_image, supports_reasoning, status, visibility, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
  `).run(model.id, key, upstreamKeyLast4(key), ...modelValues(model, now))
  if (result.changes === 0) return false
  replaceModelGrants(db, model)
  return true
}

/**
 * Write updated configuration and grants, retaining the stored credential when omitted.
 * @param db - Open database in the caller's write transaction.
 * @param model - Validated configuration for the existing model.
 * @param key - Replacement inference credential, or undefined to keep the current credential.
 * @param now - Update time in Unix milliseconds.
 * @param clearKey - When true, explicitly clears the credential and masked suffix.
 */
export function updateAdminModel(
  db: DatabaseSync, model: ModelConfiguration, key: string | undefined, now: number, clearKey: boolean = false,
): void {
  if (clearKey) {
    db.prepare(`
      UPDATE models SET display_name = ?, description = ?, upstream_base_url = ?, upstream_model = ?, context_length = ?, max_output_tokens = ?,
        supports_tools = ?, supports_image = ?, supports_reasoning = ?, status = ?, visibility = ?, updated_at = ?,
        upstream_api_key = '', upstream_key_last4 = NULL WHERE id = ?
    `).run(...modelValues(model, now), model.id)
  } else {
    db.prepare(`
      UPDATE models SET display_name = ?, description = ?, upstream_base_url = ?, upstream_model = ?, context_length = ?, max_output_tokens = ?,
        supports_tools = ?, supports_image = ?, supports_reasoning = ?, status = ?, visibility = ?, updated_at = ?,
        upstream_api_key = COALESCE(?, upstream_api_key),
        upstream_key_last4 = COALESCE(?, upstream_key_last4) WHERE id = ?
    `).run(...modelValues(model, now), key ?? null, key === undefined ? null : upstreamKeyLast4(key), model.id)
  }
  replaceModelGrants(db, model)
}

/**
 * Synchronize the probed image capability and description of one stored model.
 * @param db - Open database in the caller's write transaction.
 * @param id - Public model ID.
 * @param update - Probed image support and the description to persist.
 * @param now - Update time in Unix milliseconds.
 * @returns Whether the model existed and was updated.
 */
export function updateModelProbeCapabilities(
  db: DatabaseSync, id: string, update: { image: boolean; description: string }, now: number,
): boolean {
  return db.prepare('UPDATE models SET supports_image = ?, description = ?, updated_at = ? WHERE id = ?')
    .run(Number(update.image), update.description, now, id).changes !== 0
}

/**
 * Delete one model and let SQLite cascade its grants.
 * @param db - Open database in the caller's write transaction.
 * @param id - Public model ID.
 * @returns Whether the model existed and was deleted.
 */
export function deleteAdminModel(db: DatabaseSync, id: string): boolean {
  return db.prepare('DELETE FROM models WHERE id = ?').run(id).changes !== 0
}

/** Stored administrative audit record safe to expose to the management UI. */
export type AdminAuditLogRecord = {
  id: number
  timestamp: number
  adminUserId: string
  adminUsername: string
  action: string
  targetId: string | null
  summary: string | null
  result: 'ok' | 'rejected'
  errorCode: string | null
}

/** A new audit record to persist. Never carries a password or API key. */
export type AdminAuditLogInsert = Omit<AdminAuditLogRecord, 'id'>

/**
 * Persist one administrative audit record in the caller's context.
 * @param db - Open enterprise database.
 * @param entry - Safe action metadata without credentials.
 */
export function insertAdminAuditLog(db: DatabaseSync, entry: AdminAuditLogInsert): void {
  db.prepare(`
    INSERT INTO admin_audit_logs (timestamp, admin_user_id, admin_username, action, target_id, summary, result, error_code)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(entry.timestamp, entry.adminUserId, entry.adminUsername, entry.action, entry.targetId, entry.summary,
    entry.result, entry.errorCode)
}

/** Public query filters supported by the audit log search API. */
export type AdminAuditLogQuery = {
  action?: string
  result?: 'ok' | 'rejected'
  adminUsername?: string
  keyword?: string
}

const AUDIT_LOG_COLUMNS = 'id, timestamp, admin_user_id AS adminUserId, admin_username AS adminUsername, action, '
  + 'target_id AS targetId, summary, result, error_code AS errorCode'

function auditLogWhere(query: AdminAuditLogQuery): { clause: string; params: string[] } {
  const conditions: string[] = []
  const params: string[] = []
  if (query.action !== undefined && query.action !== '') {
    conditions.push('action = ?')
    params.push(query.action)
  }
  if (query.result === 'ok' || query.result === 'rejected') {
    conditions.push('result = ?')
    params.push(query.result)
  }
  if (query.adminUsername !== undefined && query.adminUsername !== '') {
    conditions.push('admin_username = ?')
    params.push(query.adminUsername)
  }
  if (query.keyword !== undefined && query.keyword !== '') {
    conditions.push('(instr(lower(action), lower(?)) > 0 OR instr(lower(target_id), lower(?)) > 0 '
      + 'OR instr(lower(summary), lower(?)) > 0 OR instr(lower(admin_username), lower(?)) > 0)')
    params.push(query.keyword, query.keyword, query.keyword, query.keyword)
  }
  return { clause: conditions.length === 0 ? '' : ' WHERE ' + conditions.join(' AND '), params }
}

/**
 * Search administrative audit records.
 * @param db - Open enterprise database.
 * @param query - Public filters.
 * @param limit - Page size clamped to 1..200.
 * @param offset - Zero-based page offset.
 * @returns The matching records in newest-first order and the total count.
 */
export function queryAdminAuditLogs(
  db: DatabaseSync, query: AdminAuditLogQuery, limit: number, offset: number,
): { items: AdminAuditLogRecord[]; total: number } {
  const { clause, params } = auditLogWhere(query)
  const total = Number(
    db.prepare('SELECT COUNT(*) AS count FROM admin_audit_logs' + clause).get(...params)?.['count'],
  )
  const items = db.prepare(
    'SELECT ' + AUDIT_LOG_COLUMNS + ' FROM admin_audit_logs' + clause + ' ORDER BY id DESC LIMIT ? OFFSET ?',
  ).all(...params, Math.min(Math.max(1, limit), 200), Math.max(0, offset)) as AdminAuditLogRecord[]
  return { items, total }
}

/**
 * Read the most recent audit records.
 * @param db - Open enterprise database.
 * @param limit - Number of records to return.
 * @returns The newest records in newest-first order.
 */
export function recentAdminAuditLogs(db: DatabaseSync, limit: number): AdminAuditLogRecord[] {
  return db.prepare(
    'SELECT ' + AUDIT_LOG_COLUMNS + ' FROM admin_audit_logs ORDER BY id DESC LIMIT ?',
  ).all(Math.min(Math.max(1, limit), 100)) as AdminAuditLogRecord[]
}

/** Aggregated counts and queue entries backing the administrator overview. */
export type AdminOverviewData = {
  counts: {
    models: { total: number; online: number; offline: number }
    users: { total: number; active: number; locked: number; mustChangePassword: number }
    clientKeys: { active: number; latestUsedAt: number | null }
    refreshTokens: { active: number }
  }
  queue: {
    lockedAccounts: Array<{ userId: string; username: string; displayName: string; lockedUntil: number }>
    offlineModels: Array<{ id: string; displayName: string | null; updatedAt: number }>
    noOnlineModels: boolean
    activeAdminCount: number
    staleClientKeys: Array<{ id: string; name: string; lastUsedAt: number | null; createdAt: number }>
  }
}

/** Client keys unused for this long are reported as stale in the service queue. */
export const STALE_CLIENT_KEY_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Read the overview counts and service queue entries from one SQLite snapshot.
 * @param db - Open enterprise database.
 * @param now - Current time in Unix milliseconds.
 * @returns The aggregated management overview.
 */
export function readAdminOverview(db: DatabaseSync, now: number): AdminOverviewData {
  const models = db.prepare(
    "SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'online' THEN 1 ELSE 0 END) AS online, "
      + "SUM(CASE WHEN status = 'offline' THEN 1 ELSE 0 END) AS offline FROM models",
  ).get() as { total: number; online: number | null; offline: number | null }
  const users = db.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN locked_until IS NOT NULL AND locked_until > ? THEN 1 ELSE 0 END) AS locked,
      SUM(CASE WHEN must_change_password = 1 THEN 1 ELSE 0 END) AS mustChangePassword
    FROM users
  `).get(now) as { total: number; active: number | null; locked: number | null; mustChangePassword: number | null }
  const keys = db.prepare(
    "SELECT COUNT(*) AS active, MAX(last_used_at) AS latestUsedAt FROM client_keys WHERE status = 'active'",
  ).get() as { active: number; latestUsedAt: number | null }
  const refreshActive = db.prepare(`
    SELECT COUNT(*) AS active FROM refresh_tokens
    WHERE revoked_at IS NULL AND last_used_at + 1000 * (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'refresh_ttl_seconds') > ?
  `).get(now) as { active: number }
  const lockedAccounts = db.prepare(`
    SELECT id AS userId, username, display_name AS displayName, locked_until AS lockedUntil
    FROM users WHERE locked_until IS NOT NULL AND locked_until > ? ORDER BY locked_until DESC
  `).all(now) as AdminOverviewData['queue']['lockedAccounts']
  const offlineModels = db.prepare(`
    SELECT id, display_name AS displayName, updated_at AS updatedAt
    FROM models WHERE status = 'offline' ORDER BY updated_at DESC, id
  `).all() as AdminOverviewData['queue']['offlineModels']
  const activeAdminCount = Number(db.prepare(
    "SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND status = 'active'",
  ).get()?.['count'])
  const staleClientKeys = db.prepare(`
    SELECT id, name, last_used_at AS lastUsedAt, created_at AS createdAt
    FROM client_keys
    WHERE status = 'active' AND (
      (last_used_at IS NULL AND created_at < ?)
      OR (last_used_at IS NOT NULL AND last_used_at < ?)
    )
    ORDER BY COALESCE(last_used_at, created_at) ASC
  `).all(now - STALE_CLIENT_KEY_MS, now - STALE_CLIENT_KEY_MS) as AdminOverviewData['queue']['staleClientKeys']

  return {
    counts: {
      models: { total: models.total, online: models.online ?? 0, offline: models.offline ?? 0 },
      users: {
        total: users.total,
        active: users.active ?? 0,
        locked: users.locked ?? 0,
        mustChangePassword: users.mustChangePassword ?? 0,
      },
      clientKeys: { active: keys.active, latestUsedAt: keys.latestUsedAt },
      refreshTokens: { active: refreshActive.active },
    },
    queue: {
      lockedAccounts,
      offlineModels,
      noOnlineModels: (models.online ?? 0) === 0,
      activeAdminCount,
      staleClientKeys,
    },
  }
}

/**
 * Purge revoked and expired refresh tokens and count the remaining active rows.
 * @param db - Open enterprise database in the prune transaction.
 * @param now - Current time in Unix milliseconds.
 * @returns The number of purged rows and the remaining active rows.
 */
export function pruneRefreshTokens(db: DatabaseSync, now: number): { prunedCount: number; activeCount: number } {
  const prunedCount = Number(db.prepare(`
    DELETE FROM refresh_tokens
    WHERE revoked_at IS NOT NULL
       OR last_used_at + 1000 * (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'refresh_ttl_seconds') <= ?
  `).run(now).changes)
  const activeCount = Number((db.prepare(`
    SELECT COUNT(*) AS count FROM refresh_tokens
    WHERE revoked_at IS NULL AND last_used_at + 1000 * (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'refresh_ttl_seconds') > ?
  `).get(now) as { count: number | bigint })['count'])
  return { prunedCount, activeCount }
}

/** Upstream routing and credential for one stored model, read for probing. */
export type StoredUpstreamModel = {
  id: string
  upstreamBaseUrl: string
  upstreamApiKey: string
  upstreamModel: string
}

/**
 * Read the stored upstream routing and credential for one model.
 * @param db - Open enterprise database.
 * @param id - Public model ID.
 * @returns The routing record when the model exists.
 */
export function readStoredUpstreamModel(db: DatabaseSync, id: string): StoredUpstreamModel | undefined {
  return db.prepare(`
    SELECT id, upstream_base_url AS upstreamBaseUrl, upstream_api_key AS upstreamApiKey, upstream_model AS upstreamModel
    FROM models WHERE id = ?
  `).get(id) as StoredUpstreamModel | undefined
}

/**
 * List the upstream routing of every model on one gateway base URL.
 * @param db - Open enterprise database.
 * @param upstreamBaseUrl - Gateway base URL compared without trailing slashes.
 * @returns The routing records in model ID order.
 */
export function listStoredUpstreamModels(db: DatabaseSync, upstreamBaseUrl: string): StoredUpstreamModel[] {
  return db.prepare(`
    SELECT id, upstream_base_url AS upstreamBaseUrl, upstream_api_key AS upstreamApiKey, upstream_model AS upstreamModel
    FROM models WHERE rtrim(upstream_base_url, '/') = rtrim(?, '/') ORDER BY id
  `).all(upstreamBaseUrl) as StoredUpstreamModel[]
}

/**
 * Replace the upstream credential and masked suffix of the selected models.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param ids - Public model IDs whose key is rotated.
 * @param key - Replacement upstream credential.
 * @param last4 - Masked suffix derived from the replacement credential.
 * @param now - Update time in Unix milliseconds.
 * @returns The number of updated models.
 */
export function rotateUpstreamKeys(
  db: DatabaseSync, ids: readonly string[], key: string, last4: string | null, now: number,
): number {
  if (ids.length === 0) return 0
  const placeholders = ids.map(() => '?').join(', ')
  return Number(db.prepare(`
    UPDATE models SET upstream_api_key = ?, upstream_key_last4 = ?, updated_at = ?
    WHERE id IN (${placeholders})
  `).run(key, last4, now, ...ids).changes)
}
