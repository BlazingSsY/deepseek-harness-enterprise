/** Build pi-ai adapters with the Host's credential, attachment, and filesystem services. */

import type { Context } from '@deepseek-ai/cordis'
import { resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-fs'
import { PiAiAdapter } from './adapter.ts'
import type { PiAiAdapterOptions, PiAiAuthInjection } from './adapter.ts'
import { authContextFrom, credentialStoreFrom } from './auth.ts'

/** Profile and credential owners supplied by a configured or discovered provider. */
export type ContextAdapterOptions = Pick<PiAiAdapterOptions, 'profiles' | 'resolveApiKey' | 'withStreamCredential' | 'allowLocalBridge' | 'onThinkingOmitted'>

/**
 * Create an adapter whose optional Host services are resolved at request time.
 * @param ctx - owning plugin context; the caller owns adapter registration and disposal.
 * @param options - immutable profile snapshots and per-request credential resolution.
 * @param auth - shared login storage when the caller also owns login flows; omission uses Host storage.
 * @returns an unregistered adapter with durable image and replay support.
 */
export function createContextAdapter(ctx: Context, options: ContextAdapterOptions, auth?: PiAiAuthInjection): PiAiAdapter {
  return new PiAiAdapter({
    ...options,
    auth: auth ?? { credentials: credentialStoreFrom(ctx), authContext: authContextFrom(ctx) },
    prepareHeaders: (request, headers) => ctx.waterfall('llm-pi-ai/request-headers', request, headers, () => headers),
    resolveAttachments: () => ctx.get('attachments'),
    resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
      attachments,
      hostPath => ctx.get('fs')?.processPathFromHostPath(hostPath),
      ref,
    ),
    onReplayDegrade: ({ provider, model, reason }) => {
      ctx.logger.warn(
        `llm-pi-ai: unusable replay state on assistant history for route "${provider}/${model}";`
        + ` sending that message as provider-neutral content (${reason})`,
      )
    },
  })
}
