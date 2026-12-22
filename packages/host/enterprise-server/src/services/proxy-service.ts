/** OpenAI-compatible chat completion proxy with per-request secret lookup and line-buffered SSE sanitization. */
import type { ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { findVisibleUpstreamModel, type UpstreamModelTarget } from '../db/repository.ts'
import {
  formatShanghaiDayKey, readGatewayUsageIdentity, recordTokenUsage,
} from '../db/token-usage-repository.ts'
import type { ClientKeyId, EnterpriseCompanyId, EnterpriseUserId } from '../types.ts'
import { isJsonObject, writeAuthResponse } from '../http/auth-routes.ts'
import { serializeEnterpriseError, type EnterpriseErrorCode } from '../http/errors.ts'
import {
  createStreamingUsageScanner, estimatePromptTokens, estimateResponseCompletionTokens, normalizeChatUsage,
  type TokenUsageNumbers,
} from './token-usage-estimator.ts'

/** Structured gateway logger interface. */
export interface GatewayLogger {
  /**
   * Emit a structured gateway audit record.
   * @param format - Fixed event label.
   * @param details - Non-secret request metadata.
   */
  info(format: string, details: object): void
}

/** Gateway request log entry excluding bodies, upstream URLs, and credentials. */
export interface GatewayRequestLog {
  /** Gateway endpoint path. */
  route: '/v1/models' | '/v1/chat/completions'
  /** Requested public model identifier, if parsed. */
  modelId?: string
  /** Authenticated user identifier, if resolved. */
  userId?: EnterpriseUserId
  /** Authenticated client key identifier, if resolved. */
  clientKeyId?: ClientKeyId
  /** Final HTTP status code written or observed. */
  status: number
  /** Public enterprise error code when rejected or failed. */
  code?: EnterpriseErrorCode
  /** Whether the request selected streaming mode. */
  stream?: boolean
  /** Total request duration in milliseconds. */
  durationMs: number
  /** Time to first upstream response headers in milliseconds. */
  ttfbMs?: number
}

/** Authenticated account context passed from the gateway guard. */
export interface GatewayCaller {
  /** Authenticated user ID. */
  userId: EnterpriseUserId
  /** Current user company for grant checks. */
  companyId: EnterpriseCompanyId
  /** Authenticated installation key ID. */
  clientKeyId: ClientKeyId
}

interface UsageContext {
  userId: string
  companyId: string
  departmentId: string
  companyName: string
  departmentName: string
  modelId: string
  modelDisplayName: string
}

const SAFE_SSE_ERROR_DATA = JSON.stringify({ error: { code: 'upstream_error', message: '上游模型服务异常' } })
const SAFE_SSE_ERROR_FRAME = `data: ${SAFE_SSE_ERROR_DATA}\n\ndata: [DONE]\n\n`
const MAX_CHAT_COMPLETION_N = 4
const MAX_ERROR_BODY_BYTES = 64 * 1024

/** Default maximum SSE pending line size in bytes (4 MiB). */
export const DEFAULT_MAX_SSE_LINE_BYTES = 4 * 1024 * 1024

/** Default maximum non-streaming upstream response size in bytes (16 MiB). */
export const DEFAULT_MAX_NON_STREAMING_RESPONSE_BYTES = 16 * 1024 * 1024

const DEFAULT_UNSUPPORTED_STREAM_OPTIONS_TTL_MS = 3_600_000
const DEFAULT_MAX_UNSUPPORTED_STREAM_OPTIONS = 1_024
const UPSTREAM_CHAT_FIELDS = new Set([
  'messages', 'model', 'stream', 'stream_options', 'temperature', 'top_p', 'n', 'stop', 'max_tokens',
  'max_completion_tokens', 'presence_penalty', 'frequency_penalty', 'logit_bias', 'logprobs', 'top_logprobs',
  'user', 'seed', 'response_format', 'tools', 'tool_choice', 'parallel_tool_calls', 'modalities',
  'prediction', 'reasoning_effort', 'thinking', 'chat_template_kwargs', 'thinking_token_budget',
  'enable_thinking',
])

/** Optional injectable protection limits for the gateway proxy. */
export interface ProxyServiceOptions {
  /** Maximum single SSE line / pending buffer in bytes. Default: 4 MiB. */
  maxSseLineBytes?: number
  /** Maximum buffered non-streaming upstream response body in bytes. Default: 16 MiB. */
  maxNonStreamingResponseBytes?: number
  /** Maximum cached unsupported-stream-options upstream entries. Default: 1,024. */
  maxUnsupportedStreamOptions?: number
  /** Time-to-live for cached unsupported-stream-options upstreams in milliseconds. Default: 1 hour. */
  unsupportedStreamOptionsTtlMs?: number
}

function completionLimitField(body: object): string | undefined {
  const record = body as Record<string, unknown>
  if ('n' in record) {
    const n = record['n']
    if (n !== null && (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > MAX_CHAT_COMPLETION_N)) return 'n'
  }
  for (const field of ['max_tokens', 'max_completion_tokens'] as const) {
    if (field in record) {
      const value = record[field]
      if (value !== null) {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return field
      }
    }
  }
  return undefined
}

async function readBoundedStreamText(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string | undefined> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return undefined
      }
      chunks.push(part.value)
    }
  } finally {
    reader.releaseLock()
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader()
  const chunks: Uint8Array[] = []
  let remaining = maxBytes
  try {
    while (remaining > 0) {
      const part = await reader.read()
      if (part.done) break
      const value = part.value.subarray(0, remaining)
      chunks.push(value)
      remaining -= value.byteLength
    }
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

function waitForDrain(res: ServerResponse, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const cleanup = (): void => {
      res.off('drain', onDrain)
      signal.removeEventListener('abort', onAbort)
    }
    const onDrain = (): void => {
      cleanup()
      resolve(true)
    }
    const onAbort = (): void => {
      cleanup()
      resolve(false)
    }
    res.once('drain', onDrain)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Emit a structured gateway audit event.
 * @param logger - Service logger.
 * @param entry - Safe gateway metadata without credentials or payloads.
 */
export function logGatewayRequest(logger: GatewayLogger, entry: GatewayRequestLog): void {
  logger.info('enterprise.gateway.request', entry)
}

/**
 * Compute elapsed milliseconds since a performance.now() timestamp.
 * @param startedPerf - Baseline timestamp from `performance.now()`.
 * @returns Non-negative rounded elapsed milliseconds.
 */
export function elapsedMs(startedPerf: number): number {
  return Math.max(0, Math.round(performance.now() - startedPerf))
}

function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret.length > 0 && out.includes(secret)) {
      out = out.replaceAll(secret, '[REDACTED]')
    }
  }
  return out
}

function collectSecrets(target: UpstreamModelTarget, baseUrl: string, upstreamOrigin: string): string[] {
  return [...new Set([target.upstreamApiKey, target.upstreamBaseUrl, baseUrl, upstreamOrigin])]
    .filter(secret => secret.length > 0)
    .sort((a, b) => b.length - a.length)
}

/** Proxies authorized chat completion requests to configured upstream OpenAI endpoints. */
export class ProxyService {
  private readonly active = new Set<AbortController>()
  private readonly pending = new Set<Promise<void>>()
  private readonly unsupportedStreamOptionsUpstreams = new Map<string, number>()
  private readonly maxSseLineBytes: number
  private readonly maxNonStreamingResponseBytes: number
  private readonly maxUnsupportedStreamOptions: number
  private readonly unsupportedStreamOptionsTtlMs: number
  private closing = false

  /**
   * @param db - Open enterprise database.
   * @param getUpstreamTimeoutMs - Reads the effective upstream timeout in
   *   milliseconds on every request so settings changes apply without a
   *   restart; for streaming replies it is the maximum upstream silence
   *   between chunks.
   * @param logger - Logger for gateway audit events.
   * @param now - Clock returning Unix milliseconds for usage day buckets.
   * @param options - Optional injectable body and cache limits.
   */
  constructor(
    private readonly db: DatabaseSync,
    private readonly getUpstreamTimeoutMs: () => number,
    private readonly logger: GatewayLogger,
    private readonly now: () => number = Date.now,
    options: ProxyServiceOptions = {},
  ) {
    this.maxSseLineBytes = options.maxSseLineBytes ?? DEFAULT_MAX_SSE_LINE_BYTES
    this.maxNonStreamingResponseBytes = options.maxNonStreamingResponseBytes ?? DEFAULT_MAX_NON_STREAMING_RESPONSE_BYTES
    this.maxUnsupportedStreamOptions = options.maxUnsupportedStreamOptions ?? DEFAULT_MAX_UNSUPPORTED_STREAM_OPTIONS
    this.unsupportedStreamOptionsTtlMs = options.unsupportedStreamOptionsTtlMs ?? DEFAULT_UNSUPPORTED_STREAM_OPTIONS_TTL_MS
  }

  /** Abort active upstream calls and wait for in-flight handlers to finish before DB shutdown. */
  async close(): Promise<void> {
    this.closing = true
    for (const controller of this.active) {
      controller.abort('shutdown')
    }
    await Promise.allSettled(this.pending)
  }

  /**
   * Authorize the requested model and proxy the OpenAI chat completion request.
   * @param res - Outgoing HTTP server response.
   * @param caller - Authenticated gateway caller context.
   * @param body - Validated JSON request object.
   */
  async proxyChatCompletion(res: ServerResponse, caller: GatewayCaller, body: object): Promise<void> {
    const startedPerf = performance.now()
    if (this.closing) {
      await this.writeError(res, 'service_unavailable', {
        userId: caller.userId,
        clientKeyId: caller.clientKeyId,
        startedPerf,
      })
      return
    }
    const work = this.forwardChatCompletion(res, caller, body, startedPerf)
    this.pending.add(work)
    try {
      await work
    } finally {
      this.pending.delete(work)
    }
  }

  private async writeError(
    res: ServerResponse,
    code: EnterpriseErrorCode,
    meta: {
      modelId?: string
      userId: EnterpriseUserId
      clientKeyId: ClientKeyId
      stream?: boolean
      startedPerf: number
      ttfbMs?: number
      field?: string
    },
  ): Promise<void> {
    const response = serializeEnterpriseError(code, meta.field === undefined ? {} : { field: meta.field })
    await writeAuthResponse(res, response)
    logGatewayRequest(this.logger, {
      route: '/v1/chat/completions',
      ...(meta.modelId === undefined ? {} : { modelId: meta.modelId }),
      userId: meta.userId,
      clientKeyId: meta.clientKeyId,
      ...(meta.stream === undefined ? {} : { stream: meta.stream }),
      status: response.status,
      code,
      durationMs: elapsedMs(meta.startedPerf),
      ...(meta.ttfbMs === undefined ? {} : { ttfbMs: meta.ttfbMs }),
    })
  }

  private async forwardChatCompletion(
    res: ServerResponse,
    caller: GatewayCaller,
    body: object,
    startedPerf: number,
  ): Promise<void> {
    if (!('model' in body) || typeof body.model !== 'string' || body.model.length === 0) {
      await this.writeError(res, 'invalid_request', {
        userId: caller.userId,
        clientKeyId: caller.clientKeyId,
        startedPerf,
        field: 'model',
      })
      return
    }

    const modelId = body.model
    const stream = 'stream' in body && body.stream === true
    const target = findVisibleUpstreamModel(this.db, modelId, caller.companyId)
    if (target === undefined) {
      await this.writeError(res, 'model_not_allowed', {
        modelId,
        userId: caller.userId,
        clientKeyId: caller.clientKeyId,
        stream,
        startedPerf,
      })
      return
    }

    const usageContext = this.buildUsageContext(caller, modelId, target.displayName ?? '')
    const invalidField = completionLimitField(body)
    if (invalidField !== undefined) {
      await this.writeError(res, 'invalid_request', {
        modelId,
        userId: caller.userId,
        clientKeyId: caller.clientKeyId,
        stream,
        startedPerf,
        field: invalidField,
      })
      return
    }

    const controller = new AbortController()
    this.active.add(controller)
    const onClientClose = (): void => {
      controller.abort('client')
    }
    res.once('close', onClientClose)
    res.once('error', onClientClose)
    // Streaming requests measure upstream silence, not total duration: every received
    // chunk re-arms the timer, so a long stream never times out while data keeps arriving.
    let timer: ReturnType<typeof setTimeout> | undefined
    const armTimeout = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => { controller.abort('timeout') }, this.getUpstreamTimeoutMs())
    }
    armTimeout()

    const replyUpstreamError = (ttfbMs?: number): Promise<void> => this.writeError(res, 'upstream_error', {
      modelId,
      userId: caller.userId,
      clientKeyId: caller.clientKeyId,
      stream,
      startedPerf,
      ...(ttfbMs === undefined ? {} : { ttfbMs }),
    })

    try {
      const baseUrl = target.upstreamBaseUrl.replace(/\/+$/u, '')
      const upstreamUrl = `${baseUrl}/chat/completions`
      const upstreamOrigin = new URL(upstreamUrl).origin
      const secrets = collectSecrets(target, baseUrl, upstreamOrigin)

      const upstreamKey = `${target.upstreamBaseUrl}::${target.upstreamModel}`
      let blockedUntil = this.unsupportedStreamOptionsUpstreams.get(upstreamKey)
      if (blockedUntil !== undefined && blockedUntil <= this.now()) {
        this.unsupportedStreamOptionsUpstreams.delete(upstreamKey)
        blockedUntil = undefined
      }
      const injectStreamOptions = stream
        && !Object.prototype.hasOwnProperty.call(body, 'stream_options')
        && blockedUntil === undefined
      const sendUpstream = (payload: Record<string, unknown>): Promise<Response> => {
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          accept: stream ? 'text/event-stream' : 'application/json',
        }
        if (target.upstreamApiKey.length > 0) headers.authorization = `Bearer ${target.upstreamApiKey}`
        return fetch(upstreamUrl, {
          method: 'POST',
          redirect: 'manual',
          signal: controller.signal,
          headers,
          body: JSON.stringify(payload),
        })
      }
      const basePayload: Record<string, unknown> = {}
      for (const [field, value] of Object.entries(body)) {
        if (!UPSTREAM_CHAT_FIELDS.has(field)) continue
        if (value === null || value === undefined) continue
        basePayload[field] = value
      }
      basePayload.model = target.upstreamModel
      const maxTokensCap = Math.min(target.maxOutputTokens ?? target.contextLength, target.contextLength)
      for (const field of ['max_tokens', 'max_completion_tokens'] as const) {
        const value = basePayload[field]
        if (typeof value === 'number' && value > maxTokensCap) {
          basePayload[field] = maxTokensCap
        }
      }
      let upstreamResponse = await sendUpstream(
        injectStreamOptions ? { ...basePayload, stream_options: { include_usage: true } } : basePayload,
      )
      if (stream && injectStreamOptions && upstreamResponse.status === 400) {
        const errorText = await readBoundedResponseText(upstreamResponse, MAX_ERROR_BODY_BYTES)
        if (!/stream_options|include_usage/iu.test(errorText)) {
          await replyUpstreamError(elapsedMs(startedPerf))
          return
        }
        this.rememberUnsupportedStreamOptions(upstreamKey, this.now())
        upstreamResponse = await sendUpstream(basePayload)
      }
      const ttfbMs = elapsedMs(startedPerf)

      if (!upstreamResponse.ok) {
        await upstreamResponse.body?.cancel()
        await replyUpstreamError(ttfbMs)
        return
      }

      if (!stream) {
        const outcome = await this.forwardNonStreaming(res, upstreamResponse, secrets, body, usageContext)
        logGatewayRequest(this.logger, {
          route: '/v1/chat/completions',
          modelId,
          userId: caller.userId,
          clientKeyId: caller.clientKeyId,
          stream: false,
          durationMs: elapsedMs(startedPerf),
          ttfbMs,
          ...outcome,
        })
        return
      }

      const upstreamBody = upstreamResponse.body
      const upstreamContentType = upstreamResponse.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (upstreamBody === null || upstreamContentType === 'application/json') {
        await upstreamBody?.cancel()
        await replyUpstreamError(ttfbMs)
        return
      }

      const outcome = await this.forwardStreaming(
        res, upstreamBody, secrets, controller.signal, () => { controller.abort('line_too_long') }, armTimeout, body, usageContext,
      )
      logGatewayRequest(this.logger, {
        route: '/v1/chat/completions',
        modelId,
        userId: caller.userId,
        clientKeyId: caller.clientKeyId,
        stream: true,
        durationMs: elapsedMs(startedPerf),
        ttfbMs,
        ...outcome,
      })
    } catch {
      if (controller.signal.reason === 'client') {
        logGatewayRequest(this.logger, {
          route: '/v1/chat/completions',
          modelId,
          userId: caller.userId,
          clientKeyId: caller.clientKeyId,
          stream,
          status: 499,
          durationMs: elapsedMs(startedPerf),
        })
        return
      }
      await replyUpstreamError()
    } finally {
      clearTimeout(timer)
      res.off('close', onClientClose)
      res.off('error', onClientClose)
      this.active.delete(controller)
    }
  }

  private buildUsageContext(caller: GatewayCaller, modelId: string, modelDisplayName: string): UsageContext {
    let identity = { departmentId: '', companyName: '', departmentName: '' }
    try {
      identity = readGatewayUsageIdentity(this.db, caller.userId)
    } catch (_error) {
      // Usage identity lookup must never block a model request.
    }
    return {
      userId: caller.userId,
      companyId: caller.companyId,
      departmentId: identity.departmentId,
      companyName: identity.companyName,
      departmentName: identity.departmentName,
      modelId,
      modelDisplayName,
    }
  }

  private recordUsage(context: UsageContext, numbers: TokenUsageNumbers, source: 'exact' | 'estimated'): void {
    try {
      const timestamp = this.now()
      recordTokenUsage(this.db, {
        dayKey: formatShanghaiDayKey(timestamp),
        companyId: context.companyId,
        departmentId: context.departmentId,
        userId: context.userId,
        modelId: context.modelId,
        modelDisplayName: context.modelDisplayName,
        companyNameSnapshot: context.companyName,
        departmentNameSnapshot: context.departmentName,
        requestCount: 1,
        exactRequestCount: source === 'exact' ? 1 : 0,
        estimatedRequestCount: source === 'estimated' ? 1 : 0,
        promptTokens: numbers.promptTokens,
        completionTokens: numbers.completionTokens,
        totalTokens: numbers.totalTokens,
        firstRequestAt: timestamp,
        lastRequestAt: timestamp,
      })
    } catch (_error) {
      // Usage accounting must never interrupt or delay a model response.
    }
  }

  private recordNonStreamingUsage(parsed: Record<string, unknown>, requestBody: object, context: UsageContext): void {
    try {
      const usage = normalizeChatUsage(parsed['usage'])
      if (usage !== undefined) {
        this.recordUsage(context, usage, 'exact')
        return
      }
      const promptTokens = estimatePromptTokens(requestBody)
      const completionTokens = estimateResponseCompletionTokens(parsed)
      this.recordUsage(context, {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      }, 'estimated')
    } catch (_error) {
      // Usage estimation failures never affect the proxied response.
    }
  }

  private recordStreamingUsage(
    scanner: ReturnType<typeof createStreamingUsageScanner>,
    requestBody: object,
    context: UsageContext,
    outcome: { status: number; code?: EnterpriseErrorCode },
  ): void {
    try {
      const usage = scanner.lastUsage()
      if (usage !== undefined) {
        this.recordUsage(context, usage, 'exact')
        return
      }
      const completionTokens = scanner.outputTokens()
      if (outcome.status !== 200 && completionTokens === 0) return
      const promptTokens = estimatePromptTokens(requestBody)
      this.recordUsage(context, {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      }, 'estimated')
    } catch (_error) {
      // Usage estimation failures never affect the proxied stream.
    }
  }

  private rememberUnsupportedStreamOptions(upstreamKey: string, now: number): void {
    if (this.unsupportedStreamOptionsUpstreams.size >= this.maxUnsupportedStreamOptions) {
      for (const oldest of this.unsupportedStreamOptionsUpstreams.keys()) {
        this.unsupportedStreamOptionsUpstreams.delete(oldest)
        break
      }
    }
    this.unsupportedStreamOptionsUpstreams.set(upstreamKey, now + this.unsupportedStreamOptionsTtlMs)
  }

  private async forwardNonStreaming(
    res: ServerResponse,
    upstreamResponse: Response,
    secrets: readonly string[],
    requestBody: object,
    usageContext: UsageContext,
  ): Promise<{ status: number; code?: EnterpriseErrorCode }> {
    const rawText = upstreamResponse.body === null
      ? undefined
      : await readBoundedStreamText(upstreamResponse.body, this.maxNonStreamingResponseBytes)
    if (rawText === undefined) {
      await writeAuthResponse(res, serializeEnterpriseError('upstream_error'))
      return { status: 502, code: 'upstream_error' }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      // Non-JSON 2xx responses are mapped to a safe upstream_error.
      parsed = undefined
    }
    if (!isJsonObject(parsed) || 'error' in parsed) {
      await writeAuthResponse(res, serializeEnterpriseError('upstream_error'))
      return { status: 502, code: 'upstream_error' }
    }
    const safeText = scrubSecrets(rawText, secrets)
    await writeAuthResponse(res, new Response(safeText, {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    }))
    this.recordNonStreamingUsage(parsed as Record<string, unknown>, requestBody, usageContext)
    return { status: 200 }
  }

  private async forwardStreaming(
    res: ServerResponse,
    body: ReadableStream<Uint8Array>,
    secrets: readonly string[],
    signal: AbortSignal,
    abortOnLineTooLong: () => void,
    armIdleTimeout: () => void,
    requestBody: object,
    usageContext: UsageContext,
  ): Promise<{ status: number; code?: EnterpriseErrorCode }> {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders()
    armIdleTimeout()

    const reader = body.getReader()
    const decoder = new TextDecoder('utf-8')
    const scanner = createStreamingUsageScanner()
    let pending = ''
    let atEventBoundary = true
    // A function read keeps the flag honest for flow analysis: processLine flips it per line.
    const isAtEventBoundary = (): boolean => atEventBoundary

    const writeOutput = async (text: string): Promise<boolean> => {
      if (res.write(text)) return true
      return waitForDrain(res, signal)
    }

    const terminateWithError = async (): Promise<boolean> => {
      const prefix = atEventBoundary ? '' : '\n'
      return writeOutput(prefix + SAFE_SSE_ERROR_FRAME)
    }

    const finish = (
      outcome: { status: number; code?: EnterpriseErrorCode },
    ): { status: number; code?: EnterpriseErrorCode } => {
      this.recordStreamingUsage(scanner, requestBody, usageContext, outcome)
      return outcome
    }

    const closedOutcome = (): { status: number; code?: EnterpriseErrorCode } => signal.reason === 'client'
      ? { status: 499 }
      : { status: 502, code: 'upstream_error' }
    const tooLong = (text: string): boolean => Buffer.byteLength(text, 'utf8') > this.maxSseLineBytes
    const failLineTooLong = async (): Promise<{ status: number; code?: EnterpriseErrorCode }> => {
      abortOnLineTooLong()
      await terminateWithError()
      return finish({ status: 502, code: 'upstream_error' })
    }

    const processLine = async (rawLine: string): Promise<'continue' | 'upstream_error' | 'client_closed'> => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim()
        if (payload.length > 0 && payload !== '[DONE]') {
          let parsed: unknown
          try {
            parsed = JSON.parse(payload)
          } catch {
            parsed = undefined
          }
          if (isJsonObject(parsed)) {
            if ('error' in parsed) {
              const written = await terminateWithError()
              return written ? 'upstream_error' : 'client_closed'
            }
            try {
              scanner.observeChunk(parsed as Record<string, unknown>)
            } catch (_error) {
              // Usage scanning must never interrupt streamed response forwarding.
            }
          }
        }
      }
      const safeLine = scrubSecrets(line, secrets)
      const written = await writeOutput(safeLine + '\n')
      if (!written) return 'client_closed'
      atEventBoundary = safeLine.length === 0
      return 'continue'
    }

    try {
      while (true) {
        const part = await reader.read()
        if (part.done) break
        armIdleTimeout()
        pending += decoder.decode(part.value, { stream: true })
        let newline = pending.indexOf('\n')
        while (newline !== -1) {
          const line = pending.slice(0, newline)
          pending = pending.slice(newline + 1)
          if (tooLong(line)) return await failLineTooLong()
          const outcome = await processLine(line)
          if (outcome === 'upstream_error') return finish({ status: 502, code: 'upstream_error' })
          if (outcome === 'client_closed') return finish(closedOutcome())
          newline = pending.indexOf('\n')
        }
        if (tooLong(pending)) return await failLineTooLong()
      }
      pending += decoder.decode()
      if (tooLong(pending)) return await failLineTooLong()
      if (pending.length > 0) {
        const outcome = await processLine(pending)
        if (outcome === 'upstream_error') return finish({ status: 502, code: 'upstream_error' })
        if (outcome === 'client_closed') return finish(closedOutcome())
      }
      if (!isAtEventBoundary()) {
        const written = await writeOutput('\n')
        if (!written) return finish(closedOutcome())
      }
      return finish({ status: 200 })
    } catch {
      if (signal.reason === 'client') return finish({ status: 499 })
      await terminateWithError()
      return finish({ status: 502, code: 'upstream_error' })
    } finally {
      try {
        await reader.cancel()
      } catch (_error) {
        // Stream errors were already handled before closing the reader.
      }
      reader.releaseLock()
      if (signal.reason !== 'client') {
        res.end()
      }
    }
  }
}
