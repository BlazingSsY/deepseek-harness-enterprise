/** Shared model metadata presentation helpers for the selector entries. */

import type { ModelCatalog, ModelCatalogModel } from '@deepseek-ai/dsh-api-settings-controller/types'

/** Intranet catalog synchronization status reported by the Host when enterprise sync is active. */
export type EnterpriseCatalogStatus = 'ok' | 'signed-out' | 'never-fetched' | 'invalid-client-config'

/** Selection cleared by Host after an enterprise intranet model went offline. */
export interface EnterpriseClearedSelection {
  readonly seq: number
  readonly provider: string
  readonly model: string
}

/** Model catalog view carrying optional enterprise synchronization metadata. */
export type ModelCatalogView = ModelCatalog & {
  readonly catalogStatus?: EnterpriseCatalogStatus
  readonly clearedSelection?: EnterpriseClearedSelection
}

/** Model catalog entry carrying optional input modality metadata. */
export type ModelCatalogModelView = ModelCatalogModel & {
  readonly inputModalities?: readonly string[]
}

/**
 * Whether a catalog model advertises image input.
 * @param model - catalog entry carrying optional input modalities.
 * @returns true only when the model explicitly accepts images.
 */
export function modelSupportsImage(model: Pick<ModelCatalogModelView, 'inputModalities'> | ModelCatalogModel): boolean {
  return 'inputModalities' in model && model.inputModalities?.includes('image') === true
}

/**
 * Return the trimmed non-empty model description for secondary display.
 * @param model - catalog entry carrying an optional description.
 * @returns the displayable description, or undefined when absent or blank.
 */
export function modelDescription(model: Pick<ModelCatalogModel, 'description'>): string | undefined {
  const description = model.description?.trim()
  return description === undefined || description.length === 0 ? undefined : description
}
