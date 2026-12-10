/** Gateway settings and URL validation shared by activation and explicit discovery. */

import z from '@deepseek-ai/schemastery'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { ENTERPRISE_LLM_PROVIDER_ID } from '@deepseek-ai/dsh-identity-enterprise/provider-id'

/** Timing and model defaults for the embedded enterprise gateway. */
export interface IntranetSyncConfig {
  /** Unique route id; defaults to intranet. */
  providerId?: string
  /** Selector label; defaults to 企业内网大模型服务. */
  displayName?: string
  /** Complete discovery deadline in milliseconds; defaults to 3000. */
  discoveryTimeoutMs?: number
  /** Interval between catalog refreshes in milliseconds; defaults to 1800000. */
  refreshIntervalMs?: number
  /** Initial probe backoff in milliseconds; defaults to 5000. */
  probeInitialBackoffMs?: number
  /** Maximum probe backoff in milliseconds; defaults to 1800000. */
  probeMaxBackoffMs?: number
  /** Context capacity when neither discovery nor embedded capabilities specify it; defaults to 131072. */
  defaultContextWindow?: number
  /** Output capacity when neither discovery nor embedded capabilities specify it; defaults to 16384. */
  defaultMaxTokens?: number
  /** Deployment-owned headers for discovery and inference. Enterprise credentials take precedence. */
  headers?: Record<string, string>
}

const settings = {
  providerId: z.string().min(1).default(ENTERPRISE_LLM_PROVIDER_ID),
  displayName: z.string().min(1).default('企业内网大模型服务'),
  discoveryTimeoutMs: z.natural().min(1).max(2_147_483_647).default(3000),
  refreshIntervalMs: z.natural().min(1).max(2_147_483_647).default(1_800_000),
  probeInitialBackoffMs: z.natural().min(1).max(2_147_483_647).default(5_000),
  probeMaxBackoffMs: z.natural().min(1).max(2_147_483_647).default(1_800_000),
  defaultContextWindow: z.natural().min(1).default(131072),
  defaultMaxTokens: z.natural().min(1).default(16384),
  headers: z.dict(z.string()).default({}),
}
const settingsSchema = z.object(settings)

/** Validate plugin settings and reject unknown fields by name. */
export const Config = z.transform(settingsSchema, (input): ReturnType<typeof settingsSchema> => {
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(settings, key)) {
      throw new z.ValidationError(`intranet sync: unknown field "${key}"`, { path: [key] })
    }
  }
  return settingsSchema(input)
}).default({})

/**
 * Resolve the legacy root/v1 spelling without allowing credentials in a diagnostic URL.
 * @param raw - configured HTTP(S) gateway root or v1 base.
 * @returns the normalized v1 base without a trailing slash.
 */
export function gatewayBase(raw: string): string {
  let url: URL
  try { url = new URL(raw) }
  catch (cause) { throw new LlmError('intranet gatewayBase must be an absolute HTTP(S) URL', 'INVALID_CONFIG', { cause }) }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new LlmError('intranet gatewayBase must use HTTP(S) without URL credentials, query parameters or fragments', 'INVALID_CONFIG')
  }
  const base = url.href.replace(/\/+$/, '')
  return base.endsWith('/v1') ? base : `${base}/v1`
}
