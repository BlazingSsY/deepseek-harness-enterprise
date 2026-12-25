/** Probe upstream OpenAI-compatible gateways for administrators with a short timeout. */
import type { DatabaseSync } from 'node:sqlite'
import { readStoredUpstreamModel, type StoredUpstreamModel } from '../db/repository.ts'

/** Fixed short probe deadline; gateway traffic uses the configurable runtime timeout. */
export const PROBE_TIMEOUT_MS = 10_000

/** Minimal standard 1x1 transparent PNG used for the vision capability probe. */
export const PROBE_IMAGE_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

/** Where to send a probe and which credential to present. */
export type ProbeRequest = {
  /** Upstream OpenAI-compatible base URL. */
  upstreamBaseUrl: string
  /** Upstream model identifier sent to both probe phases. */
  upstreamModel?: string
  /** Bearer credential, or undefined to probe without authorization. */
  upstreamApiKey?: string
}

/** Sanitized probe outcome with no upstream headers, bodies, or credentials. */
export type ProbeOutcome = {
  /** Whether the upstream answered successfully. */
  ok: boolean
  /** HTTP status of the successful text probe, or the failing probe status; null for a network failure. */
  statusCode: number | null
  /** Total probe duration in milliseconds. */
  latencyMs: number
  /** Fixed sanitized reason string or capability explanation. */
  detail: string
  /** Whether the upstream accepted image input; present only after a successful text probe. */
  supportsImage?: boolean
  /** Administrator-facing modality label; present only after a successful text probe. */
  modalityLabel?: string
}

type ChatProbeResult =
  | { kind: 'http'; status: number; embeddedError: boolean }
  | { kind: 'timeout' }
  | { kind: 'network' }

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

/**
 * Detect a scheme, host, or port change between two validated gateway base URLs.
 * @param current - Existing gateway base URL.
 * @param next - Candidate gateway base URL.
 * @returns True when the URLs have different origins.
 */
export function isCrossOriginUpstreamChange(current: string, next: string): boolean {
  return new URL(next).origin !== new URL(current).origin
}

function statusDetail(statusCode: number): string {
  if (statusCode === 401 || statusCode === 403) return '上游 API Key 无效或未授权 (' + String(statusCode) + ')'
  if (statusCode === 404) return '上游模型名不存在 (404)'
  if (statusCode === 408 || statusCode === 504) return '上游响应超时 (' + String(statusCode) + ')'
  if (statusCode >= 500) return '上游服务错误 (' + String(statusCode) + ')'
  return '上游返回 HTTP ' + String(statusCode)
}

function hasEmbeddedError(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && 'error' in parsed
  } catch {
    return false
  }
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
   * Probe an upstream model in two phases: first a minimal non-streaming text
   * chat completion, then a 1x1 PNG image-input request to detect vision
   * support. A pure-text model rejecting the image request stays connected.
   * @param request - Validated probe inputs.
   * @returns The sanitized outcome; never carries upstream payload content.
   */
  async probe(request: ProbeRequest): Promise<ProbeOutcome> {
    const startedPerf = performance.now()
    const base = request.upstreamBaseUrl.replace(/\/+$/u, '')
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' }
    if (request.upstreamApiKey !== undefined && request.upstreamApiKey.length > 0) {
      headers.authorization = `Bearer ${request.upstreamApiKey}`
    }
    const modelName = request.upstreamModel?.trim() ?? ''

    const finish = (
      ok: boolean, statusCode: number | null, detail: string,
      modality?: { supportsImage: boolean; modalityLabel: string },
    ): ProbeOutcome => ({
      ok,
      statusCode,
      latencyMs: Math.max(0, Math.round(performance.now() - startedPerf)),
      detail,
      ...(modality === undefined ? {} : modality),
    })

    if (modelName === '') return finish(false, null, '缺少上游模型名')

    const chatRequest = async (payload: Record<string, unknown>): Promise<ChatProbeResult> => {
      const controller = new AbortController()
      const timer = setTimeout(() => { controller.abort('timeout') }, PROBE_TIMEOUT_MS)
      try {
        const response = await fetch(base + '/chat/completions', {
          method: 'POST',
          redirect: 'manual',
          signal: controller.signal,
          headers,
          body: JSON.stringify(payload),
        })
        if (!response.ok) {
          await response.body?.cancel()
          return { kind: 'http', status: response.status, embeddedError: false }
        }
        const text = await response.text()
        return { kind: 'http', status: response.status, embeddedError: hasEmbeddedError(text) }
      } catch (error) {
        if (controller.signal.reason === 'timeout') return { kind: 'timeout' }
        const name = (error as Error).name
        if (name === 'TimeoutError' || name === 'AbortError') return { kind: 'timeout' }
        return { kind: 'network' }
      } finally {
        clearTimeout(timer)
      }
    }

    const textPhase = await chatRequest({
      model: modelName,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
      stream: false,
    })
    if (textPhase.kind === 'timeout') return finish(false, null, '连接超时')
    if (textPhase.kind === 'network') return finish(false, null, '网络连接失败')
    if (textPhase.status < 200 || textPhase.status >= 300) {
      return finish(false, textPhase.status, statusDetail(textPhase.status))
    }
    if (textPhase.embeddedError) return finish(false, textPhase.status, '上游返回错误响应')

    const visionPhase = await chatRequest({
      model: modelName,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '1' },
            { type: 'image_url', image_url: { url: PROBE_IMAGE_DATA_URL } },
          ],
        },
      ],
      max_tokens: 1,
      stream: false,
    })
    if (visionPhase.kind === 'timeout') {
      return finish(true, textPhase.status, '连通正常，未支持图片输入（图片探测超时）', {
        supportsImage: false, modalityLabel: '文本',
      })
    }
    if (visionPhase.kind === 'network') {
      return finish(true, textPhase.status, '连通正常，未支持图片输入（图片探测网络失败）', {
        supportsImage: false, modalityLabel: '文本',
      })
    }
    if (visionPhase.status < 200 || visionPhase.status >= 300) {
      return finish(true, textPhase.status, '连通正常，未支持图片输入（图片探测返回 HTTP ' + String(visionPhase.status) + '）', {
        supportsImage: false, modalityLabel: '文本',
      })
    }
    if (visionPhase.embeddedError) {
      return finish(true, textPhase.status, '连通正常，未支持图片输入（图片探测返回错误响应）', {
        supportsImage: false, modalityLabel: '文本',
      })
    }
    return finish(true, textPhase.status, '连通正常，支持图片输入', {
      supportsImage: true, modalityLabel: '文本、图片',
    })
  }
}
