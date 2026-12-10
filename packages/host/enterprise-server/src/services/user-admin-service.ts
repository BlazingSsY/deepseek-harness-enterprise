/** Manage account profiles, credentials, CSV imports, and administrative safety invariants. */
import type { DatabaseSync } from 'node:sqlite'
import { hashPasswordAsync } from '../crypto/password.ts'
import { parseUserCsv } from '../csv/user-csv.ts'
import {
  clearLoginFailures, findLoginUserById, hasOtherActiveAdmin, insertAdminUser, listAdminUsers, readAdminUser,
  replaceUserPassword, updateAdminUserProfile, updateAdminUserStatus, type AdminUser, type UserProfilePatch,
} from '../db/repository.ts'
import type { EnterpriseUserId } from '../types.ts'

/** Required fields for creating a user through JSON or CSV. */
export const USER_INPUT_FIELDS = ['username', 'displayName', 'company', 'department', 'password'] as const

type UserInputField = typeof USER_INPUT_FIELDS[number]
type NewUser = Record<UserInputField, string> & { role: AdminUser['role'] }

/** Management result after a database operation. */
export type UserAdminResult =
  | { kind: 'success'; user: AdminUser }
  | { kind: 'username_taken' | 'last_admin' | 'not_found' | 'service_unavailable' }

/**
 * Validate the five fields required to create an account and the optional role.
 * @param values - The fields submitted through JSON or CSV.
 * @returns The account input or the first invalid field.
 */
export function parseNewUser(values: Record<string, unknown>):
  | { kind: 'success'; input: NewUser }
  | { kind: 'invalid_request'; field: string } {
  const input: Record<UserInputField, string> = { username: '', displayName: '', company: '', department: '', password: '' }
  for (const field of USER_INPUT_FIELDS) {
    const value = values[field]
    if (typeof value !== 'string' || value.length === 0) return { kind: 'invalid_request', field }
    input[field] = value
  }
  const role = values['role']
  if (role !== undefined && role !== 'admin' && role !== 'user') return { kind: 'invalid_request', field: 'role' }
  return { kind: 'success', input: { ...input, role: role ?? 'user' } }
}

type CreateUserResult = { kind: 'success'; user: AdminUser } | { kind: 'username_taken' | 'service_unavailable' }

/** Row-level diagnostic returned for failed CSV user import rows. */
export type ImportRowError = { line: number; username: string } & (
  | { code: 'invalid_request'; field: string }
  | { code: 'username_taken' }
)

/** Outcome of a CSV bulk user import operation. */
export type UserImportResult =
  | { kind: 'success'; created: number; errors: ImportRowError[] }
  | { kind: 'invalid_request'; field: string }
  | { kind: 'service_unavailable' }

/** Applies user management writes to the enterprise account database. */
export class UserAdminService {
  private closing = false
  private readonly pending = new Set<Promise<unknown>>()

  /**
   * @param db - The enterprise server's open database.
   * @param now - The clock in Unix milliseconds.
   */
  constructor(private readonly db: DatabaseSync, private readonly now: () => number) {}

  /** Stop admitting writes and drain password hashes and their writes before database closure. */
  async close(): Promise<void> {
    this.closing = true
    await Promise.allSettled(this.pending)
  }

  /**
   * List account views matching the requested text.
   * @param search - The literal substring to search for.
   * @returns Matching user profiles.
   */
  list(search: string): AdminUser[] {
    return listAdminUsers(this.db, search)
  }

  /**
   * Create a user who must change their initial credential.
   * @param input - Validated profile fields and initial credential.
   * @returns The created user or the reason creation was refused.
   */
  create(input: NewUser): Promise<CreateUserResult> {
    return this.withPassword(input.password, (hash) => {
      const user = insertAdminUser(this.db, input, hash, this.now())
      return user === undefined ? { kind: 'username_taken' } : { kind: 'success', user }
    })
  }

  /**
   * Import accounts independently, preserving source record numbers in row errors.
   * @param csv - The CSV text submitted by an administrator.
   * @returns A summary of committed rows and public diagnostics.
   */
  async importCsv(csv: string): Promise<UserImportResult> {
    if (this.closing) return { kind: 'service_unavailable' }
    const records = parseUserCsv(csv)
    if (records === undefined) return { kind: 'invalid_request', field: 'csv' }
    const headers = records[0]?.map(header => header.trim()) ?? []
    const columns = USER_INPUT_FIELDS.map(field => ({ field, index: headers.indexOf(field) }))
    const missing = columns.find(column => column.index === -1)
    if (missing !== undefined) return { kind: 'invalid_request', field: missing.field }

    const errors: ImportRowError[] = []
    let created = 0
    for (let line = 1; line < records.length; line += 1) {
      const row = records[line]
      if (row === undefined || row.length === 0) continue
      const values = Object.fromEntries(columns.map(({ field, index }) => [field, row[index]] as const))
      const username = values['username'] ?? ''
      const parsed = parseNewUser(values)
      if (parsed.kind === 'invalid_request') {
        errors.push({ line, username, code: parsed.kind, field: parsed.field })
        continue
      }
      const result = await this.create(parsed.input)
      switch (result.kind) {
        case 'success':
          created += 1
          break
        case 'username_taken':
          errors.push({ line, username, code: result.kind })
          break
        case 'service_unavailable':
          return { kind: result.kind }
      }
    }
    return { kind: 'success', created, errors }
  }

  /**
   * Change the selected profile fields, preserving an active administrator.
   * @param id - The account to edit.
   * @param patch - The selected fields.
   * @returns The edited user or the reason the edit was refused.
   */
  edit(id: EnterpriseUserId, patch: UserProfilePatch): UserAdminResult {
    return this.write(() => {
      const user = readAdminUser(this.db, id)
      if (user === undefined) return { kind: 'not_found' }
      if (patch.role === 'user' && this.isLastActiveAdmin(user)) return { kind: 'last_admin' }
      updateAdminUserProfile(this.db, user, patch, this.now())
      return this.updatedUser(id)
    })
  }

  /**
   * Reset an account credential and revoke previously issued tokens.
   * @param id - The account to reset.
   * @param password - The requested replacement credential.
   * @param mustChangePassword - Whether the user must change it at next sign-in.
   * @returns The updated user or the reason the reset was refused.
   */
  resetPassword(id: EnterpriseUserId, password: string, mustChangePassword: boolean): Promise<UserAdminResult> {
    return this.withPassword(password, (hash) => {
      const user = findLoginUserById(this.db, id)
      if (user === undefined) return { kind: 'not_found' }
      replaceUserPassword(this.db, id, hash, user.tokenVersion + 1, this.now(), mustChangePassword)
      return this.updatedUser(id)
    })
  }

  /**
   * Change account status, preserving an active administrator.
   * @param id - The account to update.
   * @param status - The requested status.
   * @returns The updated user or the reason the change was refused.
   */
  setStatus(id: EnterpriseUserId, status: AdminUser['status']): UserAdminResult {
    return this.write(() => {
      const user = readAdminUser(this.db, id)
      if (user === undefined) return { kind: 'not_found' }
      if (status === 'disabled' && this.isLastActiveAdmin(user)) return { kind: 'last_admin' }
      updateAdminUserStatus(this.db, id, status, this.now())
      return this.updatedUser(id)
    })
  }

  /**
   * Clear the account's lock and failed-attempt counter.
   * @param id - The account to unlock.
   * @returns The updated user or the reason the change was refused.
   */
  unlock(id: EnterpriseUserId): UserAdminResult {
    return this.write(() => {
      if (readAdminUser(this.db, id) === undefined) return { kind: 'not_found' }
      clearLoginFailures(this.db, id)
      return this.updatedUser(id)
    })
  }

  private isLastActiveAdmin(user: AdminUser): boolean {
    return user.role === 'admin' && user.status === 'active' && !hasOtherActiveAdmin(this.db, user.id)
  }

  private updatedUser(id: EnterpriseUserId): UserAdminResult {
    const user = readAdminUser(this.db, id)
    if (user === undefined) throw new Error('Enterprise user disappeared within the management transaction')
    return { kind: 'success', user }
  }

  private async withPassword<Result extends UserAdminResult>(
    password: string, apply: (hash: string) => Result,
  ): Promise<Result | { kind: 'service_unavailable' }> {
    if (this.closing) return { kind: 'service_unavailable' }
    const operation = hashPasswordAsync(password).then(hash => this.transaction(() => apply(hash)))
    this.pending.add(operation)
    try {
      return await operation
    } finally {
      this.pending.delete(operation)
    }
  }

  private write(apply: () => UserAdminResult): UserAdminResult {
    if (this.closing) return { kind: 'service_unavailable' }
    return this.transaction(apply)
  }

  private transaction<Result extends UserAdminResult>(apply: () => Result): Result {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = apply()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }
}
