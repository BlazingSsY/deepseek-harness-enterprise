/** Project visible online models into the gateway's public catalog. */
import type { DatabaseSync } from 'node:sqlite'
import { listVisibleModels } from '../db/repository.ts'
import type { EnterpriseCompanyId } from '../types.ts'

/** Public model metadata returned by the OpenAI-compatible `/v1/models` listing. */
export type PublicCatalogModel = {
  id: string
  object: 'model'
  displayName?: string
  display_name: string
  description: string
  contextLength: number
  maxOutputTokens?: number
  capabilities: { tools: boolean; image: boolean; reasoning: boolean }
  input_modalities: Array<'text' | 'image'>
}

/**
 * List the public model metadata available to an authenticated account's company.
 * @param db - Open enterprise database.
 * @param companyId - Current company eligible for company grants.
 * @returns Visible online models ordered by ID, including modality and description fields.
 */
export function listVisibleForUser(db: DatabaseSync, companyId: EnterpriseCompanyId): PublicCatalogModel[] {
  return listVisibleModels(db, companyId).map((model) => {
    const image = Boolean(model.supportsImage)
    return {
      id: model.id,
      object: 'model' as const,
      ...(model.displayName === null || model.displayName === '' ? {} : { displayName: model.displayName }),
      display_name: model.displayName ?? '',
      description: model.description,
      contextLength: model.contextLength,
      ...(model.maxOutputTokens === null ? {} : { maxOutputTokens: model.maxOutputTokens }),
      capabilities: {
        tools: model.supportsTools === 1,
        image,
        reasoning: model.supportsReasoning === 1,
      },
      input_modalities: image ? ['text', 'image'] : ['text'],
    }
  })
}
