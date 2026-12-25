/** Validate and persist the configuration used by the enterprise model gateway. */
import type { DatabaseSync } from 'node:sqlite'
import { readCompany } from '../db/org-repository.ts'
import {
  deleteAdminModel, insertAdminModel, listAdminModels, listStoredUpstreamModels, readAdminModel, readStoredUpstreamModel,
  rotateUpstreamKeys, updateAdminModel, updateModelProbeCapabilities, upstreamKeyLast4, type AdminModel,
  type ModelConfiguration, type StoredUpstreamModel,
} from '../db/repository.ts'
import { isJsonObject } from '../http/auth-routes.ts'
import { isCrossOriginUpstreamChange, parseUpstreamBaseUrl } from './upstream-probe-service.ts'

type InvalidModel = { kind: 'invalid_request'; field: string }

/** Result of a model configuration write operation. */
export type ModelWriteResult =
  | { kind: 'success'; model: AdminModel }
  | InvalidModel
  | { kind: 'model_exists' | 'not_found' | 'cross_origin_api_key_required' }

/** Result of a batch upstream key rotation. */
export type RotateKeyResult =
  | { kind: 'success'; updated: number; models: AdminModel[] }
  | InvalidModel
  | { kind: 'not_found' }
  | { kind: 'probe_failed' }

/** Input of a batch upstream key rotation. */
export type RotateKeyInput = {
  /** Gateway base URL selecting every model routed through it. */
  upstreamBaseUrl?: string
  /** Explicit model IDs to rotate. */
  modelIds?: string[]
  /** Replacement upstream credential. */
  upstreamApiKey: string
  /** Probe with the new credential before mutating the database. */
  probeFirst?: boolean
}

/** Maximum accepted length of the administrator-supplied model description. */
export const MODEL_DESCRIPTION_MAX_LENGTH = 500

/** Default model description used when a probe recognizes image input support. */
export const AUTO_MODEL_DESCRIPTION_MULTIMODAL = '多模态模型（支持文本、图片输入）'

/** Default model description used when a probe recognizes text-only support. */
export const AUTO_MODEL_DESCRIPTION_TEXT = '纯文本模型（仅支持文本输入）'

/**
 * Choose the default automatic description matching a probed image capability.
 * @param supportsImage - Whether the upstream accepted an image input probe.
 * @returns The matching default description text.
 */
export function defaultModelDescription(supportsImage: boolean): string {
  return supportsImage ? AUTO_MODEL_DESCRIPTION_MULTIMODAL : AUTO_MODEL_DESCRIPTION_TEXT
}

function isAutoDescription(description: string): boolean {
  const trimmed = description.trim()
  return trimmed === '' || trimmed === AUTO_MODEL_DESCRIPTION_MULTIMODAL || trimmed === AUTO_MODEL_DESCRIPTION_TEXT
}

const SETTINGS = new Set([
  'displayName', 'description', 'upstreamBaseUrl', 'upstreamApiKey', 'upstreamModel', 'contextLength', 'maxOutputTokens',
  'capabilities', 'status', 'visibility', 'grants', 'clearUpstreamApiKey',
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
  // Shared gateway URL rules: http/https only, no userinfo, query, or fragment.
  const upstreamBaseUrl = parseUpstreamBaseUrl(values['upstreamBaseUrl'])
  if (upstreamBaseUrl === undefined) return invalid('upstreamBaseUrl')
  const upstreamModel = values['upstreamModel']
  if (!nonblank(upstreamModel)) return invalid('upstreamModel')
  const contextLength = values['contextLength']
  if (!positiveInteger(contextLength)) return invalid('contextLength')
  const maxOutputTokens = body['maxOutputTokens']
  // An explicit null clears the limit; a number must stay a positive integer.
  if (maxOutputTokens !== undefined && maxOutputTokens !== null && !positiveInteger(maxOutputTokens)) {
    return invalid('maxOutputTokens')
  }
  const displayName = body['displayName']
  if (displayName !== undefined && typeof displayName !== 'string') return invalid('displayName')
  const rawDescription = body['description']
  if (rawDescription !== undefined && typeof rawDescription !== 'string') return invalid('description')
  const description = rawDescription === undefined ? current?.description ?? '' : rawDescription.trim()
  if (description.length > MODEL_DESCRIPTION_MAX_LENGTH) return invalid('description')
  const capabilities = values['capabilities']
  if (!modelCapabilities(capabilities)) return invalid('capabilities')
  const status = values['status']
  if (status !== 'online' && status !== 'offline') return invalid('status')
  const visibility = values['visibility']
  if (visibility !== 'all' && visibility !== 'companies') return invalid('visibility')
  const grants = body['grants'] !== undefined ? body['grants'] : current?.visibility === visibility ? current.grants : []
  if (!Array.isArray(grants) || !grants.every(nonblank) || (visibility !== 'all' && grants.length === 0)) return invalid('grants')
  return {
    id,
    upstreamBaseUrl,
    upstreamModel,
    contextLength,
    maxOutputTokens: maxOutputTokens === undefined ? current?.maxOutputTokens ?? null : maxOutputTokens,
    displayName: displayName === undefined ? current?.displayName ?? null : displayName || null,
    description,
    capabilities,
    status,
    visibility,
    grants: visibility === 'all' ? [] : [...new Set(grants)],
  }
}

/** Minimal probe surface accepted by batch key rotation. */
export interface RotationProbe {
  probe(request: { upstreamBaseUrl: string; upstreamModel?: string; upstreamApiKey?: string }): Promise<{ ok: boolean }>
}

/** Applies validated model changes and grant changes within one SQLite transaction. */
export class ModelAdminService {
  /**
   * @param db - The enterprise server's open database.
   * @param now - The clock in Unix milliseconds.
   * @param probe - Optional probe service used by `probeFirst` key rotation.
   */
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
    private readonly probe?: RotationProbe,
  ) {}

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
   * Persist a successful probe's image modality and fill the automatic default
   * description while preserving any custom administrator text.
   * @param id - Public model ID of the probed stored model.
   * @param supportsImage - Whether the upstream accepted image input.
   * @returns The updated model view, or undefined when the model no longer exists.
   */
  syncProbeCapabilities(id: string, supportsImage: boolean): AdminModel | undefined {
    return this.transaction(() => {
      const current = readAdminModel(this.db, id)
      if (current === undefined) return undefined
      const description = isAutoDescription(current.description)
        ? defaultModelDescription(supportsImage)
        : current.description
      updateModelProbeCapabilities(this.db, id, { image: supportsImage, description }, this.now())
      return readAdminModel(this.db, id)
    })
  }

  /**
   * Create a model and its company grants.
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
      const grantError = this.checkCompanyGrants(model)
      if (grantError !== undefined) return grantError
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
    const clearRaw = body['clearUpstreamApiKey']
    if (clearRaw !== undefined && typeof clearRaw !== 'boolean') return invalid('clearUpstreamApiKey')
    const clearUpstreamApiKey = clearRaw === true
    const key = body['upstreamApiKey']
    if (key !== undefined && !nonblank(key)) return invalid('upstreamApiKey')
    if (clearUpstreamApiKey && key !== undefined) return invalid('upstreamApiKey')
    return this.transaction(() => {
      const current = readAdminModel(this.db, id)
      if (current === undefined) return { kind: 'not_found' }
      const model = modelConfiguration(id, body, current)
      if ('kind' in model) return model
      if (current.hasUpstreamApiKey && isCrossOriginUpstreamChange(current.upstreamBaseUrl, model.upstreamBaseUrl)
        && key === undefined && !clearUpstreamApiKey) {
        return { kind: 'cross_origin_api_key_required' }
      }
      const grantError = this.checkCompanyGrants(model)
      if (grantError !== undefined) return grantError
      updateAdminModel(this.db, model, key, this.now(), clearUpstreamApiKey)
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

  /**
   * Read the upstream routing of every model selected for a key rotation.
   * @param input - Administrator-supplied selection and credential.
   * @returns The selected models or the validation or lookup rejection.
   */
  private resolveRotationTargets(
    input: RotateKeyInput,
  ): { kind: 'success'; targets: StoredUpstreamModel[] } | InvalidModel | { kind: 'not_found' } {
    if (input.upstreamApiKey.trim().length === 0) return invalid('upstreamApiKey')
    const hasIds = input.modelIds !== undefined
    const hasBaseUrl = input.upstreamBaseUrl !== undefined
    if (hasIds === hasBaseUrl) return invalid(input.modelIds !== undefined ? 'upstreamBaseUrl' : 'modelIds')
    if (hasIds && (!Array.isArray(input.modelIds) || input.modelIds.some(id => typeof id !== 'string' || id.length === 0))) {
      return invalid('modelIds')
    }
    if (hasBaseUrl) {
      const url = parseUpstreamBaseUrl(input.upstreamBaseUrl)
      if (url === undefined) return invalid('upstreamBaseUrl')
      const targets = listStoredUpstreamModels(this.db, url)
      return targets.length === 0 ? { kind: 'not_found' } : { kind: 'success', targets }
    }
    const ids = input.modelIds as string[]
    const resolved = ids.flatMap((id) => {
      const model = readStoredUpstreamModel(this.db, id)
      return model === undefined ? [] : [model]
    })
    if (resolved.length !== ids.length || resolved.length === 0) return { kind: 'not_found' }
    return { kind: 'success', targets: resolved }
  }

  /**
   * Replace the upstream credential of the selected models atomically, optionally
   * verifying the new credential with a probe first.
   * @param input - Administrator-supplied selection, credential, and probe flag.
   * @returns The masked updated models or the reason the rotation was refused.
   */
  async rotateUpstreamKey(input: RotateKeyInput): Promise<RotateKeyResult> {
    const resolved = this.resolveRotationTargets(input)
    if (resolved.kind !== 'success') return resolved
    const key = input.upstreamApiKey.trim()

    if (input.probeFirst === true) {
      if (this.probe === undefined) return { kind: 'invalid_request', field: 'probeFirst' }
      const first = resolved.targets[0] as StoredUpstreamModel
      const outcome = await this.probe.probe({
        upstreamBaseUrl: first.upstreamBaseUrl,
        upstreamModel: first.upstreamModel,
        upstreamApiKey: key,
      })
      if (!outcome.ok) return { kind: 'probe_failed' }
    }

    const last4 = upstreamKeyLast4(key)
    return this.transaction(() => {
      const updated = rotateUpstreamKeys(this.db, resolved.targets.map(target => target.id), key, last4, this.now())
      if (updated === 0) return { kind: 'not_found' }
      const models = resolved.targets.flatMap((target) => {
        const model = readAdminModel(this.db, target.id)
        return model === undefined ? [] : [model]
      })
      return { kind: 'success', updated, models }
    })
  }

  /**
   * Verify that every granted company of a companies-scoped model exists.
   * @param model - The validated model configuration.
   * @returns The grants rejection, or undefined when every grant resolves.
   */
  private checkCompanyGrants(model: ModelConfiguration): InvalidModel | undefined {
    if (model.visibility !== 'companies') return undefined
    return model.grants.every(companyId => readCompany(this.db, companyId) !== undefined)
      ? undefined
      : invalid('grants')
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
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
