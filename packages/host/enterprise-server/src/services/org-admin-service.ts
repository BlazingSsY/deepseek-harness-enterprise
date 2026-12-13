/** Organization tree, department, and company model-grant management. */
import type { DatabaseSync } from 'node:sqlite'
import {
  countCompanyReferences, countDepartmentUsers, deleteCompany, deleteDepartment, departmentNameTaken,
  insertCompany, insertDepartment, listOrgTree, readCompany, readDepartment,
  setCompanyModelGrants, updateCompany, updateDepartment, wouldCreateCompanyCycle, companyNameTaken,
  type CompanyRecord, type DepartmentRecord, type OrgCompanyRecord,
} from '../db/org-repository.ts'

/** Result of a deletion write. */
export type DeleteWriteResult =
  | { kind: 'success' }
  | { kind: 'company_in_use' | 'department_in_use' | 'not_found' | 'service_unavailable' }

/** Result of one company write. */
export type CompanyWriteResult =
  | { kind: 'success'; company: CompanyRecord }
  | { kind: 'company_exists' | 'company_cycle' | 'company_in_use' | 'not_found' | 'service_unavailable' | 'invalid_request' }

/** Result of one department write. */
export type DepartmentWriteResult =
  | { kind: 'success'; department: DepartmentRecord }
  | { kind: 'department_exists' | 'department_in_use' | 'not_found' | 'service_unavailable' | 'invalid_request' }

/** Result of replacing one company's model grants. */
export type CompanyModelsWriteResult =
  | { kind: 'success'; companyId: string; grantedModelIds: string[] }
  | { kind: 'not_found' | 'model_not_found' | 'service_unavailable' }

function trimName(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() : undefined
}

/** Applies organization tree and department writes to the enterprise database. */
export class OrgAdminService {
  private closing = false

  /**
   * @param db - The enterprise server's open database.
   * @param now - The clock in Unix milliseconds.
   */
  constructor(private readonly db: DatabaseSync, private readonly now: () => number) {}

  /** Stop admitting writes before database closure. */
  close(): void {
    this.closing = true
  }

  /**
   * Read the full organization tree.
   * @returns Companies with departments, user counts, and granted model IDs.
   */
  tree(): OrgCompanyRecord[] {
    return listOrgTree(this.db)
  }

  /**
   * Create a company with a unique name under an optional parent.
   * @param input - Trimmed name, optional parent ID, and sort order.
   * @returns The created company or the refusal reason.
   */
  createCompany(input: { name: string; parentId: string | null; sortOrder: number }): CompanyWriteResult {
    const name = trimName(input.name) ?? ''
    if (name === '') return { kind: 'invalid_request' }
    return this.write(() => {
      if (companyNameTaken(this.db, name)) return { kind: 'company_exists' }
      if (input.parentId !== null) {
        if (readCompany(this.db, input.parentId) === undefined) return { kind: 'not_found' }
      }
      const company = insertCompany(this.db, { name, parentId: input.parentId, sortOrder: input.sortOrder }, this.now())
      return { kind: 'success', company }
    })
  }

  /**
   * Rename, move, or resort a company. Moving refuses cycles and renames keep
   * the stored name snapshots on linked users in sync.
   * @param id - The company to update.
   * @param patch - The changed fields.
   * @returns The updated company or the refusal reason.
   */
  updateCompany(id: string, patch: { name?: string; parentId?: string | null; sortOrder?: number }): CompanyWriteResult {
    const name = patch.name === undefined ? undefined : trimName(patch.name) ?? ''
    if (name !== undefined && name === '') return { kind: 'invalid_request' }
    return this.write(() => {
      const current = readCompany(this.db, id)
      if (current === undefined) return { kind: 'not_found' }
      if (name !== undefined && name !== current.name && companyNameTaken(this.db, name, id)) {
        return { kind: 'company_exists' }
      }
      if (patch.parentId !== undefined && patch.parentId !== null) {
        if (readCompany(this.db, patch.parentId) === undefined) return { kind: 'not_found' }
        if (wouldCreateCompanyCycle(this.db, id, patch.parentId)) return { kind: 'company_cycle' }
      }
      const company = updateCompany(this.db, current, {
        ...(name === undefined ? {} : { name }),
        ...('parentId' in patch ? { parentId: patch.parentId } : {}),
        ...(patch.sortOrder === undefined ? {} : { sortOrder: patch.sortOrder }),
      }, this.now())
      return { kind: 'success', company }
    })
  }

  /**
   * Delete a company that has no child companies and no assigned users. Its
   * empty departments and model grants are removed in the same transaction.
   * @param id - The company to delete.
   * @returns Success or the reference-protection refusal.
   */
  deleteCompany(id: string): DeleteWriteResult {
    return this.write(() => {
      const current = readCompany(this.db, id)
      if (current === undefined) return { kind: 'not_found' }
      const references = countCompanyReferences(this.db, id)
      if (references.children > 0 || references.users > 0) return { kind: 'company_in_use' }
      deleteCompany(this.db, id)
      return { kind: 'success' }
    })
  }

  /**
   * Atomically replace the companies-scoped model grants of one company.
   * @param companyId - The company whose grants are replaced.
   * @param modelIds - The requested granted model IDs; `all` models are ignored.
   * @returns The company and its resulting granted model IDs.
   */
  setCompanyModels(companyId: string, modelIds: readonly string[]): CompanyModelsWriteResult {
    return this.write(() => {
      if (readCompany(this.db, companyId) === undefined) return { kind: 'not_found' }
      const grantedModelIds = setCompanyModelGrants(this.db, companyId, modelIds)
      if (grantedModelIds === undefined) return { kind: 'model_not_found' }
      return { kind: 'success', companyId, grantedModelIds }
    })
  }

  /**
   * Create a department with a unique name under one company.
   * @param companyId - The owning company.
   * @param input - Trimmed name and sort order.
   * @returns The created department or the refusal reason.
   */
  createDepartment(companyId: string, input: { name: string; sortOrder: number }): DepartmentWriteResult {
    const name = trimName(input.name) ?? ''
    if (name === '') return { kind: 'invalid_request' }
    return this.write(() => {
      if (readCompany(this.db, companyId) === undefined) return { kind: 'not_found' }
      if (departmentNameTaken(this.db, companyId, name)) return { kind: 'department_exists' }
      const department = insertDepartment(this.db, companyId, { name, sortOrder: input.sortOrder }, this.now())
      return { kind: 'success', department }
    })
  }

  /**
   * Rename or resort a department, keeping user snapshots in sync.
   * @param id - The department to update.
   * @param patch - The changed fields.
   * @returns The updated department or the refusal reason.
   */
  updateDepartment(id: string, patch: { name?: string; sortOrder?: number }): DepartmentWriteResult {
    const name = patch.name === undefined ? undefined : trimName(patch.name) ?? ''
    if (name !== undefined && name === '') return { kind: 'invalid_request' }
    return this.write(() => {
      const current = readDepartment(this.db, id)
      if (current === undefined) return { kind: 'not_found' }
      if (name !== undefined && name !== current.name && departmentNameTaken(this.db, current.companyId, name, id)) {
        return { kind: 'department_exists' }
      }
      const department = updateDepartment(this.db, current, {
        ...(name === undefined ? {} : { name }),
        ...(patch.sortOrder === undefined ? {} : { sortOrder: patch.sortOrder }),
      }, this.now())
      return { kind: 'success', department }
    })
  }

  /**
   * Delete a department that has no assigned users.
   * @param id - The department to delete.
   * @returns Success or the reference-protection refusal.
   */
  deleteDepartment(id: string): DeleteWriteResult {
    return this.write(() => {
      const current = readDepartment(this.db, id)
      if (current === undefined) return { kind: 'not_found' }
      if (countDepartmentUsers(this.db, id) > 0) return { kind: 'department_in_use' }
      deleteDepartment(this.db, id)
      return { kind: 'success' }
    })
  }

  private write<Result>(apply: () => Result): Result {
    if (this.closing) return { kind: 'service_unavailable' } as Result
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
