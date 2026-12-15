/** Probe upstream OpenAI-compatible gateways for administrators with a short timeout. */
import type { DatabaseSync } from 'node:sqlite'
import { readStoredUpstreamModel, type StoredUpstreamModel } from '../db/repository.ts'

/** Fixed short probe deadline; gateway traffic uses the configurable runtime timeout. */
export const PROBE_TIMEOUT_MS = 10_000

/** Where to send a probe and which credential to present. */
export type ProbeRequest = {
  /** Upstream OpenAI-compatible base URL. */
  upstreamBaseUrl: string
  /** Upstream model identifier for the chat completions fallback. */
  upstreamModel?: string
  /** Bearer credential, or undefined to probe without authorization. */
  upstreamApiKey?: string
}

/** Sanitized probe outcome with no upstream headers, bodies, or credentials. */
export type ProbeOutcome = {
  /** Whether the upstream answered successfully. */
  ok: boolean
  /** HTTP status of the final probe attempt, or null for a network failure. */
  statusCode: number | null
  /** Total probe duration in milliseconds. */
  latencyMs: number
  /** Fixed sanitized reason string. */
  detail: string
}

/**
 * Validate an upstream base URL with the gateway's rules: `http:` or `https:`,
 * no userinfo, query, or fragment.
 * @param value - Submitted base URL.
 * @returns The trimmed URL text when it is a safe gateway origin, or undefined.
 */
export function parseUpstreamBaseUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (url.username !== '' || url.password !== '') return undefined
  if (url.search !== '' || url.hash !== '') return undefined
  return trimmed
}

/**
 * Compare two gateway base URLs as the same destination, ignoring whitespace
 * and trailing slashes.
 * @param left - First gateway base URL.
 * @param right - Second gateway base URL.
 * @returns Whether both URLs address the same upstream endpoint.
 */
export function sameUpstreamBaseUrl(left: string, right: string): boolean {
  const normalize = (value: string): string => value.trim().replace(/\/+$/u, '')
  return normalize(left) === normalize(right)
}

function statusDetail(statusCode: number, phase: 'models' | 'chat'): string {
  if (statusCode === 401 || statusCode === 403) return '上游 API Key 无效或未授权 (' + String(statusCode) + ')'
  if (statusCode === 404) return phase === 'chat' ? '上游模型名不存在 (404)' : '上游接口不存在 (404)'
  if (statusCode === 408 || statusCode === 504) return '上游响应超时 (' + String(statusCode) + ')'
  if (statusCode >= 500) return '上游服务错误 (' + String(statusCode) + ')'
  return '上游返回 HTTP ' + String(statusCode)
}

/** Sends bounded, credential-safe probes against configured upstream gateways. */
export class UpstreamProbeService {
  /**
   * @param db - Open enterprise database used to reuse a stored model key.
   */
  constructor(private readonly db: DatabaseSync) {}

  /**
   * Resolve the probe inputs for a stored model, reusing its encrypted-at-rest
   * credential when the administrator did not supply a replacement.
   * @param modelId - Public model ID.
   * @param upstreamApiKey - Optional replacement credential.
   * @returns The stored routing record, or undefined when the model is absent.
   */
  resolveModelTarget(modelId: string, upstreamApiKey: string | undefined): StoredUpstreamModel | undefined {
    const stored = readStoredUpstreamModel(this.db, modelId)
    if (stored === undefined) return undefined
    if (upstreamApiKey === undefined || upstreamApiKey.trim() === '') return stored
    return { ...stored, upstreamApiKey: upstreamApiKey.trim() }
  }

  /**
   * Probe an upstream gateway: request `/models`, then fall back to a minimal
   * `max_tokens: 1` chat completion when a model is supplied.
   * @param request - Validated probe inputs.
   * @returns The sanitized outcome; never carries upstream payload content.
   */
  async probe(request: ProbeRequest): Promise<ProbeOutcome> {
    const startedPerf = performance.now()
    const base = request.upstreamBaseUrl.replace(/\/+$/u, '')
    const headers: Record<string, string> = {}
    if (request.upstreamApiKey !== undefined && request.upstreamApiKey.length > 0) {
      headers.authorization = `Bearer ${request.upstreamApiKey}`
    }

    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort('timeout') }, PROBE_TIMEOUT_MS)
    const finish = (ok: boolean, statusCode: number | null, detail: string): ProbeOutcome => ({
      ok,
      statusCode,
      latencyMs: Math.max(0, Math.round(performance.now() - startedPerf)),
      detail,
    })
    try {
      const modelsResponse = await fetch(base + '/models', { redirect: 'manual', signal: controller.signal, headers })
      if (modelsResponse.ok) {
        await modelsResponse.body?.cancel()
        return finish(true, modelsResponse.status, '连通正常')
      }
      await modelsResponse.body?.cancel()

      if (request.upstreamModel !== undefined && request.upstreamModel.length > 0) {
        const chatResponse = await fetch(base + '/chat/completions', {
          method: 'POST',
          redirect: 'manual',
          signal: controller.signal,
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: request.upstreamModel,
            max_tokens: 1,
            messages: [{ role: 'user', content: 'ping' }],
          }),
        })
        if (chatResponse.ok) {
          await chatResponse.body?.cancel()
          return finish(true, chatResponse.status, '连通正常')
        }
        await chatResponse.body?.cancel()
        return finish(false, chatResponse.status, statusDetail(chatResponse.status, 'chat'))
      }
      return finish(false, modelsResponse.status, statusDetail(modelsResponse.status, 'models'))
    } catch (error) {
      if (controller.signal.reason === 'timeout') return finish(false, null, '连接超时')
      if ((error as Error).name === 'TimeoutError') return finish(false, null, '连接超时')
      return finish(false, null, '网络连接失败')
    } finally {
      clearTimeout(timer)
    }
  }
}
