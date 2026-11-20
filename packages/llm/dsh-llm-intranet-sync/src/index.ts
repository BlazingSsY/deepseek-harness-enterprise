/** Discover intranet model metadata and serve its route through the pi-ai adapter. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { assertUsableApiKey, LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmDiscoveredModel } from '@deepseek-ai/dsh-llm'
import { createContextAdapter, resolveProfiles } from '@deepseek-ai/dsh-llm-pi-ai/provider-support'
import type { PiAiModelProfile } from '@deepseek-ai/dsh-llm-pi-ai/provider-support'

import { Config, gatewayBase } from './config.ts'
import type { IntranetSyncConfig } from './config.ts'
import { probeIntranetModels } from './discovery.ts'

export { Config } from './config.ts'
export type { IntranetSyncConfig } from './config.ts'

/** Merge deployment capabilities with discovery while preserving reasoning-model defaults. */
function configuredModels(discovered: readonly LlmDiscoveredModel[], overrides: readonly PiAiModelProfile[]): PiAiModelProfile[] {
  const models = new Map<string, PiAiModelProfile>()
  for (const model of discovered) {
    const reasoning = /r1|reasoner/i.test(model.id)
    models.set(model.id, {
      id: model.id,
      name: `内网 ${model.name ?? model.id}`,
      ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
      ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
      ...model.inputModalities === undefined ? {} : { input: [...model.inputModalities] },
      ...reasoning ? { compat: { thinkingFormat: 'deepseek' }, reasoningEfforts: { off: null, high: 'high' } } : {},
    })
  }
  const overridden = new Set<string>()
  for (const override of overrides) {
    if (overridden.has(override.id)) throw new LlmError('intranet models contains a duplicate model id', 'INVALID_CONFIG')
    overridden.add(override.id)
    const fields = Object.fromEntries(Object.entries(override).filter(([key, value]) =>
      value !== undefined && !(key === 'input' && Array.isArray(value) && value.length === 0),
    )) as Partial<PiAiModelProfile>
    models.set(override.id, { ...models.get(override.id), ...fields, id: override.id })
  }
  return [...models.values()]
}

/**
 * Discover and register an intranet route with the shared pi-ai transport.
 * @param ctx - plugin context with the llm registry and optional Host services.
 * @param input - gateway connection, discovery budget, and capability overrides.
 * @returns after discovery and registration; unload cancels discovery and withdraws the route.
 */
export async function apply(ctx: Context, input: IntranetSyncConfig): Promise<void> {
  const config = Config(input)
  const baseURL = gatewayBase(config.baseUrl)
  const apiKey = assertUsableApiKey(config.apiKey, 'intranet', 'apiKey')
  configuredModels([], config.models)
  const lifetime = new AbortController()
  const pending = new Set<Promise<readonly LlmDiscoveredModel[]>>()
  ctx.effect(() => async () => {
    lifetime.abort()
    await Promise.allSettled(pending)
  }, 'intranet discovery lifetime')
  const probe = (input: IntranetSyncConfig, signal: AbortSignal): Promise<readonly LlmDiscoveredModel[]> => {
    const operation = probeIntranetModels(input, signal)
    pending.add(operation)
    void operation.then(() => pending.delete(operation), () => pending.delete(operation))
    return operation
  }
  let discovered: readonly LlmDiscoveredModel[]
  try { discovered = await probe(config, lifetime.signal) }
  catch (error) {
    if (lifetime.signal.aborted) return
    if (!(error instanceof LlmError) || error.code === 'INVALID_CONFIG' || error.code === 'INVALID_CREDENTIAL') throw error
    ctx.logger.warn(`intranet model discovery failed (${error.code}${error.failure.status === undefined ? '' : `, HTTP ${error.failure.status}`}); using configured fallback names. Check the gateway and reload this plugin to refresh.`)
    discovered = config.fallbackModels.map(id => ({ id, name: `${id} (离线兜底)` }))
  }
  if (lifetime.signal.aborted) return
  const profiles = resolveProfiles({
    [config.providerId]: {
      displayName: config.displayName,
      api: 'openai-completions',
      baseURL,
      headers: config.headers,
      models: configuredModels(discovered, config.models),
      defaultContextWindow: config.defaultContextWindow,
      defaultMaxTokens: config.defaultMaxTokens,
    },
  })
  const adapter = createContextAdapter(ctx, { profiles: () => profiles, resolveApiKey: () => Promise.resolve(apiKey) })
  ctx.llm.registerAdapter([config.providerId], adapter)
  ctx.llm.registerModelDiscovery(ctx.fiber.entry?.options.id ?? name, (request, signal) => {
    if (request.api !== undefined && request.api !== 'openai-completions') {
      throw new LlmError('intranet discovery requires the configured OpenAI-compatible protocol', 'INVALID_DISCOVERY')
    }
    if (request.provider !== undefined && request.provider !== config.providerId) {
      throw new LlmError('model discovery requested a different intranet provider', 'INVALID_DISCOVERY')
    }
    if (request.baseURL !== undefined && gatewayBase(request.baseURL) !== baseURL) {
      throw new LlmError('change the intranet plugin configuration before probing another endpoint', 'INVALID_DISCOVERY')
    }
    return probe({ ...config, ...request.apiKey === undefined ? {} : { apiKey: request.apiKey } },
      signal === undefined ? lifetime.signal : AbortSignal.any([signal, lifetime.signal]))
  })
}

/** Loader-facing plugin name and default discovery namespace. */
export const name = 'dsh-llm-intranet-sync'
/** Model registry required before discovery starts. */
export const inject = ['llm']
