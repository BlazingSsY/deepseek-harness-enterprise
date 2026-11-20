/** Opt-in fetch provider for explicitly approved intranet knowledge sites. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-web'
import { IntranetFetchProvider, type IntranetOrigin } from './intranet-provider.ts'

/** Exact approved origins and bounded response settings. */
export interface Config {
  /** Approved authorities; an empty list leaves the provider unavailable. */
  origins: IntranetOrigin[]
  /** Maximum response bytes retained before truncation. */
  maxResponseBytes: number
  /** Maximum decoded text characters retained. */
  maxBodyChars: number
  /** Complete request deadline in milliseconds. */
  timeoutMs: number
}

/** Validated settings with no implicit trusted destinations. */
export const Config: z<Partial<Config>, Config> = z.object({
  origins: z.array(z.object({ origin: z.string(), apiKeyEnv: z.string() })).default([]),
  maxResponseBytes: z.natural().min(1).default(5_000_000),
  maxBodyChars: z.natural().min(1).default(100_000),
  timeoutMs: z.natural().min(1).max(2_147_483_647).default(30_000),
})

/** Loader-facing provider name. */
export const name = 'web-fetch-intranet'
/** Required credential and web registries. */
export const inject = ['web', 'credentials']

/**
 * Register the approved-origin provider; each request re-resolves its credential.
 * @param ctx Context owning the provider registration.
 * @param config Validated origins and response limits.
 */
export function apply(ctx: Context, config: Config): void {
  const provider = new IntranetFetchProvider({
    maxResponseBytes: config.maxResponseBytes, maxBodyChars: config.maxBodyChars,
    timeoutMs: config.timeoutMs, maxRedirects: 0, userAgent: 'deepseek-harness-intranet',
  }, config.origins, async reference => (await ctx.credentials.resolve(credentialRef(reference)))?.value)
  ctx.effect(() => () => provider.dispose())
  ctx.web.registerFetchProvider(provider)
}
