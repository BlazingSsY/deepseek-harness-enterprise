/** Validate and persist the configuration used by the enterprise model gateway. */
import type { DatabaseSync } from 'node:sqlite'
import {
  deleteAdminModel, insertAdminModel, listAdminModels, readAdminModel, updateAdminModel, type AdminModel, type ModelConfiguration,
} from '../db/repository.ts'
import { isJsonObject } from '../http/auth-routes.ts'

type InvalidModel = { kind: 'invalid_request'; field: string }

/** Result of a model configuration write operation. */
export type ModelWriteResult =
  | { kind: 'success'; model: AdminModel }
  | InvalidModel
  | { kind: 'model_exists' | 'not_found' }

const SETTINGS = new Set([
  'displayName', 'upstreamBaseUrl', 'upstreamApiKey', 'upstreamModel', 'contextLength', 'maxOutputTokens',
  'capabilities', 'status', 'visibility', 'grants',
])

function invalid(field: string): InvalidModel {
  return { kind: 'invalid_request', field }
}

function unexpectedField(body: Record<string, unknown>, creating: boolean): InvalidModel | undefined {
  if (Object.hasOwn(body, 'default')) return invalid('default')
  const other = Object.keys(body).find(key => !SETTINGS.has(key) && !(creating && key === 'id'))
  if (other !== undefined) return invalid(other === 'id' ? 'id' : 'body')
  return undefined
}

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function upstreamUrl(value: unknown): value is string {
  if (!nonblank(value)) return false
  const url = URL.parse(value)
  return url !== null && (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === ''
}

function modelCapabilities(value: unknown): value is ModelConfiguration['capabilities'] {
  if (!isJsonObject(value) || Object.keys(value).length !== 3) return false
  return 'tools' in value && typeof value.tools === 'boolean'
    && 'image' in value && typeof value.image === 'boolean'
    && 'reasoning' in value && typeof value.reasoning === 'boolean'
}

function modelConfiguration(
  id: string, body: Record<string, unknown>, current?: ModelConfiguration,
): ModelConfiguration | InvalidModel {
  const values: Record<string, unknown> = { upstreamModel: id, status: 'online', ...current, ...body }
  const upstreamBaseUrl = values['upstreamBaseUrl']
  if (!upstreamUrl(upstreamBaseUrl)) return invalid('upstreamBaseUrl')
  const upstreamModel = values['upstreamModel']
  if (!nonblank(upstreamModel)) return invalid('upstreamModel')
  const contextLength = values['contextLength']
  if (!positiveInteger(contextLength)) return invalid('contextLength')
  const maxOutputTokens = body['maxOutputTokens']
  if (maxOutputTokens !== undefined && !positiveInteger(maxOutputTokens)) return invalid('maxOutputTokens')
  const displayName = body['displayName']
  if (displayName !== undefined && typeof displayName !== 'string') return invalid('displayName')
  const capabilities = values['capabilities']
  if (!modelCapabilities(capabilities)) return invalid('capabilities')
  const status = values['status']
  if (status !== 'online' && status !== 'offline') return invalid('status')
  const visibility = values['visibility']
  if (visibility !== 'all' && visibility !== 'departments' && visibility !== 'users') return invalid('visibility')
  const grants = body['grants'] !== undefined ? body['grants'] : current?.visibility === visibility ? current.grants : []
  if (!Array.isArray(grants) || !grants.every(nonblank) || (visibility !== 'all' && grants.length === 0)) return invalid('grants')
  return {
    id,
    upstreamBaseUrl,
    upstreamModel,
    contextLength,
    maxOutputTokens: maxOutputTokens ?? current?.maxOutputTokens ?? null,
    displayName: displayName === undefined ? current?.displayName ?? null : displayName || null,
    capabilities,
    status,
    visibility,
    grants: visibility === 'all' ? [] : [...new Set(grants)],
  }
}

/** Applies validated model changes and grant changes within one SQLite transaction. */
export class ModelAdminService {
  /**
   * @param db - The enterprise server's open database.
   * @param now - The clock in Unix milliseconds.
   */
  constructor(private readonly db: DatabaseSync, private readonly now: () => number) {}

  /**
   * List model configurations and their visibility grants.
   * @returns All models with masked inference credentials.
   */
  list(): AdminModel[] {
    return listAdminModels(this.db)
  }

  /**
   * Read one management model.
   * @param id - Public model ID.
   * @returns The model, or undefined if it does not exist.
   */
  get(id: string): AdminModel | undefined {
    return readAdminModel(this.db, id)
  }

  /**
   * Create a model and its grants.
   * @param body - The administrator's request fields.
   * @returns The masked model view or a public validation or conflict result.
   */
  create(body: Record<string, unknown>): ModelWriteResult {
    const unexpected = unexpectedField(body, true)
    if (unexpected !== undefined) return unexpected
    const id = body['id']
    if (!nonblank(id) || id === '.' || id === '..') return invalid('id')
    const key = body['upstreamApiKey']
    if (!nonblank(key)) return invalid('upstreamApiKey')
    const model = modelConfiguration(id, body)
    if ('kind' in model) return model
    return this.transaction(() => {
      if (!insertAdminModel(this.db, model, key, this.now())) return { kind: 'model_exists' }
      return this.updated(id)
    })
  }

  /**
   * Update configuration and grants while preserving an omitted credential.
   * @param id - The existing model's public ID.
   * @param body - The administrator's changed fields.
   * @returns The masked model view or the reason the update was refused.
   */
  edit(id: string, body: Record<string, unknown>): ModelWriteResult {
    const unexpected = unexpectedField(body, false)
    if (unexpected !== undefined) return unexpected
    const key = body['upstreamApiKey']
    if (key !== undefined && !nonblank(key)) return invalid('upstreamApiKey')
    return this.transaction(() => {
      const current = readAdminModel(this.db, id)
      if (current === undefined) return { kind: 'not_found' }
      const model = modelConfiguration(id, body, current)
      if ('kind' in model) return model
      updateAdminModel(this.db, model, key, this.now())
      return this.updated(id)
    })
  }

  /**
   * Delete a model together with its grants.
   * @param id - Public model ID.
   * @returns Whether an existing model was deleted.
   */
  delete(id: string): boolean {
    return this.transaction(() => deleteAdminModel(this.db, id))
  }

  private updated(id: string): ModelWriteResult {
    const model = readAdminModel(this.db, id)
    if (model === undefined) throw new Error('Enterprise model disappeared within the management transaction')
    return { kind: 'success', model }
  }

  private transaction<Result>(apply: () => Result): Result {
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
