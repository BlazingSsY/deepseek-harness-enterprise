/** Local deployment diagnostics; only an explicit report request may contact the configured gateway. */

import { arch, platform, release } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { SandboxBackendName } from '@deepseek-ai/dsh-sandbox'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

import type { IntranetDiagnosis, IntranetReport, IntranetSandboxBackend } from './types.ts'

/** Select the existing plugin discovery operation; no endpoint or credential is accepted from the Client. */
export interface Config {
  /** Loader entry id that owns the intranet model-discovery operation. */
  discoveryNamespace: string
  /** Route registered by that plugin. */
  providerId: string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    intranetDiagnostics: IntranetDiagnostics
  }
}

/** Narrow Node's structured transport failure without exposing its message or values. */
function transportCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  if ('code' in error && typeof error.code === 'string') return error.code
  return undefined
}

/** Classify structured codes only; no message parsing and no untrusted diagnostic text. */
const DNS_DIAGNOSIS_CODES: ReadonlySet<string> = new Set(['INTRANET_DNS_RESOLUTION_FAILED', 'ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'ERR_NAME_NOT_RESOLVED'])

function diagnosis(error: unknown): IntranetReport['gateway'] {
  const status = error instanceof LlmError ? error.failure.status ?? null : null
  if (status === 401 || status === 403) return { diagnosis: 'authentication', modelCount: null, httpStatus: status }
  let current = error
  const seen = new Set<unknown>()
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current)
    const code = transportCode(current)
    const result: IntranetDiagnosis | undefined = code === 'INTRANET_DISCOVERY_TIMEOUT' || code === 'TIMEOUT' || code === 'ETIMEDOUT' ? 'timeout'
      : code === 'NO_ADAPTER' || code === 'NO_DISCOVERY' ? 'not-configured'
        : code === 'INTRANET_DISCOVERY_EMPTY' ? 'empty-catalog'
          : code === 'ABORTED' ? 'cancelled'
            : code === 'INVALID_CREDENTIAL' || code === 'MISSING_CREDENTIAL' ? 'authentication'
              : code !== undefined && DNS_DIAGNOSIS_CODES.has(code) ? 'dns'
                : code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ENETUNREACH' || code === 'EHOSTUNREACH' ? 'connection'
                  : code !== undefined && ['CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID'].includes(code) ? 'certificate' : undefined
    if (result !== undefined) return { diagnosis: result, modelCount: null, httpStatus: status }
    current = 'cause' in current ? current.cause : undefined
  }
  return { diagnosis: 'unavailable', modelCount: null, httpStatus: status }
}

/** Local facts and an opt-in probe of the already-configured intranet model directory. */
export default class IntranetDiagnostics extends TypertRemoteService {
  static inject = ['llm']
  static Config = z.object({
    discoveryNamespace: z.string().min(1).default('dsh-llm-intranet-sync'),
    providerId: z.string().min(1).default('intranet-gateway'),
  })
  private readonly lifetime = new AbortController()
  private readonly pending = new Set<Promise<unknown>>()

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'intranetDiagnostics')
    ctx.effect(() => async () => {
      this.lifetime.abort()
      await Promise.allSettled(this.pending)
    })
  }

  /**
   * Collect local runtime facts and optionally test the configured model listing.
   * @param probe - false performs no network I/O; true explicitly requests gateway discovery.
   * @param signal - caller cancellation, combined with service lifetime for the probe.
   * @returns a report containing no endpoint, proxy URL, credentials, certificate path, or raw error text.
   */
  @Remote
  async report(probe: boolean, signal: AbortSignal): Promise<IntranetReport> {
    this.lifetime.signal.throwIfAborted()
    signal.throwIfAborted()
    const environment = launchEnvironmentOf(this.ctx)
    const present = (...names: string[]): boolean => names.some(name => Boolean(environment.getFrom(name, ['process', 'user-env'])?.value))
    const report = process.report.getReport()
    const header = 'header' in report && typeof report.header === 'object' && report.header !== null ? report.header : undefined
    const glibcVersion = header !== undefined && 'glibcVersionRuntime' in header && typeof header.glibcVersionRuntime === 'string'
      ? header.glibcVersionRuntime : null
    const combinedSignal = AbortSignal.any([signal, this.lifetime.signal])
    const sandbox = this.ctx.get('sandbox')
    let sandboxBackend: IntranetSandboxBackend | 'not-configured' = 'not-configured'
    if (sandbox !== undefined) {
      const pendingBackend = sandbox.activeBackend(combinedSignal)
      this.pending.add(pendingBackend)
      try {
        // Keep the portable client union aligned with Host SandboxBackendName in both directions.
        const backend: IntranetSandboxBackend = await pendingBackend
        const hostBackend: SandboxBackendName = backend
        sandboxBackend = hostBackend
      } finally {
        this.pending.delete(pendingBackend)
      }
    }
    const result: IntranetReport = {
      version: 1,
      generatedAt: new Date().toISOString(),
      environment: { platform: platform(), architecture: arch(), osRelease: release(), nodeVersion: process.versions.node, glibcVersion },
      network: {
        httpProxyConfigured: present('http_proxy', 'HTTP_PROXY'), httpsProxyConfigured: present('https_proxy', 'HTTPS_PROXY'),
        allProxyConfigured: present('all_proxy', 'ALL_PROXY'), noProxyConfigured: present('no_proxy', 'NO_PROXY'),
        extraCaConfigured: Boolean(environment.getFrom('NODE_EXTRA_CA_CERTS', ['process'])?.value),
      },
      sandbox: { backend: sandboxBackend },
      gateway: { diagnosis: 'not-tested', modelCount: null, httpStatus: null },
    }
    if (!probe) return result
    if (!this.ctx.llm.listProviders().some(provider => provider.id === this.config.providerId)) {
      return { ...result, gateway: { diagnosis: 'not-configured', modelCount: null, httpStatus: null } }
    }
    const pending = this.ctx.llm.discoverModels(this.config.discoveryNamespace, { provider: this.config.providerId }, combinedSignal)
    this.pending.add(pending)
    try {
      const models = await pending
      return { ...result, gateway: { diagnosis: models.length > 0 ? 'available' : 'empty-catalog', modelCount: models.length, httpStatus: null } }
    } catch (error) {
      return { ...result, gateway: diagnosis(error) }
    } finally {
      this.pending.delete(pending)
    }
  }
}
