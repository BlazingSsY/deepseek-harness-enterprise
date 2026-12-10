/** Enterprise bootstrap records and SQL operations for authentication and model visibility. */
import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { hashPassword } from '../crypto/password.ts'
import type { ClientKeyId, EnterpriseUserId } from '../types.ts'

/**
 * Write the initial administrator and settings in the caller's transaction.
 * @param db - Open database with the v1 tables and an active bootstrap transaction.
 * @param username - Configured administrator username.
 * @param bootstrapPassword - Initial administrator credential.
 */
export function seedEnterpriseDb(db: DatabaseSync, username: string, bootstrapPassword: string): void {
  const passwordHash = hashPassword(bootstrapPassword)
  const id = brandString<EnterpriseUserId>('usr_' + randomBytes(16).toString('hex'))
  const now = Date.now()

  db.prepare(`
    INSERT INTO users (
      id, username, display_name, company, department, password_hash,
      role, status, must_change_password, created_at, updated_at
    ) VALUES (?, ?, ?, '', '', ?, 'admin', 'active', 1, ?, ?)
  `).run(id, username, username, passwordHash, now, now)

  db.prepare(`
    INSERT INTO settings (key, value) VALUES
      ('lock_threshold', '5'),
      ('lock_seconds', '900'),
      ('access_ttl_seconds', '900'),
      ('refresh_ttl_seconds', '2592000'),
      ('jwt_secret', ?)
  `).run(randomBytes(32).toString('hex'))
}

/** Stored account fields used for token issuance. */
export type AuthUser = {
  id: EnterpriseUserId
  username: string
  displayName: string
  company: string
  department: string
  status: 'active' | 'disabled'
  role: 'admin' | 'user'
  tokenVersion: number
}

/** Account and credential fields used to verify a login. */
export type LoginUser = AuthUser & {
  passwordHash: string
  mustChangePassword: number
  lockedUntil: number | null
}

/** Internal identifier of a stored refresh token. */
export type RefreshTokenId = Branded<'RefreshTokenId'>

const LOGIN_COLUMNS = 'id, username, display_name AS displayName, company, department, password_hash AS passwordHash, status, role, '
  + 'must_change_password AS mustChangePassword, locked_until AS lockedUntil, token_version AS tokenVersion'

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
 * Count a failed verification and set a lock if it crosses the threshold.
 * @param db - Open enterprise database in the credential verification transaction.
 * @param userId - User whose password was rejected.
 * @param threshold - Failure count that triggers a lock.
 * @param now - Current time in Unix milliseconds.
 * @param lockedUntil - New lock deadline in Unix milliseconds.
 */
export function recordLoginFailure(
  db: DatabaseSync, userId: EnterpriseUserId, threshold: number, now: number, lockedUntil: number,
): void {
  db.prepare(
    'UPDATE users SET failed_attempts = failed_attempts + 1, locked_until = CASE '
      + 'WHEN locked_until > ? THEN locked_until WHEN failed_attempts + 1 >= ? THEN ? ELSE locked_until END WHERE id = ?',
  ).run(now, threshold, lockedUntil, userId)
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
 * @returns The ID of the inserted refresh token row.
 */
export function insertRefreshToken(db: DatabaseSync, userId: EnterpriseUserId, tokenHash: string, now: number): RefreshTokenId {
  const id = brandString<RefreshTokenId>('rt_' + randomBytes(16).toString('hex'))
  db.prepare('INSERT INTO refresh_tokens (id, user_id, token_hash, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, userId, tokenHash, now, now)
  return id
}

type RefreshRecord = AuthUser & {
  refreshId: RefreshTokenId
  lastUsedAt: number
  revokedAt: number | null
}

/**
 * Read a refresh token and its current account in the caller's transaction.
 * @param db - Open enterprise database.
 * @param tokenHash - SHA-256 digest of the submitted token, encoded as hex.
 * @returns The refresh record if the digest exists.
 */
export function findRefreshToken(db: DatabaseSync, tokenHash: string): RefreshRecord | undefined {
  return db.prepare(
    'SELECT u.id, u.username, u.display_name AS displayName, u.company, u.department, u.status, u.role, '
      + 'u.token_version AS tokenVersion, t.id AS refreshId, t.last_used_at AS lastUsedAt, t.revoked_at AS revokedAt '
      + 'FROM refresh_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?',
  ).get(tokenHash) as RefreshRecord | undefined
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
    'UPDATE users SET password_hash = ?, must_change_password = ?, failed_attempts = 0, locked_until = NULL, '
      + 'token_version = ?, updated_at = ? WHERE id = ?',
  ).run(passwordHash, Number(mustChangePassword), tokenVersion, now, userId)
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
 * @returns The current department, status and token version, or undefined if the account is absent.
 */
export function findGatewayAccount(
  db: DatabaseSync, userId: EnterpriseUserId,
): Pick<AuthUser, 'department' | 'status' | 'tokenVersion'> | undefined {
  return db.prepare('SELECT department, status, token_version AS tokenVersion FROM users WHERE id = ?').get(userId) as
    Pick<AuthUser, 'department' | 'status' | 'tokenVersion'> | undefined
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
  contextLength: number
  maxOutputTokens: number | null
  supportsTools: number
  supportsImage: number
  supportsReasoning: number
}

const VISIBLE_MODEL_FILTER = `
  model.status = 'online' AND (
    model.visibility = 'all'
    OR (model.visibility = 'departments' AND EXISTS (
      SELECT 1 FROM model_grants AS grant_row
      WHERE grant_row.model_id = model.id AND grant_row.kind = 'department' AND grant_row.value = ?
    ))
    OR (model.visibility = 'users' AND EXISTS (
      SELECT 1 FROM model_grants AS grant_row
      WHERE grant_row.model_id = model.id AND grant_row.kind = 'user' AND grant_row.value = ?
    ))
  )
`

/**
 * Read public metadata for visible online models from one SQLite snapshot.
 * @param db - Open enterprise database.
 * @param userId - Account eligible for user grants.
 * @param department - Current department eligible for department grants.
 * @returns Rows in model ID order containing display, limit and capability fields.
 */
export function listVisibleModels(db: DatabaseSync, userId: EnterpriseUserId, department: string): VisibleModelRow[] {
  return db.prepare(`
    SELECT model.id, model.display_name AS displayName, model.context_length AS contextLength,
      model.max_output_tokens AS maxOutputTokens, model.supports_tools AS supportsTools,
      model.supports_image AS supportsImage, model.supports_reasoning AS supportsReasoning
    FROM models AS model
    WHERE ${VISIBLE_MODEL_FILTER}
    ORDER BY model.id ASC
  `).all(department, userId) as VisibleModelRow[]
}

/** Upstream endpoint and credentials resolved for an authorized chat model. */
export interface UpstreamModelTarget {
  /** Public model identifier. */
  id: string
  /** Upstream OpenAI-compatible base URL. */
  upstreamBaseUrl: string
  /** Upstream bearer credential kept strictly server-side. */
  upstreamApiKey: string
  /** Model identifier forwarded in the upstream payload. */
  upstreamModel: string
}

/**
 * Read fresh upstream routing and credentials for a visible online model.
 * @param db - Open enterprise database.
 * @param modelId - Requested public model identifier.
 * @param userId - Account eligible for explicit user grants.
 * @param department - Current department eligible for department grants.
 * @returns Upstream target details when the model is online and visible, or undefined otherwise.
 */
export function findVisibleUpstreamModel(
  db: DatabaseSync, modelId: string, userId: EnterpriseUserId, department: string,
): UpstreamModelTarget | undefined {
  return db.prepare(`
    SELECT model.id, model.upstream_base_url AS upstreamBaseUrl,
      model.upstream_api_key AS upstreamApiKey, model.upstream_model AS upstreamModel
    FROM models AS model
    WHERE model.id = ? AND (${VISIBLE_MODEL_FILTER})
  `).get(modelId, department, userId) as UpstreamModelTarget | undefined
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
} as const

/** The security settings that administrators can read and modify. */
export type SecuritySettings = Record<keyof typeof SECURITY_SETTING_KEYS, number>

/**
 * Read all four policy settings from one SQLite snapshot.
 * @param db - Open enterprise database.
 * @returns The current numeric security settings.
 */
export function readSecuritySettings(db: DatabaseSync): SecuritySettings {
  return db.prepare(`
    SELECT
      (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'lock_threshold') AS lockThreshold,
      (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'lock_seconds') AS lockSeconds,
      (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'access_ttl_seconds') AS accessTtlSeconds,
      (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'refresh_ttl_seconds') AS refreshTtlSeconds
  `).get() as SecuritySettings
}

/**
 * Update the supplied security settings, leaving other settings intact.
 * @param db - Open enterprise database in the settings transaction.
 * @param patch - Validated numeric settings to update.
 */
export function writeSecuritySettings(db: DatabaseSync, patch: Partial<SecuritySettings>): void {
  const write = db.prepare('UPDATE settings SET value = ? WHERE key = ?')
  for (const field of Object.keys(patch) as Array<keyof SecuritySettings>) {
    const value = patch[field]
    if (value !== undefined) write.run(String(value), SECURITY_SETTING_KEYS[field])
  }
}

/** User profile and account controls shown in the administration list. */
export type AdminUser = {
  id: EnterpriseUserId
  username: string
  displayName: string
  company: string
  department: string
  role: AuthUser['role']
  status: AuthUser['status']
  mustChangePassword: boolean
  lockedUntil: number | null
  createdAt: number
  updatedAt: number
}

type AdminUserRow = Omit<AdminUser, 'mustChangePassword'> & { mustChangePassword: number }

/** Profile fields editable through the administration API. */
export type UserProfilePatch = Partial<Pick<AdminUser, 'displayName' | 'company' | 'department' | 'role'>>

const ADMIN_USER_COLUMNS = 'id, username, display_name AS displayName, company, department, role, status, '
  + 'must_change_password AS mustChangePassword, locked_until AS lockedUntil, created_at AS createdAt, updated_at AS updatedAt'

function adminUser(row: AdminUserRow): AdminUser {
  return { ...row, mustChangePassword: row.mustChangePassword === 1 }
}

/**
 * List profiles with an optional literal substring filter.
 * @param db - Open enterprise database.
 * @param search - Text to match against username, name, company, or department.
 * @returns Matching account views in username order.
 */
export function listAdminUsers(db: DatabaseSync, search: string): AdminUser[] {
  const rows = (search === ''
    ? db.prepare('SELECT ' + ADMIN_USER_COLUMNS + ' FROM users ORDER BY username').all()
    : db.prepare(
      'SELECT ' + ADMIN_USER_COLUMNS + ' FROM users '
        + 'WHERE instr(lower(username), lower(:q)) > 0 OR instr(lower(display_name), lower(:q)) > 0 '
        + 'OR instr(lower(company), lower(:q)) > 0 OR instr(lower(department), lower(:q)) > 0 ORDER BY username',
    ).all({ q: search })) as AdminUserRow[]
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
 * Insert a user requiring first change. An existing username keeps its row intact.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param profile - Username, role and display fields.
 * @param hash - Salted initial credential hash.
 * @param now - Creation time in Unix milliseconds.
 * @returns The inserted view, or undefined if the username is taken.
 */
export function insertAdminUser(
  db: DatabaseSync, profile: Pick<AdminUser, 'username' | 'displayName' | 'company' | 'department' | 'role'>,
  hash: string, now: number,
): AdminUser | undefined {
  const id = brandString<EnterpriseUserId>('usr_' + randomBytes(16).toString('hex'))
  const row = db.prepare(
    'INSERT INTO users (id, username, display_name, company, department, password_hash, role, status, '
      + "must_change_password, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?) "
      + 'ON CONFLICT(username) DO NOTHING RETURNING ' + ADMIN_USER_COLUMNS,
  ).get(
    id, profile.username, profile.displayName, profile.company, profile.department, hash, profile.role, now, now,
  ) as AdminUserRow | undefined
  return row === undefined ? undefined : adminUser(row)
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
 * Replace selected profile fields and advance the access-token version on role changes.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param current - The current account view read in that transaction.
 * @param patch - The selected profile fields.
 * @param now - Update time in Unix milliseconds.
 */
export function updateAdminUserProfile(db: DatabaseSync, current: AdminUser, patch: UserProfilePatch, now: number): void {
  const role = patch.role ?? current.role
  db.prepare(
    'UPDATE users SET display_name = ?, company = ?, department = ?, role = ?, '
      + 'token_version = token_version + ?, updated_at = ? WHERE id = ?',
  ).run(patch.displayName ?? current.displayName, patch.company ?? current.company, patch.department ?? current.department,
    role, Number(role !== current.role), now, current.id)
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

/** Model configuration and the grants applied by the gateway. */
export type ModelConfiguration = {
  id: string
  displayName: string | null
  upstreamBaseUrl: string
  upstreamModel: string
  contextLength: number
  maxOutputTokens: number | null
  capabilities: { tools: boolean; image: boolean; reasoning: boolean }
  status: 'online' | 'offline'
  visibility: 'all' | 'departments' | 'users'
  grants: string[]
}

/** Model configuration safe to return through management endpoints. */
export type AdminModel = ModelConfiguration & {
  upstreamApiKeySet: true
  upstreamApiKeyLast4: string
  updatedAt: number
}

type AdminModelRow = Omit<AdminModel, 'upstreamApiKeySet' | 'capabilities' | 'grants'> & {
  grants: string
  tools: number
  image: number
  reasoning: number
}

const ADMIN_MODEL_COLUMNS = `
  id, display_name AS displayName, upstream_base_url AS upstreamBaseUrl, upstream_model AS upstreamModel,
  context_length AS contextLength, max_output_tokens AS maxOutputTokens,
  supports_tools AS tools, supports_image AS image, supports_reasoning AS reasoning, status, visibility, updated_at AS updatedAt,
  CASE WHEN length(upstream_api_key) <= 4 THEN '****' ELSE substr(upstream_api_key, -4) END AS upstreamApiKeyLast4,
  (SELECT json_group_array(value ORDER BY value) FROM model_grants WHERE model_id = models.id) AS grants
`

function adminModel(row: AdminModelRow): AdminModel {
  const { tools, image, reasoning, grants, ...model } = row
  return {
    ...model,
    upstreamApiKeySet: true,
    capabilities: { tools: tools === 1, image: image === 1, reasoning: reasoning === 1 },
    grants: JSON.parse(grants) as string[],
  }
}

/**
 * List model configuration and grants while projecting only masked key metadata.
 * @param db - Open enterprise database.
 * @returns The models ordered by public ID.
 */
export function listAdminModels(db: DatabaseSync): AdminModel[] {
  const rows = db.prepare('SELECT ' + ADMIN_MODEL_COLUMNS + ' FROM models ORDER BY id').all() as AdminModelRow[]
  return rows.map(adminModel)
}

/**
 * Read one model configuration and its grants.
 * @param db - Open enterprise database.
 * @param id - Public model ID.
 * @returns The masked model view, or undefined when the ID does not exist.
 */
export function readAdminModel(db: DatabaseSync, id: string): AdminModel | undefined {
  const row = db.prepare('SELECT ' + ADMIN_MODEL_COLUMNS + ' FROM models WHERE id = ?').get(id) as AdminModelRow | undefined
  return row === undefined ? undefined : adminModel(row)
}

function replaceModelGrants(db: DatabaseSync, model: ModelConfiguration): void {
  db.prepare('DELETE FROM model_grants WHERE model_id = ?').run(model.id)
  if (model.visibility === 'all') return
  const kind = model.visibility === 'departments' ? 'department' : 'user'
  const insert = db.prepare('INSERT INTO model_grants (model_id, kind, value) VALUES (?, ?, ?)')
  for (const value of model.grants) insert.run(model.id, kind, value)
}

function modelValues(model: ModelConfiguration, now: number) {
  return [
    model.displayName, model.upstreamBaseUrl, model.upstreamModel, model.contextLength, model.maxOutputTokens,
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
    INSERT INTO models (id, upstream_api_key, display_name, upstream_base_url, upstream_model, context_length, max_output_tokens,
      supports_tools, supports_image, supports_reasoning, status, visibility, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
  `).run(model.id, key, ...modelValues(model, now))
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
 */
export function updateAdminModel(db: DatabaseSync, model: ModelConfiguration, key: string | undefined, now: number): void {
  db.prepare(`
    UPDATE models SET display_name = ?, upstream_base_url = ?, upstream_model = ?, context_length = ?, max_output_tokens = ?,
      supports_tools = ?, supports_image = ?, supports_reasoning = ?, status = ?, visibility = ?, updated_at = ?,
      upstream_api_key = COALESCE(?, upstream_api_key) WHERE id = ?
  `).run(...modelValues(model, now), key ?? null, model.id)
  replaceModelGrants(db, model)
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
