/** Shared model metadata presentation helpers for the selector entries. */

import type { ModelCatalogModel } from '@deepseek-ai/dsh-api-session-controller/types'

/**
 * Whether a catalog model advertises image input.
 * @param model - catalog entry carrying optional input modalities.
 * @returns true only when the model explicitly accepts images.
 */
export function modelSupportsImage(model: Pick<ModelCatalogModel, 'inputModalities'>): boolean {
  return model.inputModalities?.includes('image') === true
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
