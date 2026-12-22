/** SQL operations for the company tree, departments, and company-scoped model grants. */
import type { DatabaseSync } from 'node:sqlite'
import { brandString } from '@deepseek-ai/dsh-brand'
import { newCompanyId, newDepartmentId } from './repository.ts'
import { DEFAULT_COMPANY_NAME } from './schema.ts'
import type { EnterpriseCompanyId, EnterpriseDepartmentId } from '../types.ts'

/** A department inside one company as rendered by the organization tree. */
export type OrgDepartmentRecord = {
  id: EnterpriseDepartmentId
  companyId: EnterpriseCompanyId
  name: string
  sortOrder: number
  userCount: number
}

/** A company node as rendered by the organization tree. */
export type OrgCompanyRecord = {
  id: EnterpriseCompanyId
  name: string
  parentId: string | null
  sortOrder: number
  userCount: number
  departments: OrgDepartmentRecord[]
  grantedModelIds: string[]
  createdAt: number
  updatedAt: number
}

/** Stored company row. */
export type CompanyRecord = {
  id: EnterpriseCompanyId
  name: string
  parentId: string | null
  sortOrder: number
  createdAt: number
  updatedAt: number
}

/** Stored department row. */
export type DepartmentRecord = {
  id: EnterpriseDepartmentId
  companyId: EnterpriseCompanyId
  name: string
  sortOrder: number
  createdAt: number
  updatedAt: number
}

type CompanyRow = Omit<CompanyRecord, 'id' | 'parentId'> & { id: string; parentId: string | null }
type DepartmentRow = Omit<DepartmentRecord, 'id' | 'companyId'> & { id: string; companyId: string }

const COMPANY_COLUMNS = 'id, name, parent_id AS parentId, sort_order AS sortOrder, created_at AS createdAt, updated_at AS updatedAt'
const DEPARTMENT_COLUMNS = 'id, company_id AS companyId, name, sort_order AS sortOrder, created_at AS createdAt, updated_at AS updatedAt'

function company(row: CompanyRow): CompanyRecord {
  return { ...row, id: brandString<EnterpriseCompanyId>(row.id) }
}

function department(row: DepartmentRow): DepartmentRecord {
  return { ...row, id: brandString<EnterpriseDepartmentId>(row.id), companyId: brandString<EnterpriseCompanyId>(row.companyId) }
}

/**
 * Read one company by ID.
 * @param db - Open enterprise database.
 * @param id - The requested company.
 * @returns The company row, or undefined when it does not exist.
 */
export function readCompany(db: DatabaseSync, id: string): CompanyRecord | undefined {
  const row = db.prepare('SELECT ' + COMPANY_COLUMNS + ' FROM companies WHERE id = ?').get(id) as CompanyRow | undefined
  return row === undefined ? undefined : company(row)
}

/**
 * Read one company by its unique name.
 * @param db - Open enterprise database.
 * @param name - The exact company name.
 * @returns The company row, or undefined when no company carries the name.
 */
export function findCompanyByName(db: DatabaseSync, name: string): CompanyRecord | undefined {
  const row = db.prepare('SELECT ' + COMPANY_COLUMNS + ' FROM companies WHERE name = ?').get(name) as CompanyRow | undefined
  return row === undefined ? undefined : company(row)
}

/**
 * Check whether another company already holds a name.
 * @param db - Open enterprise database.
 * @param name - The candidate name.
 * @param excludeId - Company whose own row is exempt from the check.
 * @returns Whether the name is taken.
 */
export function companyNameTaken(db: DatabaseSync, name: string, excludeId?: string): boolean {
  return excludeId === undefined
    ? db.prepare('SELECT 1 FROM companies WHERE name = ? LIMIT 1').get(name) !== undefined
    : db.prepare('SELECT 1 FROM companies WHERE name = ? AND id <> ? LIMIT 1').get(name, excludeId) !== undefined
}

/**
 * List every company ordered for tree rendering.
 * @param db - Open enterprise database.
 * @returns Companies in `sort_order ASC, name ASC` order.
 */
export function listCompanies(db: DatabaseSync): CompanyRecord[] {
  return (db.prepare('SELECT ' + COMPANY_COLUMNS + ' FROM companies ORDER BY sort_order ASC, name ASC').all() as CompanyRow[])
    .map(company)
}

/** Public sign-in company option carrying only the id and pure name. */
export type CompanyOption = {
  id: EnterpriseCompanyId
  name: string
}

/**
 * List every company as a public sign-in option in deterministic root-first tree order.
 * Siblings and roots follow `sort_order ASC, name ASC`; each parent precedes its descendants.
 * Rows unreachable from a root (referential anomalies) are appended in list order.
 * @param db - Open enterprise database.
 * @returns Company options with pure names only, without any tier or level labels.
 */
export function listCompanyOptions(db: DatabaseSync): CompanyOption[] {
  const records = listCompanies(db)
  const children = new Map<string, CompanyRecord[]>()
  for (const record of records) {
    const list = children.get(record.parentId ?? '') ?? []
    list.push(record)
    children.set(record.parentId ?? '', list)
  }
  const ordered: CompanyRecord[] = []
  const seen = new Set<string>()
  const visit = (parentId: string): void => {
    for (const record of children.get(parentId) ?? []) {
      if (seen.has(record.id)) continue
      seen.add(record.id)
      ordered.push(record)
      visit(record.id)
    }
  }
  visit('')
  for (const record of records) {
    if (!seen.has(record.id)) {
      seen.add(record.id)
      ordered.push(record)
    }
  }
  return ordered
    .filter(record => record.name !== DEFAULT_COMPANY_NAME)
    .map(record => ({ id: record.id, name: record.name }))
}

/**
 * Insert a new company.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param input - Trimmed name, optional parent, and sort order.
 * @param now - Creation time in Unix milliseconds.
 * @returns The created company.
 */
export function insertCompany(
  db: DatabaseSync, input: { name: string; parentId: string | null; sortOrder: number }, now: number,
): CompanyRecord {
  const id = newCompanyId()
  db.prepare('INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, input.name, input.parentId, input.sortOrder, now, now)
  return { id, name: input.name, parentId: input.parentId, sortOrder: input.sortOrder, createdAt: now, updatedAt: now }
}

/**
 * Check whether one company is the candidate parent's own descendant (or itself),
 * which would make the requested move a cycle.
 * @param db - Open enterprise database.
 * @param companyId - Company whose parent is about to change.
 * @param candidateParentId - The requested new parent.
 * @returns Whether assigning that parent would create a cycle.
 */
export function wouldCreateCompanyCycle(db: DatabaseSync, companyId: string, candidateParentId: string): boolean {
  let current: string | null = candidateParentId
  const readParent = db.prepare('SELECT parent_id FROM companies WHERE id = ?')
  while (current !== null) {
    if (current === companyId) return true
    current = (readParent.get(current)?.['parent_id'] as string | null | undefined) ?? null
  }
  return false
}

/**
 * Update a company's name, parent, or sort order. Renaming synchronizes the
 * stored company name snapshot on every linked user.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param current - The company row read in the same transaction.
 * @param patch - The changed fields.
 * @param now - Update time in Unix milliseconds.
 * @returns The updated company.
 */
export function updateCompany(
  db: DatabaseSync, current: CompanyRecord, patch: { name?: string; parentId?: string | null; sortOrder?: number }, now: number,
): CompanyRecord {
  const name = patch.name ?? current.name
  const parentId = patch.parentId !== undefined ? patch.parentId : current.parentId
  const sortOrder = patch.sortOrder ?? current.sortOrder
  db.prepare('UPDATE companies SET name = ?, parent_id = ?, sort_order = ?, updated_at = ? WHERE id = ?')
    .run(name, parentId, sortOrder, now, current.id)
  if (name !== current.name) {
    db.prepare('UPDATE users SET company = ? WHERE company_id = ?').run(name, current.id)
  }
  return { ...current, name, parentId, sortOrder, updatedAt: now }
}

/**
 * Count the child companies and assigned users of one company.
 * @param db - Open enterprise database.
 * @param id - The inspected company.
 * @returns Both reference counts used by delete protection.
 */
export function countCompanyReferences(db: DatabaseSync, id: string): { children: number; users: number } {
  const children = Number(db.prepare('SELECT COUNT(*) AS count FROM companies WHERE parent_id = ?').get(id)?.['count'])
  const users = Number(db.prepare('SELECT COUNT(*) AS count FROM users WHERE company_id = ?').get(id)?.['count'])
  return { children, users }
}

/**
 * Delete one verified-empty company together with its (empty) departments and
 * model grants inside the caller's transaction.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param id - The company to delete.
 */
export function deleteCompany(db: DatabaseSync, id: string): void {
  db.prepare('DELETE FROM departments WHERE company_id = ?').run(id)
  db.prepare('DELETE FROM model_grants WHERE company_id = ?').run(id)
  db.prepare('DELETE FROM companies WHERE id = ?').run(id)
}

/**
 * List the departments of one company with their assigned user counts.
 * @param db - Open enterprise database.
 * @param companyId - The owning company.
 * @returns Departments in `sort_order ASC, name ASC` order.
 */
export function listCompanyDepartments(db: DatabaseSync, companyId: string): Array<DepartmentRecord & { userCount: number }> {
  const rows = db.prepare(`
    SELECT d.id, d.company_id AS companyId, d.name, d.sort_order AS sortOrder, d.created_at AS createdAt, d.updated_at AS updatedAt,
      (SELECT COUNT(*) FROM users WHERE users.department_id = d.id) AS userCount
    FROM departments AS d WHERE d.company_id = ? ORDER BY d.sort_order ASC, d.name ASC
  `).all(companyId) as Array<DepartmentRow & { userCount: number }>
  return rows.map(row => ({ ...department(row), userCount: row.userCount }))
}

/**
 * Read one department by ID.
 * @param db - Open enterprise database.
 * @param id - The requested department.
 * @returns The department row, or undefined when it does not exist.
 */
export function readDepartment(db: DatabaseSync, id: string): DepartmentRecord | undefined {
  const row = db.prepare('SELECT ' + DEPARTMENT_COLUMNS + ' FROM departments WHERE id = ?').get(id) as DepartmentRow | undefined
  return row === undefined ? undefined : department(row)
}

/**
 * Find a department of one company by its exact name.
 * @param db - Open enterprise database.
 * @param companyId - The owning company.
 * @param name - The department name.
 * @returns The department row, or undefined when the company has no such department.
 */
export function findDepartmentByName(db: DatabaseSync, companyId: string, name: string): DepartmentRecord | undefined {
  const row = db.prepare('SELECT ' + DEPARTMENT_COLUMNS + ' FROM departments WHERE company_id = ? AND name = ?')
    .get(companyId, name) as DepartmentRow | undefined
  return row === undefined ? undefined : department(row)
}

/**
 * Check whether another department of the same company already holds a name.
 * @param db - Open enterprise database.
 * @param companyId - The owning company.
 * @param name - The candidate name.
 * @param excludeId - Department whose own row is exempt from the check.
 * @returns Whether the name is taken inside the company.
 */
export function departmentNameTaken(db: DatabaseSync, companyId: string, name: string, excludeId?: string): boolean {
  return excludeId === undefined
    ? db.prepare('SELECT 1 FROM departments WHERE company_id = ? AND name = ? LIMIT 1').get(companyId, name) !== undefined
    : db.prepare('SELECT 1 FROM departments WHERE company_id = ? AND name = ? AND id <> ? LIMIT 1')
      .get(companyId, name, excludeId) !== undefined
}

/**
 * Insert a department under one company.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param companyId - The owning company.
 * @param input - Trimmed name and sort order.
 * @param now - Creation time in Unix milliseconds.
 * @returns The created department.
 */
export function insertDepartment(
  db: DatabaseSync, companyId: string, input: { name: string; sortOrder: number }, now: number,
): DepartmentRecord {
  const id = newDepartmentId()
  db.prepare('INSERT INTO departments (id, company_id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, companyId, input.name, input.sortOrder, now, now)
  return { id, companyId: brandString<EnterpriseCompanyId>(companyId), name: input.name, sortOrder: input.sortOrder,
    createdAt: now, updatedAt: now }
}

/**
 * Update a department's name or sort order. Renaming synchronizes the stored
 * department name snapshot on every linked user.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param current - The department row read in the same transaction.
 * @param patch - The changed fields.
 * @param now - Update time in Unix milliseconds.
 * @returns The updated department.
 */
export function updateDepartment(
  db: DatabaseSync, current: DepartmentRecord, patch: { name?: string; sortOrder?: number }, now: number,
): DepartmentRecord {
  const name = patch.name ?? current.name
  const sortOrder = patch.sortOrder ?? current.sortOrder
  db.prepare('UPDATE departments SET name = ?, sort_order = ?, updated_at = ? WHERE id = ?')
    .run(name, sortOrder, now, current.id)
  if (name !== current.name) {
    db.prepare('UPDATE users SET department = ? WHERE department_id = ?').run(name, current.id)
  }
  return { ...current, name, sortOrder, updatedAt: now }
}

/**
 * Count the users assigned to one department.
 * @param db - Open enterprise database.
 * @param id - The inspected department.
 * @returns The assigned user count.
 */
export function countDepartmentUsers(db: DatabaseSync, id: string): number {
  return Number(db.prepare('SELECT COUNT(*) AS count FROM users WHERE department_id = ?').get(id)?.['count'])
}

/**
 * Delete one department whose assigned users were already migrated or removed.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param id - The department to delete.
 */
export function deleteDepartment(db: DatabaseSync, id: string): void {
  db.prepare('DELETE FROM departments WHERE id = ?').run(id)
}

/**
 * Read the full organization tree with departments, user counts, and the
 * companies-scoped model IDs granted to each company.
 * @param db - Open enterprise database.
 * @returns Flat company records ordered by `sort_order ASC, name ASC`.
 */
export function listOrgTree(db: DatabaseSync): OrgCompanyRecord[] {
  const companies = listCompanies(db)
  const userCounts = new Map<string, number>(
    (db.prepare('SELECT company_id AS companyId, COUNT(*) AS count FROM users GROUP BY company_id').all() as Array<{ companyId: string; count: number }>)
      .map(row => [row.companyId, row.count]),
  )
  const departmentRows = db.prepare(`
    SELECT d.id, d.company_id AS companyId, d.name, d.sort_order AS sortOrder,
      (SELECT COUNT(*) FROM users WHERE users.department_id = d.id) AS userCount
    FROM departments AS d ORDER BY d.sort_order ASC, d.name ASC
  `).all() as Array<DepartmentRow & { userCount: number }>
  const departmentsByCompany = new Map<string, OrgDepartmentRecord[]>()
  for (const row of departmentRows) {
    const list = departmentsByCompany.get(row.companyId) ?? []
    list.push({
      id: brandString<EnterpriseDepartmentId>(row.id),
      companyId: brandString<EnterpriseCompanyId>(row.companyId),
      name: row.name,
      sortOrder: row.sortOrder,
      userCount: row.userCount,
    })
    departmentsByCompany.set(row.companyId, list)
  }
  const grants = new Map<string, string[]>()
  for (const row of db.prepare('SELECT company_id AS companyId, model_id AS modelId FROM model_grants').all() as Array<{ companyId: string; modelId: string }>) {
    const list = grants.get(row.companyId) ?? []
    list.push(row.modelId)
    grants.set(row.companyId, list)
  }
  return companies.map(record => ({
    id: record.id,
    name: record.name,
    parentId: record.parentId,
    sortOrder: record.sortOrder,
    userCount: userCounts.get(record.id) ?? 0,
    departments: departmentsByCompany.get(record.id) ?? [],
    grantedModelIds: (grants.get(record.id) ?? []).sort(),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }))
}

/**
 * Replace the company grants of every companies-scoped model for one company.
 * Supplied model IDs that do not exist are rejected; `all` models are accepted
 * but never mutated. Grants of companies-scoped models not present in the
 * supplied list are removed.
 * @param db - Open enterprise database in the caller's write transaction.
 * @param companyId - The company whose grants are replaced.
 * @param modelIds - The requested granted model IDs.
 * @returns The company's granted model IDs after the write, or undefined when a
 *   supplied model ID does not exist.
 */
export function setCompanyModelGrants(db: DatabaseSync, companyId: string, modelIds: readonly string[]): string[] | undefined {
  const uniqueIds = [...new Set(modelIds)]
  for (const modelId of uniqueIds) {
    if (db.prepare('SELECT 1 FROM models WHERE id = ? LIMIT 1').get(modelId) === undefined) return undefined
  }
  db.prepare("DELETE FROM model_grants WHERE company_id = ? AND model_id IN (SELECT id FROM models WHERE visibility = 'companies')")
    .run(companyId)
  const insert = db.prepare("INSERT OR IGNORE INTO model_grants (model_id, company_id) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM models WHERE id = ? AND visibility = 'companies')")
  for (const modelId of uniqueIds) insert.run(modelId, companyId, modelId)
  return (db.prepare('SELECT model_id FROM model_grants WHERE company_id = ? ORDER BY model_id').all(companyId) as Array<{ model_id: string }>)
    .map(row => row.model_id)
}
