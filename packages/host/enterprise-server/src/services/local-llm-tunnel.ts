/** Authenticated per-user tunnel registry connecting bridge requests to desktop-win7 clients. */
import type { HostedWebLogger } from './hosted-web-manager.ts'

const MAX_REQUEST_ID_LENGTH = 128
const MAX_REQUEST_BODIES = 64
const MAX_REQ_BODY_CHUNK_BYTES = 256 * 1024
const MAX_RES_CHUNK_BYTES = 2 * 1024 * 1024
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000

/** Request metadata sent from the server bridge to the desktop tunnel client. */
export interface LocalLlmReqStartMessage {
  readonly type: 'req_start'
  readonly requestId: string
  readonly url: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly tlsInsecureSkipVerify: boolean
  readonly hasBody: boolean
}

/** One base64-encoded request body chunk sent to the desktop tunnel client. */
export interface LocalLlmReqBodyMessage {
  readonly type: 'req_body'
  readonly requestId: string
  readonly data: string
}

/** Marks the end of a tunnel request body. */
export interface LocalLlmReqEndMessage {
  readonly type: 'req_end'
  readonly requestId: string
}

/** Requests the desktop client to abort one in-flight upstream request. */
export interface LocalLlmReqAbortMessage {
  readonly type: 'req_abort'
  readonly requestId: string
}

/** Upstream response status and headers returned by the desktop tunnel client. */
export interface LocalLlmResHeadMessage {
  readonly type: 'res_head'
  readonly requestId: string
  readonly status: number
  readonly statusText: string
  readonly headers: Record<string, string>
}

/** One base64-encoded upstream response body chunk. */
export interface LocalLlmResChunkMessage {
  readonly type: 'res_chunk'
  readonly requestId: string
  readonly data: string
}

/** Marks successful completion of an upstream response stream. */
export interface LocalLlmResEndMessage {
  readonly type: 'res_end'
  readonly requestId: string
}

/** Reports an upstream failure before or during a response stream. */
export interface LocalLlmResErrorMessage {
  readonly type: 'res_error'
  readonly requestId: string
  readonly message: string
  readonly code?: string
}

/** All JSON text messages exchanged over the local model tunnel. */
export type LocalLlmTunnelMessage =
  | LocalLlmReqStartMessage
  | LocalLlmReqBodyMessage
  | LocalLlmReqEndMessage
  | LocalLlmReqAbortMessage
  | LocalLlmResHeadMessage
  | LocalLlmResChunkMessage
  | LocalLlmResEndMessage
  | LocalLlmResErrorMessage

/** Transport abstraction implemented by the upgraded WebSocket connection. */
export interface LocalLlmTunnelConnection {
  /** Stable transport label for diagnostics. */
  readonly transport: string
  /** Send one protocol message; returns `false` when the transport is no longer writable. */
  send(message: LocalLlmTunnelMessage): boolean
  /** Optional asynchronous backpressure wait resolving `true` once the transport can accept more data. */
  readonly waitForDrain?: () => Promise<boolean>
  /** Close the transport with an optional WebSocket status code and reason. */
  close(code?: number, reason?: string): void
  /** Whether the transport can still carry messages. */
  isOpen(): boolean
}

/** Callbacks receiving the streamed response for one bridge-dispatched request. */
export interface LocalLlmResponseHandlers {
  /** Called once with the upstream status, status text, and filtered headers. */
  onHead(head: { status: number; statusText: string; headers: Record<string, string> }): void
  /** Called for each upstream response body chunk in arrival order. */
  onChunk(chunk: Buffer): void
  /** Called after the final response chunk. */
  onEnd(): void
  /** Called when the tunnel closes, is replaced, or reports an upstream error. */
  onError(error: Error): void
}

/** Request payload dispatched from the bridge to one user's desktop tunnel. */
export interface LocalLlmDispatchRequest {
  /** Target upstream URL restricted to http/https by the desktop client. */
  readonly url: string
  /** HTTP method for the upstream request. */
  readonly method: string
  /** Request headers after authentication header stripping. */
  readonly headers: Record<string, string>
  /** Optional request body bytes sent as one base64 chunk. */
  readonly body?: Buffer | undefined
  /** Whether the desktop client should skip TLS verification for this request only. */
  readonly tlsInsecureSkipVerify: boolean
}

/** Outcome of attempting to dispatch one request through a user's tunnel. */
export type LocalLlmDispatchResult = 'sent' | 'offline' | 'capacity'

interface PendingTunnelRequest {
  readonly handlers: LocalLlmResponseHandlers
  timer: NodeJS.Timeout
}

interface TunnelRecord {
  readonly connection: LocalLlmTunnelConnection
  readonly pending: Map<string, PendingTunnelRequest>
}

/**
 * Parse an RFC 6455 text frame payload as a tunnel protocol message.
 * @param raw - Raw text frame bytes or string payload.
 * @returns the decoded protocol message, or undefined when malformed.
 */
export function parseLocalLlmTunnelMessage(raw: Buffer | string): LocalLlmTunnelMessage | undefined {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8')
  let decoded: unknown
  try {
    decoded = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return undefined
  const record = decoded as Record<string, unknown>
  const type = record['type']
  const requestId = record['requestId']
  if (typeof type !== 'string' || typeof requestId !== 'string' || requestId.length === 0 || requestId.length > MAX_REQUEST_ID_LENGTH) {
    return undefined
  }
  switch (type) {
    case 'req_start': {
      const url = record['url']
      const method = record['method']
      const headers = record['headers']
      const tlsInsecureSkipVerify = record['tlsInsecureSkipVerify']
      const hasBody = record['hasBody']
      if (typeof url !== 'string' || typeof method !== 'string' || !isStringRecord(headers)) return undefined
      return {
        type,
        requestId,
        url,
        method,
        headers,
        tlsInsecureSkipVerify: tlsInsecureSkipVerify === true,
        hasBody: hasBody === true,
      }
    }
    case 'req_body':
    case 'res_chunk': {
      const data = record['data']
      if (typeof data !== 'string') return undefined
      return { type, requestId, data }
    }
    case 'req_end':
    case 'req_abort':
    case 'res_end':
      return { type, requestId }
    case 'res_head': {
      const status = record['status']
      const statusText = record['statusText']
      const headers = record['headers']
      if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) return undefined
      if (typeof statusText !== 'string' || !isStringRecord(headers)) return undefined
      return { type, requestId, status, statusText, headers }
    }
    case 'res_error': {
      const message = record['message']
      const code = record['code']
      if (typeof message !== 'string') return undefined
      return {
        type,
        requestId,
        message,
        ...(typeof code === 'string' ? { code } : {}),
      }
    }
    default:
      return undefined
  }
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  for (const entry of Object.values(value)) {
    if (typeof entry !== 'string') return false
  }
  return true
}

/** Wait for transport drain while allowing an AbortSignal to interrupt the wait immediately. */
async function waitForDrainWithAbort(
  wait: () => Promise<boolean>,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (signal === undefined) return await wait()
  if (signal.aborted) return false
  const cleanups: Array<() => void> = []
  const aborted = new Promise<boolean>((resolve) => {
    const onAbort = (): void => { resolve(false) }
    signal.addEventListener('abort', onAbort, { once: true })
    cleanups.push(() => { signal.removeEventListener('abort', onAbort) })
  })
  try {
    return await Promise.race([wait(), aborted])
  } finally {
    for (const cleanup of cleanups) cleanup()
  }
}

/** In-memory mapping from authenticated enterprise user IDs to live desktop tunnel connections. */
export class LocalLlmTunnelRegistry {
  private readonly connections = new Map<string, TunnelRecord>()
  private readonly requestTimeoutMs: number

  constructor(private readonly logger?: HostedWebLogger, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    this.requestTimeoutMs = requestTimeoutMs
  }

  private registerPending(
    record: TunnelRecord,
    requestId: string,
    handlers: LocalLlmResponseHandlers,
  ): PendingTunnelRequest {
    const pending: PendingTunnelRequest = {
      handlers,
      timer: setTimeout(() => { this.timeoutPending(record, requestId, pending) }, this.requestTimeoutMs),
    }
    pending.timer.unref()
    record.pending.set(requestId, pending)
    return pending
  }

  private refreshPendingTimeout(record: TunnelRecord, requestId: string, pending: PendingTunnelRequest): void {
    clearTimeout(pending.timer)
    pending.timer = setTimeout(() => { this.timeoutPending(record, requestId, pending) }, this.requestTimeoutMs)
    pending.timer.unref()
  }

  private timeoutPending(record: TunnelRecord, requestId: string, pending: PendingTunnelRequest): void {
    record.pending.delete(requestId)
    if (record.connection.isOpen()) record.connection.send({ type: 'req_abort', requestId })
    pending.handlers.onError(new Error('Local LLM tunnel request timed out'))
  }

  /**
   * Register a newly authenticated desktop tunnel for `userId`.
   * Any previous connection for the same user is cleanly aborted and closed.
   * @param userId - Authoritative user ID from the signed session cookie.
   * @param connection - Live tunnel transport for that user.
   */
  attach(userId: string, connection: LocalLlmTunnelConnection): void {
    const previous = this.connections.get(userId)
    if (previous !== undefined && previous.connection !== connection) {
      const entries = [...previous.pending.entries()]
      previous.pending.clear()
      for (const [requestId, pending] of entries) {
        clearTimeout(pending.timer)
        previous.connection.send({ type: 'req_abort', requestId })
        pending.handlers.onError(new Error('Local LLM tunnel replaced by a newer connection'))
      }
      previous.connection.close(4001, 'replaced')
      this.logger?.info?.('Local LLM tunnel replaced', userId)
    }
    this.connections.set(userId, { connection, pending: new Map() })
  }

  /**
   * Remove a tunnel connection if it is still the active one for `userId`.
   * All pending requests are failed so bridge responses cannot hang.
   * @param userId - Enterprise user owning the tunnel.
   * @param connection - Connection instance being closed.
   */
  detach(userId: string, connection: LocalLlmTunnelConnection): void {
    const current = this.connections.get(userId)
    if (current === undefined || current.connection !== connection) return
    this.connections.delete(userId)
    const entries = [...current.pending.values()]
    current.pending.clear()
    for (const pending of entries) {
      clearTimeout(pending.timer)
      pending.handlers.onError(new Error('Local LLM desktop tunnel closed'))
    }
  }

  /**
   * Whether the user currently has an open desktop tunnel connection.
   * @param userId - Enterprise user identifier.
   * @returns `true` when a live tunnel exists.
   */
  hasTunnel(userId: string): boolean {
    const record = this.connections.get(userId)
    return record !== undefined && record.connection.isOpen()
  }

  /**
   * Dispatch one request through the user's current desktop tunnel.
   * @param userId - Enterprise user bound to the bridge token and tunnel.
   * @param requestId - Unique request identifier for this exchange.
   * @param request - Target URL, headers, optional body, and per-request TLS policy.
   * @param handlers - Streamed response callbacks.
   * @returns `'sent'` when the request was written to an active tunnel, otherwise the rejection reason.
   */
  dispatch(
    userId: string,
    requestId: string,
    request: LocalLlmDispatchRequest,
    handlers: LocalLlmResponseHandlers,
  ): LocalLlmDispatchResult {
    const record = this.connections.get(userId)
    if (record === undefined || !record.connection.isOpen()) return 'offline'
    if (record.pending.size >= MAX_REQUEST_BODIES) return 'capacity'
    const pending = this.registerPending(record, requestId, handlers)
    const start: LocalLlmReqStartMessage = {
      type: 'req_start',
      requestId,
      url: request.url,
      method: request.method,
      headers: request.headers,
      tlsInsecureSkipVerify: request.tlsInsecureSkipVerify,
      hasBody: request.body !== undefined && request.body.byteLength > 0,
    }
    let sent = record.connection.send(start)
    if (sent && request.body !== undefined) {
      for (let offset = 0; offset < request.body.byteLength && sent; offset += MAX_REQ_BODY_CHUNK_BYTES) {
        const chunk = request.body.subarray(offset, offset + MAX_REQ_BODY_CHUNK_BYTES)
        const body: LocalLlmReqBodyMessage = {
          type: 'req_body',
          requestId,
          data: chunk.toString('base64'),
        }
        sent = record.connection.send(body)
      }
      if (request.body.byteLength === 0) {
        sent = record.connection.send({ type: 'req_body', requestId, data: '' })
      }
    }
    if (sent) {
      sent = record.connection.send({ type: 'req_end', requestId })
    }
    if (!sent) {
      record.pending.delete(requestId)
      clearTimeout(pending.timer)
      return 'offline'
    }
    return 'sent'
  }

  /**
   * Dispatch one request asynchronously, awaiting transport backpressure (`drain`) after each body chunk.
   * @param userId - Enterprise user bound to the bridge token and tunnel.
   * @param requestId - Unique request identifier for this exchange.
   * @param request - Target URL, headers, optional body, and per-request TLS policy.
   * @param handlers - Streamed response callbacks.
   * @param signal - Optional abort signal checked before chunks and after each drain wait.
   * @returns `'sent'` when the request was written to an active tunnel, otherwise the rejection reason.
   */
  async dispatchAsync(
    userId: string,
    requestId: string,
    request: LocalLlmDispatchRequest,
    handlers: LocalLlmResponseHandlers,
    signal?: AbortSignal,
  ): Promise<LocalLlmDispatchResult> {
    const record = this.connections.get(userId)
    if (record === undefined || !record.connection.isOpen()) return 'offline'
    if (record.pending.size >= MAX_REQUEST_BODIES) return 'capacity'
    const pending = this.registerPending(record, requestId, handlers)
    const connection = record.connection
    const abortPending = (): LocalLlmDispatchResult => {
      if (record.pending.get(requestId) === pending) {
        record.pending.delete(requestId)
        clearTimeout(pending.timer)
        if (connection.isOpen()) connection.send({ type: 'req_abort', requestId })
      }
      return 'offline'
    }
    const stillActive = (): boolean => record.pending.get(requestId) === pending && connection.isOpen()
    const isAborted = (): boolean => signal?.aborted === true
    const start: LocalLlmReqStartMessage = {
      type: 'req_start',
      requestId,
      url: request.url,
      method: request.method,
      headers: request.headers,
      tlsInsecureSkipVerify: request.tlsInsecureSkipVerify,
      hasBody: request.body !== undefined && request.body.byteLength > 0,
    }
    if (!connection.send(start)) return abortPending()
    if (request.body !== undefined) {
      if (request.body.byteLength === 0) {
        if (!connection.send({ type: 'req_body', requestId, data: '' })) return abortPending()
      } else {
        for (let offset = 0; offset < request.body.byteLength; offset += MAX_REQ_BODY_CHUNK_BYTES) {
          if (isAborted()) return abortPending()
          const chunk = request.body.subarray(offset, offset + MAX_REQ_BODY_CHUNK_BYTES)
          const body: LocalLlmReqBodyMessage = {
            type: 'req_body',
            requestId,
            data: chunk.toString('base64'),
          }
          if (!connection.send(body)) return abortPending()
          const waitForDrain = connection.waitForDrain
          if (waitForDrain !== undefined) {
            const drained = await waitForDrainWithAbort(() => waitForDrain.call(connection), signal)
            if (!drained || isAborted() || !stillActive()) return abortPending()
          }
        }
      }
    }
    if (isAborted()) return abortPending()
    if (!connection.send({ type: 'req_end', requestId })) return abortPending()
    return 'sent'
  }

  /**
   * Handle one parsed protocol message received from a desktop tunnel connection.
   * @param userId - Authenticated enterprise user ID owning the connection.
   * @param connection - Connection that delivered the message.
   * @param message - Validated protocol message.
   */
  handleMessage(userId: string, connection: LocalLlmTunnelConnection, message: LocalLlmTunnelMessage): void {
    const record = this.connections.get(userId)
    if (record === undefined || record.connection !== connection) return
    const requestId = message.requestId
    const pending = record.pending.get(requestId)
    if (pending === undefined) return
    switch (message.type) {
      case 'res_head':
        try {
          pending.handlers.onHead({
            status: message.status,
            statusText: message.statusText,
            headers: message.headers,
          })
          if (record.pending.get(requestId) === pending) {
            this.refreshPendingTimeout(record, requestId, pending)
          }
        } catch (error: unknown) {
          record.pending.delete(requestId)
          clearTimeout(pending.timer)
          pending.handlers.onError(error instanceof Error ? error : new Error(String(error)))
        }
        return
      case 'res_chunk': {
        const chunk = Buffer.from(message.data, 'base64')
        if (chunk.byteLength > MAX_RES_CHUNK_BYTES) {
          record.pending.delete(requestId)
          clearTimeout(pending.timer)
          connection.send({ type: 'req_abort', requestId })
          pending.handlers.onError(new Error('Tunnel response chunk exceeded size limit'))
          return
        }
        try {
          pending.handlers.onChunk(chunk)
          if (record.pending.get(requestId) === pending) {
            this.refreshPendingTimeout(record, requestId, pending)
          }
        } catch (error: unknown) {
          record.pending.delete(requestId)
          clearTimeout(pending.timer)
          connection.send({ type: 'req_abort', requestId })
          pending.handlers.onError(error instanceof Error ? error : new Error(String(error)))
        }
        return
      }
      case 'res_end':
        record.pending.delete(requestId)
        clearTimeout(pending.timer)
        pending.handlers.onEnd()
        return
      case 'res_error':
        record.pending.delete(requestId)
        clearTimeout(pending.timer)
        pending.handlers.onError(new Error(message.message))
        return
      default:
        return
    }
  }

  /**
   * Abort one pending request by telling its desktop tunnel to stop the upstream call.
   * @param userId - Enterprise user owning the tunnel.
   * @param requestId - Request identifier to cancel.
   */
  cancelRequest(userId: string, requestId: string): void {
    const record = this.connections.get(userId)
    if (record === undefined) return
    const pending = record.pending.get(requestId)
    if (pending === undefined) return
    record.pending.delete(requestId)
    clearTimeout(pending.timer)
    record.connection.send({ type: 'req_abort', requestId })
  }

  /** Close every live tunnel and fail every pending request. */
  close(): void {
    const records = [...this.connections.entries()]
    this.connections.clear()
    for (const [, record] of records) {
      const entries = [...record.pending.entries()]
      record.pending.clear()
      for (const [requestId, pending] of entries) {
        clearTimeout(pending.timer)
        record.connection.send({ type: 'req_abort', requestId })
        pending.handlers.onError(new Error('Local LLM tunnel registry closed'))
      }
      record.connection.close(1001, 'server shutting down')
    }
  }
}
