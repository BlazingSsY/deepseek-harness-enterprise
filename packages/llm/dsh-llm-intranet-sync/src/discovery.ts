/** Explicit model-directory probing without route or settings mutation. */

import { attributionHeaders, LlmError } from '@deepseek-ai/dsh-llm'
import type { ModelModality } from '@deepseek-ai/dsh-llm'
import { readBounded, readGatewayHttpFailure, readListing } from '@deepseek-ai/dsh-llm-pi-ai/provider-support'
import { gatewayBase } from './config.ts'
import type { IntranetCatalogSnapshot, IntranetDiscoveredModel } from './types.ts'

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
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

interface RawListingRow {
  readonly raw: Record<string, unknown>
}

/** Raw object rows aligned with `readListing`'s returned models, in listing order. */
function rawListingRows(body: unknown): RawListingRow[] {
  const listing = body as { data?: unknown; models?: unknown } | null
  const data = listing?.data
  const entries: { readonly key?: string; readonly raw: unknown }[] = Array.isArray(data)
    ? (data as readonly unknown[]).map(raw => ({ raw }))
    : Object.entries(listing?.models as Record<string, unknown>).map(([key, raw]) => ({ key, raw }))
  const rows: RawListingRow[] = []
  for (const { key, raw } of entries) {
    if (!isRecord(raw)) continue
    const rawId = ownValue(raw, 'id')
    const id = typeof key === 'string' && key.length > 0 ? key
      : typeof rawId === 'string' && rawId.length > 0 ? rawId : undefined
    if (id === undefined) continue
    rows.push({ raw })
  }
  return rows
}

function ownValue(record: Record<string, unknown>, key: string): unknown {
  return record[key]
}

/** Whether a listing row advertises image input, preferring explicit capabilities. */
function supportsImage(raw: Record<string, unknown>): boolean {
  const capabilities = ownValue(raw, 'capabilities')
  if (isRecord(capabilities)) {
    const image = ownValue(capabilities, 'image')
    if (typeof image === 'boolean') return image
  }
  const snake = ownValue(raw, 'input_modalities')
  const camel = ownValue(raw, 'inputModalities')
  const modalities = Array.isArray(snake) ? snake : Array.isArray(camel) ? camel : []
  return modalities.includes('image')
}

/** Extract the trimmed gateway description, bounded to a safe display length. */
function modelDescription(raw: Record<string, unknown>): string | undefined {
  const value = ownValue(raw, 'description')
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed.slice(0, 500)
}

/** Extract the trimmed gateway-configured provider display name, bounded to 40 characters. */
function providerDisplayNameOf(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined
  const value = ownValue(body, 'providerDisplayName')
  return typeof value === 'string' && value.trim().length > 0 ? value.trim().slice(0, 40) : undefined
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
 * @returns models in gateway order retaining the first entry per id, plus the provider display name when configured.
 */
export async function probeIntranetCatalog(input: ProbeOptions, signal?: AbortSignal): Promise<IntranetCatalogSnapshot> {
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
    const body: unknown = JSON.parse(await readBounded(response, 'intranet gateway'))
    const listed = readListing(body, input.onInvalidCapability)
    const rows = rawListingRows(body)
    const models: IntranetDiscoveredModel[] = listed.map((model, index) => {
      const raw = (rows[index] as RawListingRow).raw
      const image = supportsImage(raw)
      const description = modelDescription(raw)
      const inputModalities: readonly ModelModality[] = image ? ['text', 'image'] : ['text']
      return {
        ...model,
        inputModalities,
        ...description === undefined ? {} : { description },
      }
    })
    const seen = new Set<string>()
    const deduped = models.filter((model) => {
      if (seen.has(model.id)) return false
      seen.add(model.id)
      return true
    })
    const providerDisplayName = providerDisplayNameOf(body)
    return {
      models: deduped,
      ...providerDisplayName === undefined ? {} : { providerDisplayName },
    }
  } catch (error) {
    if (signal?.aborted) throw new LlmError('intranet model discovery cancelled', 'ABORTED')
    if (deadline.aborted) throw LlmError.fromFailure({ message: 'intranet model discovery timed out', code: 'INTRANET_DISCOVERY_TIMEOUT' })
    if (error instanceof IntranetDiscoveryError) throw error
    if (isDnsResolutionFailure(error)) throw LlmError.fromFailure({ message: 'intranet gateway DNS resolution failed', code: 'INTRANET_DNS_RESOLUTION_FAILED' })
    throw new LlmError('intranet model discovery failed', 'DISCOVERY_FAILED')
  }
}

/**
 * Probe the configured gateway using both credentials and the caller's deadline.
 * @param input - authenticated gateway connection and optional capability warning sink.
 * @param signal - additional cancellation from the caller.
 * @returns models in gateway order, retaining the first entry for each id.
 */
export async function probeIntranetModels(input: ProbeOptions, signal?: AbortSignal): Promise<readonly IntranetDiscoveredModel[]> {
  return (await probeIntranetCatalog(input, signal)).models
}
