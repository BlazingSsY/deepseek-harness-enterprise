/** Gateway settings and URL validation shared by activation and explicit discovery. */

import z from '@deepseek-ai/schemastery'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { ModelProfileConfig } from '@deepseek-ai/dsh-llm-pi-ai/provider-support'
import type { PiAiModelProfile } from '@deepseek-ai/dsh-llm-pi-ai/provider-support'

/** Gateway discovery and explicit capability overrides for its pi-ai route. */
export interface IntranetSyncConfig {
  /** HTTP(S) gateway root or v1 base; credentials, query parameters and fragments are rejected. */
  baseUrl: string
  /** Bearer credential; !!js may read a deployment-owned environment variable. */
  apiKey: string
  /** Names retained when initial discovery fails; these are not local model weights. */
  fallbackModels?: string[]
  /** Unique route id; defaults to intranet-gateway. */
  providerId?: string
  /** Selector label; defaults to 企业内网大模型服务. */
  displayName?: string
  /** Complete discovery deadline in milliseconds; defaults to 3000. */
  discoveryTimeoutMs?: number
  /** Explicit per-model capabilities, overriding discovered values and adding unlisted models. */
  models?: PiAiModelProfile[]
  /** Context capacity when neither discovery nor a model override specifies it; defaults to 131072. */
  defaultContextWindow?: number
  /** Output capacity when neither discovery nor a model override specifies it; defaults to 16384. */
  defaultMaxTokens?: number
  /** Deployment-owned headers sent to discovery and inference; Bearer authentication takes precedence. */
  headers?: Record<string, string>
}

/** Validate endpoint configuration before discovery or route registration. */
export const Config = z.object({
  baseUrl: z.string().min(1).required(),
  apiKey: z.string().min(1).required(),
  fallbackModels: z.array(z.string().min(1)).default(['deepseek-r1', 'deepseek-v3']),
  providerId: z.string().min(1).default('intranet-gateway'),
  displayName: z.string().min(1).default('企业内网大模型服务'),
  discoveryTimeoutMs: z.natural().min(1).max(2_147_483_647).default(3000),
  models: z.array(ModelProfileConfig),
  defaultContextWindow: z.natural().min(1).default(131072),
  defaultMaxTokens: z.natural().min(1).default(16384),
  headers: z.dict(z.string()),
})

/**
 * Resolve the legacy root/v1 spelling without allowing credentials in a diagnostic URL.
 * @param raw - configured HTTP(S) gateway root or v1 base.
 * @returns the normalized v1 base without a trailing slash.
 */
export function gatewayBase(raw: string): string {
  let url: URL
  try { url = new URL(raw) }
  catch (cause) { throw new LlmError('intranet baseUrl must be an absolute HTTP(S) URL', 'INVALID_CONFIG', { cause }) }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new LlmError('intranet baseUrl must use HTTP(S) without URL credentials, query parameters or fragments', 'INVALID_CONFIG')
  }
  const base = url.href.replace(/\/+$/, '')
  return base.endsWith('/v1') ? base : `${base}/v1`
}
