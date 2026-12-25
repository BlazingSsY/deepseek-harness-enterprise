/** Build pi-ai adapters with the Host's credential, attachment, and filesystem services. */
import type { Context } from '@deepseek-ai/cordis';
import { PiAiAdapter } from './adapter.ts';
import type { PiAiAdapterOptions, PiAiAuthInjection } from './adapter.ts';
/** Profile and credential owners supplied by a configured or discovered provider. */
export type ContextAdapterOptions = Pick<PiAiAdapterOptions, 'profiles' | 'resolveApiKey' | 'withStreamCredential' | 'allowLocalBridge' | 'onThinkingOmitted'>;
/**
 * Create an adapter whose optional Host services are resolved at request time.
 * @param ctx - owning plugin context; the caller owns adapter registration and disposal.
 * @param options - immutable profile snapshots and per-request credential resolution.
 * @param auth - shared login storage when the caller also owns login flows; omission uses Host storage.
 * @returns an unregistered adapter with durable image and replay support.
 */
export declare function createContextAdapter(ctx: Context, options: ContextAdapterOptions, auth?: PiAiAuthInjection): PiAiAdapter;
//# sourceMappingURL=context-adapter.d.ts.map