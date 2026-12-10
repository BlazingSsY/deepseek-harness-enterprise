/** Project visible online models into the gateway's public catalog. */
import type { DatabaseSync } from 'node:sqlite'
import { listVisibleModels } from '../db/repository.ts'
import type { EnterpriseUserId } from '../types.ts'

/**
 * List the public model metadata available to an authenticated account.
 * @param db - Open enterprise database.
 * @param userId - Account eligible for explicit user grants.
 * @param department - Current department eligible for department grants.
 * @returns Visible online models ordered by ID, with optional display and output-limit fields when present.
 */
export function listVisibleForUser(db: DatabaseSync, userId: EnterpriseUserId, department: string): Array<{
  id: string
  object: 'model'
  displayName?: string
  contextLength: number
  maxOutputTokens?: number
  capabilities: { tools: boolean; image: boolean; reasoning: boolean }
}> {
  return listVisibleModels(db, userId, department).map(model => ({
    id: model.id,
    object: 'model' as const,
    ...(model.displayName === null || model.displayName === '' ? {} : { displayName: model.displayName }),
    contextLength: model.contextLength,
    ...(model.maxOutputTokens === null ? {} : { maxOutputTokens: model.maxOutputTokens }),
    capabilities: {
      tools: model.supportsTools === 1,
      image: model.supportsImage === 1,
      reasoning: model.supportsReasoning === 1,
    },
  }))
}
