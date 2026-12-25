/** Source-safe lifecycle for the optional prompt-enhance Remote and browser UI. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { PromptEnhance, type PromptEnhanceInjected } from './PromptEnhance.tsx'
import { en, NS, zh } from './locales.ts'

/** Services required to mount the Remote and UI contributions. */
export const inject = ['remote', 'slots', 'locale']

function registerUi(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }))
  const actions: PromptEnhanceInjected = {
    enhance: (request, signal) => ctx.remote.promptEnhance.enhance(request, signal),
    limits: () => ctx.remote.promptEnhance.limits(),
  }
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'prompt-enhance', order: 10, locale: NS, inject: () => actions,
  }, PromptEnhance))
}

/**
 * Mount this experimental namespace without adding it to stable API Remotes.
 * @param ctx - Client runtime owning the Remote, dictionaries, and slots.
 * @param contribution - generated prompt-enhance Remote definitions.
 * @returns disposer joining UI and Remote withdrawal.
 */
export async function mountPromptEnhance(ctx: Context, contribution: TypertRemoteContribution): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(contribution)
  const ui = ctx.inject(['remote.promptEnhance', 'slots', 'locale'], registerUi)
  try { await ui } catch (error) { await ui.dispose(); await disposeRemote(); throw error }
  return async () => { await ui.dispose(); await disposeRemote() }
}
