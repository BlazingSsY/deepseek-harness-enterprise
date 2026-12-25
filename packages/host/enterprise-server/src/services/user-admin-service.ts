/** Manage account profiles, credentials, bulk imports, and administrative safety invariants. */
import type { DatabaseSync } from 'node:sqlite'
import { hashPasswordAsync } from '../crypto/password.ts'
import { isValidPasswordLength, MAX_COMPANY_ID_LENGTH, MAX_USERNAME_LENGTH } from './auth-service.ts'
import { mapUserImportHeaders, parseUserCsv, USER_IMPORT_FIELDS, type UserImportField } from '../csv/user-csv.ts'
import {
  clearLoginFailures, findLoginUserById, findUserIdByEmployeeNo, findUserIdByUsername, hasOtherActiveAdmin,
  insertAdminUser, listAdminUsers, readAdminUser, replaceUserPassword, updateAdminUserProfile, updateAdminUserStatus,
  type AdminUser, type AdminUserQuery, type UserOrgPlacement, type UserProfilePatch,
} from '../db/repository.ts'
import { findCompanyByName, findDepartmentByName, insertDepartment, readCompany, readDepartment } from '../db/org-repository.ts'
import type { EnterpriseUserId } from '../types.ts'

/** Input accepted by user creation through JSON or bulk import. */
export type NewUserInput = {
  username: string
  displayName: string
  employeeNo: string
  companyId: string
  departmentId?: string
  departmentName?: string
  password: string
  role: AdminUser['role']
  mustChangePassword: boolean
}

/** Fields accepted by a user profile edit request. */
export type UserEditInput = {
  displayName?: string
  employeeNo?: string
  companyId?: string
  departmentId?: string
  departmentName?: string
  role?: AdminUser['role']
  status?: AdminUser['status']
  mustChangePassword?: boolean
}

/** Management result after a database operation. */
export type UserAdminResult =
  | { kind: 'success'; user: AdminUser }
  | {
    kind: 'username_taken' | 'employee_no_taken' | 'company_not_found' | 'invalid_department' | 'last_admin' | 'not_found' | 'service_unavailable'
  }
  | { kind: 'invalid_request'; field: string }

type CreateUserResult =
  | { kind: 'success'; user: AdminUser }
  | { kind: 'username_taken' | 'employee_no_taken' | 'company_not_found' | 'invalid_department' | 'service_unavailable' }

/** One parsed import row with its source line number. */
export interface UserImportRow {
  /** 1-based line number: the Excel row for `.xlsx`, the data row ordinal for CSV. */
  line: number
  /** The six canonical field values. */
  values: Record<UserImportField, string>
}

/** Row-level diagnostic returned for failed bulk import rows. */
export type ImportRowError = {
  line: number
  username: string
  employeeNo: string
  code: 'invalid_request' | 'username_taken' | 'employee_no_taken' | 'duplicate_username_in_file' | 'duplicate_employee_no_in_file' | 'company_not_found'
  field?: string
}

/** One row of the read-only import preview. */
export type ImportPreviewRow = {
  line: number
  username: string
  displayName: string
  employeeNo: string
  company: string
  department: string
  status: 'ok' | 'error'
  willCreateDepartment?: boolean
  code?: string
  field?: string
  message?: string
}

/** Outcome of a read-only import preview. */
export type UserPreviewResult =
  | { kind: 'success'; total: number; validCount: number; errorCount: number; rows: ImportPreviewRow[] }
  | { kind: 'invalid_request'; field: string }
  | { kind: 'service_unavailable' }

/** Outcome of a bulk user import operation. */
export type UserImportResult =
  | { kind: 'success'; created: number; errors: ImportRowError[] }
  | { kind: 'invalid_request'; field: string }
  | { kind: 'service_unavailable' }

const CHECK_MESSAGES: Record<string, string> = {
  invalid_request: '字段为空或格式无效',
  username_taken: '账号名已存在',
  employee_no_taken: '工号已存在',
  duplicate_username_in_file: '账号名在文件内重复',
  duplicate_employee_no_in_file: '工号在文件内重复',
  company_not_found: '单位不存在，请先在组织分级中创建该单位',
  username_whitespace: '账号名不能包含空白字符',
}

/** Whether a trimmed account name still contains internal whitespace. */
function hasInternalWhitespace(value: string): boolean {
  return /\s/u.test(value)
}

/**
 * Parse the JSON body of a user creation request.
 * @param values - The submitted fields.
 * @returns The validated input or the first invalid field.
 */
export function parseNewUser(values: Record<string, unknown>):
  | { kind: 'success'; input: NewUserInput }
  | { kind: 'invalid_request'; field: string } {
  const required: Record<'username' | 'displayName' | 'employeeNo' | 'companyId' | 'password', string> = {
    username: '', displayName: '', employeeNo: '', companyId: '', password: '',
  }
  for (const field of Object.keys(required) as Array<keyof typeof required>) {
    const value = values[field]
    if (typeof value !== 'string' || value.trim().length === 0) return { kind: 'invalid_request', field }
    required[field] = value.trim()
  }
  // The account name is the login credential: it is trimmed and may never
  // contain internal whitespace of any kind or exceed the shared length limit.
  if (required.username.length > MAX_USERNAME_LENGTH || hasInternalWhitespace(required.username)) {
    return { kind: 'invalid_request', field: 'username' }
  }
  if (required.companyId.length > MAX_COMPANY_ID_LENGTH) {
    return { kind: 'invalid_request', field: 'companyId' }
  }
  // The credential itself is kept verbatim (leading and trailing characters
  // included); only emptiness and the minimum length are validated.
  const submittedPassword = values['password']
  if (typeof submittedPassword !== 'string' || !isValidPasswordLength(submittedPassword)) {
    return { kind: 'invalid_request', field: 'password' }
  }
  const departmentId = values['departmentId']
  if (departmentId !== undefined && (typeof departmentId !== 'string' || departmentId.length === 0)) {
    return { kind: 'invalid_request', field: 'departmentId' }
  }
  const departmentName = values['departmentName']
  if (departmentName !== undefined && (typeof departmentName !== 'string' || departmentName.trim().length === 0)) {
    return { kind: 'invalid_request', field: 'departmentName' }
  }
  if ((departmentId === undefined || departmentId.length === 0)
    && (departmentName === undefined || departmentName.trim().length === 0)) {
    return { kind: 'invalid_request', field: 'departmentName' }
  }
  const role = values['role']
  if (role !== undefined && role !== 'admin' && role !== 'user') return { kind: 'invalid_request', field: 'role' }
  const mustChangePassword = values['mustChangePassword']
  if (mustChangePassword !== undefined && typeof mustChangePassword !== 'boolean') {
    return { kind: 'invalid_request', field: 'mustChangePassword' }
  }
  const input: NewUserInput = {
    username: required.username,
    displayName: required.displayName,
    employeeNo: required.employeeNo,
    companyId: required.companyId,
    ...(departmentId === undefined ? {} : { departmentId }),
    ...(departmentName === undefined ? {} : { departmentName: departmentName.trim() }),
    password: submittedPassword,
    role: role ?? 'user',
    mustChangePassword: mustChangePassword ?? true,
  }
  return { kind: 'success', input }
}

/** Parse CSV text into mapped import rows, a missing header field, or malformed text. */
function parseCsvRows(csv: string): { rows: UserImportRow[] } | { missing: UserImportField | 'csv' } {
  const records = parseUserCsv(csv)
  if (records === undefined) return { missing: 'csv' }
  const headers = (records[0] as string[]).map(header => header.trim())
  const mapped = mapUserImportHeaders(headers)
  if ('missing' in mapped) return mapped
  const rows: UserImportRow[] = []
  for (let index = 1; index < records.length; index += 1) {
    const record = records[index]
    if (record === undefined || record.length === 0) continue
    const values = {} as Record<UserImportField, string>
    for (const field of USER_IMPORT_FIELDS) {
      // The credential cell is preserved verbatim; every other field is trimmed.
      values[field] = field === 'password'
        ? (record[mapped[field]] ?? '')
        : (record[mapped[field]] ?? '').trim()
    }
    rows.push({ line: index, values })
  }
  return { rows }
}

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
   * List account views matching the requested filters.
   * @param query - Text search plus optional company and department scoping.
   * @returns Matching user profiles.
   */
  list(query: AdminUserQuery): AdminUser[] {
    return listAdminUsers(this.db, query)
  }

  /**
   * Create a user with the submitted five-field profile and initial credential.
   * @param input - Validated profile fields and initial credential.
   * @returns The created user or the reason creation was refused.
   */
  create(input: NewUserInput): Promise<CreateUserResult> {
    return this.withPassword(input.password, hash => this.write(() => {
      if (findUserIdByUsername(this.db, input.username) !== undefined) return { kind: 'username_taken' }
      if (findUserIdByEmployeeNo(this.db, input.employeeNo) !== undefined) return { kind: 'employee_no_taken' }
      const placement = this.resolvePlacement(input.companyId, input.departmentId, input.departmentName)
      if (placement.kind !== 'success') return placement
      const user = insertAdminUser(this.db, {
        username: input.username, displayName: input.displayName, employeeNo: input.employeeNo,
        companyId: placement.placement.companyId, company: placement.placement.company,
        departmentId: placement.placement.departmentId, department: placement.placement.department,
        role: input.role,
      }, hash, this.now(), input.mustChangePassword)
      return { kind: 'success', user }
    }))
  }

  /**
   * Import accounts row by row, preserving source record numbers in row errors.
   * Rows that duplicate an earlier row in the same file or conflict with a
   * stored account are reported; valid rows commit one transaction at a time
   * and auto-create their department under the existing company.
   * @param rows - Parsed rows in file order.
   * @returns A summary of committed rows and public diagnostics.
   */
  async importRows(rows: readonly UserImportRow[]): Promise<UserImportResult> {
    if (this.closing) return { kind: 'service_unavailable' }
    const errors: ImportRowError[] = []
    const seenUsernames = new Set<string>()
    const seenEmployeeNos = new Set<string>()
    let created = 0
    for (const row of rows) {
      const values = row.values
      const diagnostic = (code: ImportRowError['code'], field = ''): ImportRowError => ({
        line: row.line, username: values['username'], employeeNo: values['employeeNo'], code,
        ...(field === '' ? {} : { field }),
      })
      let failed: ImportRowError | undefined
      for (const field of USER_IMPORT_FIELDS) {
        if (values[field].trim() === '') failed = diagnostic('invalid_request', field)
        if (failed !== undefined) break
      }
      if (failed === undefined && values['password'].length < 8) failed = diagnostic('invalid_request', 'password')
      if (failed === undefined && hasInternalWhitespace(values['username'].trim())) {
        failed = diagnostic('invalid_request', 'username')
      }
      if (failed === undefined && seenUsernames.has(values['username'])) failed = diagnostic('duplicate_username_in_file')
      if (failed === undefined && seenEmployeeNos.has(values['employeeNo'])) failed = diagnostic('duplicate_employee_no_in_file')
      if (failed !== undefined) {
        errors.push(failed)
        continue
      }
      seenUsernames.add(values['username'])
      seenEmployeeNos.add(values['employeeNo'])
      const company = findCompanyByName(this.db, values['company'].trim())
      if (company === undefined) {
        errors.push(diagnostic('company_not_found', 'company'))
        continue
      }
      const result = await this.create({
        username: values['username'].trim(), displayName: values['displayName'].trim(), employeeNo: values['employeeNo'].trim(),
        companyId: company.id, departmentName: values['department'].trim(), password: values['password'],
        role: 'user', mustChangePassword: true,
      })
      switch (result.kind) {
        case 'success':
          created += 1
          break
        case 'service_unavailable':
          return { kind: 'service_unavailable' }
        case 'username_taken':
        case 'employee_no_taken':
          errors.push(diagnostic(result.kind))
          break
        default:
          errors.push(diagnostic('company_not_found', 'company'))
      }
    }
    return { kind: 'success', created, errors }
  }

  /**
   * Validate an upload read-only without writing any account or department.
   * @param rows - Parsed rows in file order.
   * @returns Per-row diagnostics including departments the import would create.
   */
  previewRows(rows: readonly UserImportRow[]): UserPreviewResult {
    if (this.closing) return { kind: 'service_unavailable' }
    const seenUsernames = new Set<string>()
    const seenEmployeeNos = new Set<string>()
    const preview: ImportPreviewRow[] = []
    for (const row of rows) {
      const values = row.values
      const base = {
        line: row.line,
        username: values['username'],
        displayName: values['displayName'],
        employeeNo: values['employeeNo'],
        company: values['company'],
        department: values['department'],
      }
      let failure: { code: string; field: string } | undefined
      for (const field of USER_IMPORT_FIELDS) {
        if (values[field].trim() === '') failure = { code: 'invalid_request', field }
        if (failure !== undefined) break
      }
      if (failure === undefined && values['password'].length < 8) failure = { code: 'invalid_request', field: 'password' }
      if (failure === undefined && hasInternalWhitespace(values['username'].trim())) {
        failure = { code: 'username_whitespace', field: 'username' }
      }
      if (failure === undefined && seenUsernames.has(values['username'])) failure = { code: 'duplicate_username_in_file', field: 'username' }
      if (failure === undefined && seenEmployeeNos.has(values['employeeNo'])) failure = { code: 'duplicate_employee_no_in_file', field: 'employeeNo' }
      if (failure === undefined && findUserIdByUsername(this.db, values['username'].trim()) !== undefined) {
        failure = { code: 'username_taken', field: 'username' }
      }
      if (failure === undefined && findUserIdByEmployeeNo(this.db, values['employeeNo'].trim()) !== undefined) {
        failure = { code: 'employee_no_taken', field: 'employeeNo' }
      }
      if (values['username'].trim() !== '') seenUsernames.add(values['username'].trim())
      if (values['employeeNo'].trim() !== '') seenEmployeeNos.add(values['employeeNo'].trim())
      if (failure !== undefined) {
        preview.push({ ...base, status: 'error', code: failure.code, field: failure.field, message: CHECK_MESSAGES[failure.code] as string })
        continue
      }
      const company = findCompanyByName(this.db, values['company'].trim())
      if (company === undefined) {
        preview.push({ ...base, status: 'error', code: 'company_not_found', field: 'company', message: CHECK_MESSAGES['company_not_found'] as string })
        continue
      }
      const department = findDepartmentByName(this.db, company.id, values['department'].trim())
      preview.push(department === undefined
        ? { ...base, status: 'ok', willCreateDepartment: true }
        : { ...base, status: 'ok' })
    }
    return {
      kind: 'success',
      total: preview.length,
      validCount: preview.filter(row => row.status === 'ok').length,
      errorCount: preview.filter(row => row.status === 'error').length,
      rows: preview,
    }
  }

  /**
   * Import accounts from CSV text, mapping the six template columns.
   * @param csv - The CSV text submitted by an administrator.
   * @returns A summary of committed rows and public diagnostics.
   */
  importCsv(csv: string): Promise<UserImportResult> {
    const parsed = parseCsvRows(csv)
    if ('missing' in parsed) return Promise.resolve({ kind: 'invalid_request', field: parsed.missing })
    return this.importRows(parsed.rows)
  }

  /**
   * Preview accounts from CSV text without writing.
   * @param csv - The CSV text submitted by an administrator.
   * @returns Per-row diagnostics.
   */
  previewCsv(csv: string): UserPreviewResult {
    const parsed = parseCsvRows(csv)
    if ('missing' in parsed) return { kind: 'invalid_request', field: parsed.missing }
    return this.previewRows(parsed.rows)
  }

  /**
   * Change the selected profile fields, preserving an active administrator.
   * @param id - The account to edit.
   * @param patch - The selected fields.
   * @returns The edited user or the reason the edit was refused.
   */
  edit(id: EnterpriseUserId, patch: UserEditInput): UserAdminResult {
    return this.write(() => {
      const user = readAdminUser(this.db, id)
      if (user === undefined) return { kind: 'not_found' }
      if ((patch.role === 'user' || patch.status === 'disabled') && this.isLastActiveAdmin(user)) {
        return { kind: 'last_admin' }
      }
      if (patch.employeeNo !== undefined && patch.employeeNo !== user.employeeNo
        && findUserIdByEmployeeNo(this.db, patch.employeeNo) !== undefined) {
        return { kind: 'employee_no_taken' }
      }
      const profile: UserProfilePatch = {}
      if (patch.displayName !== undefined) profile.displayName = patch.displayName
      if (patch.employeeNo !== undefined) profile.employeeNo = patch.employeeNo
      if (patch.role !== undefined) profile.role = patch.role
      const movesCompany = patch.companyId !== undefined && patch.companyId !== user.companyId
      const movesDepartment = patch.departmentId !== undefined || patch.departmentName !== undefined
      if (movesCompany || movesDepartment) {
        const targetCompanyId = patch.companyId ?? user.companyId
        const company = readCompany(this.db, targetCompanyId)
        if (company === undefined) return { kind: 'company_not_found' }
        const placement = this.resolvePlacement(company.id, patch.departmentId, patch.departmentName)
        if (placement.kind !== 'success') return placement
        profile.companyId = placement.placement.companyId
        profile.company = placement.placement.company
        profile.departmentId = placement.placement.departmentId
        profile.department = placement.placement.department
      }
      updateAdminUserProfile(this.db, user, profile, this.now())
      if (patch.status !== undefined && patch.status !== user.status) {
        updateAdminUserStatus(this.db, id, patch.status, this.now())
      }
      if (patch.mustChangePassword !== undefined) {
        setMustChangePassword(this.db, id, patch.mustChangePassword, this.now())
      }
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
    if (!isValidPasswordLength(password)) {
      return Promise.resolve({ kind: 'invalid_request', field: 'password' })
    }
    return this.withPassword(password, hash => this.write(() => {
      const user = findLoginUserById(this.db, id)
      if (user === undefined) return { kind: 'not_found' }
      replaceUserPassword(this.db, id, hash, user.tokenVersion + 1, this.now(), mustChangePassword)
      return this.updatedUser(id)
    }))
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

  /**
   * Read one export-ready account view.
   * @param id - The requested account.
   * @returns The account view when it exists.
   */
  get(id: EnterpriseUserId): AdminUser | undefined {
    return readAdminUser(this.db, id)
  }

  /**
   * Read the name of the first company, used by the import template example row.
   * @returns The company name, or undefined when no company exists yet.
   */
  firstCompanyName(): string | undefined {
    const name = this.db.prepare('SELECT name FROM companies ORDER BY sort_order ASC, name ASC LIMIT 1').get()?.['name']
    return typeof name === 'string' ? name : undefined
  }

  private resolvePlacement(
    companyId: string, departmentId: string | undefined, departmentName: string | undefined,
  ): { kind: 'success'; placement: UserOrgPlacement } | { kind: 'company_not_found' | 'invalid_department' } {
    const company = readCompany(this.db, companyId)
    if (company === undefined) return { kind: 'company_not_found' }
    if (departmentName !== undefined && departmentName !== '') {
      const department = findDepartmentByName(this.db, company.id, departmentName)
        ?? insertDepartment(this.db, company.id, { name: departmentName, sortOrder: 0 }, this.now())
      return {
        kind: 'success',
        placement: { companyId: company.id, company: company.name, departmentId: department.id, department: department.name },
      }
    }
    if (departmentId !== undefined && departmentId !== '') {
      const department = readDepartment(this.db, departmentId)
      if (department === undefined || department.companyId !== company.id) return { kind: 'invalid_department' }
      return {
        kind: 'success',
        placement: { companyId: company.id, company: company.name, departmentId: department.id, department: department.name },
      }
    }
    return { kind: 'invalid_department' }
  }

  private isLastActiveAdmin(user: AdminUser): boolean {
    return user.role === 'admin' && user.status === 'active' && !hasOtherActiveAdmin(this.db, user.id)
  }

  private updatedUser(id: EnterpriseUserId): UserAdminResult {
    const user = readAdminUser(this.db, id)
    if (user === undefined) throw new Error('Enterprise user disappeared within the management transaction')
    return { kind: 'success', user }
  }

  private async withPassword<Result>(password: string, apply: (hash: string) => Result): Promise<Result | { kind: 'service_unavailable' }> {
    if (this.closing) return { kind: 'service_unavailable' }
    const operation = hashPasswordAsync(password).then(apply)
    this.pending.add(operation)
    try {
      return await operation
    } finally {
      this.pending.delete(operation)
    }
  }

  private write<Result extends UserAdminResult | CreateUserResult>(apply: () => Result): Result {
    if (this.closing) return { kind: 'service_unavailable' } as Result
    return this.transaction(apply)
  }

  private transaction<Result>(apply: () => Result): Result {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = apply()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}

function setMustChangePassword(db: DatabaseSync, id: EnterpriseUserId, value: boolean, now: number): void {
  db.prepare('UPDATE users SET must_change_password = ?, updated_at = ? WHERE id = ?').run(Number(value), now, id)
}
