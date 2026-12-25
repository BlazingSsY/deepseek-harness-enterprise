/** Browser entry for the optional prompt-enhance Remote contribution and composer control. */
import type { Context } from '@deepseek-ai/cordis'
import remote from '@deepseek-ai/dsh-experimental-client-ui-prompt-enhance/remote'
import { mountPromptEnhance } from './mount.ts'

export { inject } from './mount.ts'
export type { EnhanceRequest, EnhanceSnapshot } from '../types.ts'
export type { PromptEnhanceKey } from './locales.ts'
export type { PromptEnhanceInjected, PromptEnhanceProps } from './PromptEnhance.tsx'

/**
 * Activate the experimental prompt-enhancement contribution.
 * @param ctx - Client runtime.
 * @returns complete UI and Remote disposer.
 */
export async function apply(ctx: Context): Promise<() => Promise<void>> {
  return await mountPromptEnhance(ctx, remote)
}
