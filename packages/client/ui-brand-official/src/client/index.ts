/** Official DeepSeek Harness occupants for the generic browser-brand slots. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { OfficialBrandMark, OfficialBrandName } from './Brand.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * The blank-session hero's brand mark, declared by ui-conversation's
     * 'conversation' entry. Restated here (structurally identical to
     * ui-conversation's own contract) so this package can await and occupy
     * the hole without a runtime dependency on its declaring package.
     */
    'conversation.hero.brand.mark': { kind: 'single'; scope: 'root'; owner: { size: number; className?: string | undefined } }
  }
}

/** Required service: the UI slot registry. */
export const inject = ['slots']

/**
 * Fill the conversation hero and sidebar brand slots as one
 * declaration-aware registration set. The hero mark shows the square
 * 机载 emblem; the sidebar shows the horizontal combination
 * wordmark expanded and the square emblem on the collapsed rail.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  if (process.env.DSH_CLIENT_BUILD_PROFILE !== 'official') return
  ctx.slots.inject('conversation.hero.brand.mark', () =>
    ctx.slots.inject('sidebar.brand.mark', () =>
      ctx.slots.inject('sidebar.brand.name', function* () {
        yield ctx.slots.register({ name: 'conversation.hero.brand.mark' }, OfficialBrandMark)
        yield ctx.slots.register({ name: 'sidebar.brand.mark' }, OfficialBrandMark)
        yield ctx.slots.register({ name: 'sidebar.brand.name' }, OfficialBrandName)
      })))
}
