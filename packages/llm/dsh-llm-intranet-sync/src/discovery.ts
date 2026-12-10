/** Explicit model-directory probing without route or settings mutation. */

import { attributionHeaders, LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmDiscoveredModel } from '@deepseek-ai/dsh-llm'
import { readBounded, readGatewayHttpFailure, readListing } from '@deepseek-ai/dsh-llm-pi-ai/provider-support'
import { gatewayBase } from './config.ts'

interface ProbeOptions {
  baseURL: string
  accessToken: string
  clientKey: string
  discoveryTimeoutMs: number
  headers?: Readonly<Record<string, string>>
  onInvalidCapability?: (id: string, field: string) => void
}

/** HTTP status and recognized server error code without endpoint or credential details. */
export class IntranetDiscoveryError extends LlmError {
  /**
   * @param status - status of the failed gateway response.
   * @param serverCode - recognized error code in its bounded JSON body.
   */
  constructor(status: number, readonly serverCode?: string) {
    super('intranet gateway request failed (HTTP ' + String(status) + ')', 'DISCOVERY_FAILED', { status, ...serverCode === undefined ? {} : { serverCode } })
  }
}

/**
 * Probe the configured gateway using both credentials and the caller's deadline.
 * @param input - authenticated gateway connection and optional capability warning sink.
 * @param signal - additional cancellation from the caller.
 * @returns models in gateway order, retaining the first entry for each id.
 */
export async function probeIntranetModels(input: ProbeOptions, signal?: AbortSignal): Promise<readonly LlmDiscoveredModel[]> {
  const url = gatewayBase(input.baseURL) + '/models'
  const deadline = AbortSignal.timeout(input.discoveryTimeoutMs)
  const operation = signal === undefined ? deadline : AbortSignal.any([signal, deadline])
  try {
    const headers = new Headers(Object.entries(input.headers ?? {}))
    headers.set('accept', 'application/json')
    headers.set('authorization', 'Bearer ' + input.accessToken)
    headers.set('x-dsh-client-key', input.clientKey)
    for (const [key, value] of Object.entries(attributionHeaders())) headers.set(key, value)
    const response = await fetch(url, { method: 'GET', headers, signal: operation, redirect: 'error' })
    if (!response.ok) {
      const { serverCode } = await readGatewayHttpFailure(response)
      throw new IntranetDiscoveryError(response.status, serverCode)
    }
    const models = readListing(JSON.parse(await readBounded(response, 'intranet gateway')), input.onInvalidCapability)
    const seen = new Set<string>()
    return models.filter((model) => {
      if (seen.has(model.id)) return false
      seen.add(model.id)
      return true
    })
  } catch (error) {
    if (signal?.aborted) throw new LlmError('intranet model discovery cancelled', 'ABORTED')
    if (deadline.aborted) throw new LlmError('intranet model discovery timed out', 'INTRANET_DISCOVERY_TIMEOUT')
    if (error instanceof IntranetDiscoveryError) throw error
    throw new LlmError('intranet model discovery failed', 'DISCOVERY_FAILED')
  }
}
