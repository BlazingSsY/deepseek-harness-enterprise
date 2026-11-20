/** Explicit model-directory probing without route or settings mutation. */

import { assertUsableApiKey, LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmDiscoveredModel } from '@deepseek-ai/dsh-llm'
import { discoverModels } from '@deepseek-ai/dsh-llm-pi-ai/provider-support'
import { Config, gatewayBase } from './config.ts'
import type { IntranetSyncConfig } from './config.ts'

/**
 * Probe a configured gateway without changing settings or registered models.
 * @param input - gateway configuration using the plugin activation defaults.
 * @param signal - optional caller cancellation; the configured deadline always applies.
 * @returns deduplicated advertised models with disclosed capacities.
 * @throws LlmError with discovery, timeout, cancellation or credential codes and HTTP status in failure.status.
 */
export async function probeIntranetModels(input: IntranetSyncConfig, signal?: AbortSignal): Promise<readonly LlmDiscoveredModel[]> {
  const config = Config(input)
  const baseURL = gatewayBase(config.baseUrl)
  const apiKey = assertUsableApiKey(config.apiKey, 'intranet', 'apiKey')
  const deadline = AbortSignal.timeout(config.discoveryTimeoutMs)
  const operation = signal === undefined ? deadline : AbortSignal.any([signal, deadline])
  let models: readonly LlmDiscoveredModel[]
  try {
    models = await discoverModels({ baseURL, api: 'openai-completions', apiKey, signal: operation }, () => ({
      headers: config.headers,
      resolveApiKey: () => Promise.resolve(apiKey),
    }))
  } catch (cause) {
    if (signal?.aborted) throw new LlmError('intranet model discovery cancelled', 'ABORTED', { cause })
    if (deadline.aborted) throw new LlmError('intranet model discovery timed out; check the gateway or increase discoveryTimeoutMs', 'INTRANET_DISCOVERY_TIMEOUT', { cause })
    throw cause
  }
  const unique = [...new Map(models.map(model => [model.id, model])).values()]
  if (unique.length === 0) throw new LlmError('intranet gateway returned no models; check its model deployment', 'INTRANET_DISCOVERY_EMPTY')
  return unique
}
