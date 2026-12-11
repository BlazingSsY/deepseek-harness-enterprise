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

/** Structured transport codes that identify a DNS name-resolution failure. */
const DNS_RESOLUTION_CODES: ReadonlySet<string> = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'ERR_NAME_NOT_RESOLVED'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * Whether a fetch failure chain is a DNS name-resolution failure rather than a refused
 * connection, TLS error, or timeout. Node emits structured `code`s (`ENOTFOUND`,
 * `EAI_AGAIN`, `EAI_NONAME`, undici's `ERR_NAME_NOT_RESOLVED`) while some wrapped
 * getaddrinfo failures carry only the syscall name in the innermost cause's message;
 * only codes and that fixed marker are inspected, never host names or free text.
 * @param error - failure thrown by the gateway transport, possibly wrapping cause chains.
 * @returns whether the failure chain identifies a DNS name-resolution failure.
 */
export function isDnsResolutionFailure(error: unknown): boolean {
  let current: unknown = error
  const seen = new Set<unknown>()
  while (isRecord(current) && !seen.has(current)) {
    seen.add(current)
    if (typeof current.code === 'string' && DNS_RESOLUTION_CODES.has(current.code)) return true
    if (typeof current.message === 'string' && current.message.toLowerCase().includes('getaddrinfo')) return true
    current = current.cause
  }
  return false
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
    if (isDnsResolutionFailure(error)) throw new LlmError('intranet gateway DNS resolution failed', 'INTRANET_DNS_RESOLUTION_FAILED')
    throw new LlmError('intranet model discovery failed', 'DISCOVERY_FAILED')
  }
}
