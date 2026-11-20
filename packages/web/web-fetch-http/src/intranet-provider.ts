/** Exact-origin access to deployment-approved knowledge sites, with pinned DNS and no redirects. */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'
import { WebError } from '@deepseek-ai/dsh-web'
import type { WebFetchRequest, WebFetchResult } from '@deepseek-ai/dsh-web'
import { timeoutOf } from '@deepseek-ai/dsh-timeout'
import { HttpFetchProvider, type HttpFetchLimits } from './provider.ts'
import { raceWithSignal, requestPinned, type AddressResolver, type PinnedResponse, type PublicAddress } from './network.ts'
import { validateFetchUrl } from './policy.ts'

/** One administrator-approved authority and its optional bearer credential reference. */
export interface IntranetOrigin {
  /** HTTP(S) origin, without a path, query, fragment, wildcard, or embedded credentials. */
  origin: string
  /** Credential reference resolved afresh for each request; never an inline token. */
  apiKeyEnv?: string
}

/** Resolve credentials without exposing their values to model requests or diagnostics. */
export type IntranetCredentialResolver = (reference: string) => Promise<string | undefined>

/** Fetches only explicitly approved origins, including private and loopback addresses. */
export class IntranetFetchProvider extends HttpFetchProvider {
  override readonly id = 'intranet'
  private readonly origins = new Map<string, IntranetOrigin>()
  private readonly lifetime = new AbortController()
  private readonly pending = new Set<Promise<WebFetchResult>>()

  /**
   * @param limits Transport limits; redirects are always disabled for this provider.
   * @param origins Approved exact origins, optionally with a bearer credential reference.
   * @param credential Resolves a configured reference at request time.
   * @param resolver Resolves and pins one address set per request.
   */
  constructor(
    limits: HttpFetchLimits,
    origins: readonly IntranetOrigin[],
    private readonly credential: IntranetCredentialResolver,
    private readonly resolver: AddressResolver = lookup,
  ) {
    super({ ...limits, maxRedirects: 0 })
    for (const entry of origins) {
      const url = validateFetchUrl(entry.origin)
      if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || entry.origin.includes('*')) {
        throw new Error('web-fetch-intranet: each origin must contain only its scheme, hostname and optional port')
      }
      if (entry.apiKeyEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry.apiKeyEnv)) {
        throw new Error('web-fetch-intranet: apiKeyEnv must name a credential reference')
      }
      if (this.origins.has(url.origin)) throw new Error('web-fetch-intranet: duplicate origin')
      this.origins.set(url.origin, { ...entry, origin: url.origin })
    }
  }

  override available(): boolean {
    return this.origins.size > 0 && !this.lifetime.signal.aborted
  }

  override async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    const combined = signal === undefined ? this.lifetime.signal : AbortSignal.any([signal, this.lifetime.signal])
    const task = super.fetch(request, combined)
    this.pending.add(task)
    try {
      return await task
    } catch (error) {
      if (error instanceof WebError && error.code === 'WEB_PROVIDER_ERROR') {
        throw new WebError('Could not read the approved intranet site; check its availability and trusted certificate', 'WEB_PROVIDER_ERROR')
      }
      throw error
    } finally {
      this.pending.delete(task)
    }
  }

  /** Cancel active requests and wait for their transports to close before releasing dependencies. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await Promise.allSettled(this.pending)
  }

  protected override async requestOnce(url: URL, signal: AbortSignal): Promise<PinnedResponse> {
    const entry = this.origins.get(url.origin)
    if (entry === undefined) throw new WebError('This site is not in the approved intranet origins', 'WEB_BLOCKED_URL')
    const headers: Record<string, string> = {
      'user-agent': this.limits.userAgent,
      accept: 'text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8',
    }
    try {
      if (entry.apiKeyEnv !== undefined) {
        const token = await raceWithSignal(this.credential(entry.apiKeyEnv), signal)
        if (token === undefined || token.length === 0) {
          throw new WebError('Configure the credential for this intranet site before fetching it', 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE')
        }
        headers.authorization = `Bearer ${token}`
      }
      const addresses = await this.resolve(url.hostname, signal)
      return await requestPinned(url, addresses, headers, signal)
    } catch (error) {
      if (error instanceof WebError) throw error
      if (timeoutOf(signal, 'WEB_FETCH_TIMEOUT') !== undefined) {
        throw new WebError('Intranet fetch timed out', 'WEB_FETCH_TIMEOUT')
      }
      if (signal.aborted) throw new WebError('Intranet fetch cancelled', 'WEB_ABORTED')
      throw new WebError('Could not reach the approved intranet site; check its address and trusted certificate', 'WEB_PROVIDER_ERROR')
    }
  }

  private async resolve(hostname: string, signal: AbortSignal): Promise<PublicAddress[]> {
    const host = hostname.replace(/^\[|\]$/g, '')
    const family = isIP(host)
    const resolved = family === 0
      ? await raceWithSignal(this.resolver(host, { all: true, order: 'verbatim' }), signal)
      : [{ address: host, family }]
    if (resolved.length === 0) throw new WebError('The intranet hostname has no addresses', 'WEB_PROVIDER_ERROR')
    return resolved.map((entry) => {
      if ((entry.family !== 4 && entry.family !== 6) || isIP(entry.address) !== entry.family) {
        throw new WebError('The intranet hostname returned an invalid address', 'WEB_PROVIDER_ERROR')
      }
      const address = ipaddr.process(entry.address)
      if (!['unicast', 'private', 'loopback', 'uniqueLocal'].includes(address.range())) {
        throw new WebError('Link-local, multicast and unspecified destinations are not allowed', 'WEB_BLOCKED_URL')
      }
      return { address: entry.address, family: entry.family }
    })
  }
}
