/** OpenAI-compatible chat completion proxy with per-request secret lookup and line-buffered SSE sanitization. */
import type { ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { findVisibleUpstreamModel, type UpstreamModelTarget } from '../db/repository.ts'
import type { ClientKeyId, EnterpriseCompanyId, EnterpriseUserId } from '../types.ts'
import { isJsonObject, writeAuthResponse } from '../http/auth-routes.ts'
import { serializeEnterpriseError, type EnterpriseErrorCode } from '../http/errors.ts'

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

const SAFE_SSE_ERROR_DATA = JSON.stringify({ error: { code: 'upstream_error', message: '上游模型服务异常' } })
const SAFE_SSE_ERROR_FRAME = `data: ${SAFE_SSE_ERROR_DATA}\n\ndata: [DONE]\n\n`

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

function hasTopLevelError(payload: string): boolean {
  try {
    const parsed: unknown = JSON.parse(payload)
    return isJsonObject(parsed) && 'error' in parsed
  } catch {
    return false
  }
}

function collectSecrets(target: UpstreamModelTarget, baseUrl: string, upstreamOrigin: string): string[] {
  return [...new Set([target.upstreamApiKey, target.upstreamBaseUrl, baseUrl, upstreamOrigin])]
    .sort((a, b) => b.length - a.length)
}

/** Proxies authorized chat completion requests to configured upstream OpenAI endpoints. */
export class ProxyService {
  private readonly active = new Set<AbortController>()
  private readonly pending = new Set<Promise<void>>()
  private closing = false

  /**
   * @param db - Open enterprise database.
   * @param getUpstreamTimeoutMs - Reads the effective upstream timeout in
   *   milliseconds on every request so settings changes apply without a
   *   restart; for streaming replies it is the maximum upstream silence
   *   between chunks.
   * @param logger - Logger for gateway audit events.
   */
  constructor(
    private readonly db: DatabaseSync,
    private readonly getUpstreamTimeoutMs: () => number,
    private readonly logger: GatewayLogger,
  ) {}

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

    const controller = new AbortController()
    this.active.add(controller)
    const onClientClose = (): void => {
      controller.abort('client')
    }
    res.once('close', onClientClose)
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

      const upstreamResponse = await fetch(upstreamUrl, {
        method: 'POST',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          accept: stream ? 'text/event-stream' : 'application/json',
          authorization: `Bearer ${target.upstreamApiKey}`,
        },
        body: JSON.stringify({ ...body, model: target.upstreamModel }),
      })
      const ttfbMs = elapsedMs(startedPerf)

      if (!upstreamResponse.ok) {
        await upstreamResponse.body?.cancel()
        await replyUpstreamError(ttfbMs)
        return
      }

      if (!stream) {
        const outcome = await this.forwardNonStreaming(res, upstreamResponse, secrets)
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

      const outcome = await this.forwardStreaming(res, upstreamBody, secrets, controller.signal, armTimeout)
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
      this.active.delete(controller)
    }
  }

  private async forwardNonStreaming(
    res: ServerResponse,
    upstreamResponse: Response,
    secrets: readonly string[],
  ): Promise<{ status: number; code?: EnterpriseErrorCode }> {
    const rawText = await upstreamResponse.text()
    let hasError = true
    try {
      const parsed: unknown = JSON.parse(rawText)
      hasError = !isJsonObject(parsed) || 'error' in parsed
    } catch {
      // Non-JSON 2xx responses are mapped to a safe upstream_error.
    }
    if (hasError) {
      await writeAuthResponse(res, serializeEnterpriseError('upstream_error'))
      return { status: 502, code: 'upstream_error' }
    }
    const safeText = scrubSecrets(rawText, secrets)
    await writeAuthResponse(res, new Response(safeText, {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    }))
    return { status: 200 }
  }

  private async forwardStreaming(
    res: ServerResponse,
    body: ReadableStream<Uint8Array>,
    secrets: readonly string[],
    signal: AbortSignal,
    armIdleTimeout: () => void,
  ): Promise<{ status: number; code?: EnterpriseErrorCode }> {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders()
    armIdleTimeout()

    const reader = body.getReader()
    const decoder = new TextDecoder()
    let pending = ''
    let atEventBoundary = true
    // A function read keeps the flag honest for flow analysis: processLine flips it per line.
    const isAtEventBoundary = (): boolean => atEventBoundary

    const terminateWithError = (): void => {
      const prefix = atEventBoundary ? '' : '\n'
      res.write(prefix + SAFE_SSE_ERROR_FRAME)
    }

    const processLine = (rawLine: string): boolean => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim()
        if (payload.length > 0 && payload !== '[DONE]' && hasTopLevelError(payload)) {
          terminateWithError()
          return false
        }
      }
      const safeLine = scrubSecrets(line, secrets)
      res.write(safeLine + '\n')
      atEventBoundary = safeLine.length === 0
      return true
    }

    try {
      while (true) {
        const part = await reader.read()
        if (part.done) break
        if (part.value.byteLength > 0) armIdleTimeout()
        pending += decoder.decode(part.value, { stream: true })
        let newline = pending.indexOf('\n')
        while (newline !== -1) {
          const line = pending.slice(0, newline)
          pending = pending.slice(newline + 1)
          if (!processLine(line)) return { status: 502, code: 'upstream_error' }
          newline = pending.indexOf('\n')
        }
      }
      pending += decoder.decode()
      if (pending.length > 0 && !processLine(pending)) {
        return { status: 502, code: 'upstream_error' }
      }
      if (!isAtEventBoundary()) {
        res.write('\n')
      }
      return { status: 200 }
    } catch {
      if (signal.reason === 'client') return { status: 499 }
      terminateWithError()
      return { status: 502, code: 'upstream_error' }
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
