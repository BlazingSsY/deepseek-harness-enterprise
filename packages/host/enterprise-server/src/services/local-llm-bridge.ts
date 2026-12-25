/** Loopback-only HTTP bridge translating per-user `dsh web` model requests onto the desktop tunnel. */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { HostedWebLogger } from './hosted-web-manager.ts'
import type { LocalLlmTunnelRegistry } from './local-llm-tunnel.ts'

const BRIDGE_PATH = '/local-llm-forward'
const MAX_REQUEST_BYTES = 64 * 1024 * 1024
const MAX_RESPONSE_BUFFER_BYTES = 16 * 1024 * 1024
const MAX_CONCURRENT_REQUESTS = 128
const MAX_TARGET_HEADERS = 200
const MAX_TARGET_HEADER_BYTES = 64 * 1024
const MAX_TARGET_URL_LENGTH = 8_192

/** Headers never forwarded across the local tunnel. */
const HOP_BY_HOP_HEADERS = new Set<string>([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
])

/** Configuration for the loopback model-forwarding bridge. */
export interface LocalLlmBridgeOptions {
  /** Maximum accepted JSON bridge body size in bytes. Default: 64 MiB. */
  readonly maxRequestBytes?: number
  /** Maximum buffered response bytes while the downstream socket is backpressured. Default: 16 MiB. */
  readonly maxResponseBufferBytes?: number
  /** Maximum concurrent bridge requests before returning 429. Default: 128. */
  readonly maxConcurrentRequests?: number
}

interface BridgeRequestPayload {
  readonly url: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly body: Buffer | undefined
  readonly tlsInsecureSkipVerify: boolean
}

/** Remove hop-by-hop headers and any headers named in `Connection` from a header map. */
function sanitizeHopByHopHeaders(input: Record<string, string>): Record<string, string> {
  const connectionTokens = new Set<string>()
  for (const [name, value] of Object.entries(input)) {
    if (name.toLowerCase() === 'connection') {
      for (const token of value.split(',')) {
        const normalized = token.trim().toLowerCase()
        if (normalized !== '') connectionTokens.add(normalized)
      }
    }
  }
  const output: Record<string, string> = {}
  for (const [name, value] of Object.entries(input)) {
    const lower = name.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) continue
    output[lower] = value
  }
  return output
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>, extraHeaders: Record<string, string> = {}): void {
  if (res.writableEnded || res.destroyed) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(payload)
}

function parseBridgePayload(raw: string, maxBodyBytes: number): BridgeRequestPayload | string {
  let decoded: unknown
  try {
    decoded = JSON.parse(raw)
  } catch {
    return 'invalid_json'
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return 'invalid_request'
  const record = decoded as Record<string, unknown>
  const url = record['url']
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_TARGET_URL_LENGTH) return 'invalid_url'
  const rawMethod = record['method']
  const method = typeof rawMethod === 'string' && /^[A-Za-z]+$/u.test(rawMethod) ? rawMethod.toUpperCase() : 'GET'
  const rawHeaders = record['headers']
  let headerCount = 0
  let headerBytes = 0
  const headers: Record<string, string> = {}
  if (rawHeaders !== undefined) {
    if (typeof rawHeaders !== 'object' || rawHeaders === null || Array.isArray(rawHeaders)) return 'invalid_headers'
    for (const [name, value] of Object.entries(rawHeaders as Record<string, unknown>)) {
      if (typeof value !== 'string') return 'invalid_headers'
      headerCount += 1
      headerBytes += name.length + value.length
      if (headerCount > MAX_TARGET_HEADERS || headerBytes > MAX_TARGET_HEADER_BYTES) return 'headers_too_large'
      headers[name] = value
    }
  }
  const rawBody = record['body']
  let body: Buffer | undefined
  if (rawBody !== null && rawBody !== undefined) {
    if (typeof rawBody !== 'string') return 'invalid_body'
    body = Buffer.from(rawBody, 'base64')
    /* v8 ignore next -- base64-decoded payload cannot exceed the raw JSON body cap already enforced by readBody. */
    if (body.byteLength > maxBodyBytes) return 'body_too_large'
  }
  const rawTls = record['tlsInsecureSkipVerify']
  if (rawTls !== undefined && typeof rawTls !== 'boolean') return 'invalid_request'
  return {
    url,
    method,
    headers: sanitizeHopByHopHeaders(headers),
    body,
    tlsInsecureSkipVerify: rawTls === true,
  }
}

/** Loopback bridge that maps one-time per-child tokens to per-user desktop tunnels. */
export class LocalLlmBridge {
  private readonly tokens = new Map<string, string>()
  private readonly maxRequestBytes: number
  private readonly maxResponseBufferBytes: number
  private readonly maxConcurrentRequests: number
  private server: Server | undefined
  private baseUrl: string | undefined
  private startPromise: Promise<string> | undefined
  private activeRequests = 0
  private closed = false

  constructor(
    private readonly registry: LocalLlmTunnelRegistry,
    private readonly logger?: HostedWebLogger,
    options: LocalLlmBridgeOptions = {},
  ) {
    this.maxRequestBytes = options.maxRequestBytes ?? MAX_REQUEST_BYTES
    this.maxResponseBufferBytes = options.maxResponseBufferBytes ?? MAX_RESPONSE_BUFFER_BYTES
    this.maxConcurrentRequests = options.maxConcurrentRequests ?? MAX_CONCURRENT_REQUESTS
  }

  /**
   * Start the loopback HTTP server if it is not running.
   * @returns Full bridge endpoint URL (`http://127.0.0.1:<port>/local-llm-forward`).
   */
  async ensureStarted(): Promise<string> {
    if (this.closed) throw new Error('Local LLM bridge is closed')
    if (this.baseUrl !== undefined) return this.baseUrl
    if (this.startPromise !== undefined) return this.startPromise

    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((error: unknown) => {
        this.logger?.warn('Local LLM bridge request failed', error instanceof Error ? error.message : String(error))
        if (!res.headersSent) sendJson(res, 500, { error: { code: 'internal_error', message: 'Bridge request failed' } })
        else if (!res.writableEnded) res.destroy()
      })
    })
    server.on('clientError', (_error, socket) => {
      socket.destroy()
    })

    this.startPromise = new Promise<string>((resolveStart, rejectStart) => {
      const onListenError = (error: Error): void => {
        this.startPromise = undefined
        rejectStart(error)
      }
      server.once('error', onListenError)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onListenError)
        server.on('error', (error: Error) => {
          this.logger?.warn('Local LLM bridge server error', error.message)
        })
        const address = server.address() as AddressInfo
        this.server = server
        this.baseUrl = `http://127.0.0.1:${String(address.port)}${BRIDGE_PATH}`
        resolveStart(this.baseUrl)
      })
    })
    return this.startPromise
  }

  /**
   * Create and register a one-time bridge token bound to `userId`.
   * @param userId - Enterprise user owning the child `dsh web` process.
   * @returns 64-character hexadecimal bearer token injected into the child environment.
   */
  registerToken(userId: string): string {
    const token = randomBytes(32).toString('hex')
    this.tokens.set(token, userId)
    return token
  }

  /**
   * Revoke one previously registered bridge token.
   * @param token - Token to remove.
   */
  revokeToken(token: string): void {
    this.tokens.delete(token)
  }

  /**
   * Revoke every bridge token belonging to one user.
   * @param userId - Enterprise user identifier.
   */
  revokeTokensForUser(userId: string): void {
    for (const [token, owner] of this.tokens) {
      if (owner === userId) this.tokens.delete(token)
    }
  }

  /** Stop the loopback HTTP server and revoke all outstanding tokens. */
  async close(): Promise<void> {
    this.closed = true
    this.tokens.clear()
    const server = this.server
    this.server = undefined
    this.baseUrl = undefined
    this.startPromise = undefined
    if (server === undefined) return
    await new Promise<void>((resolveClose) => {
      server.close(() => { resolveClose() })
      server.closeAllConnections()
    })
  }

  private resolveToken(headers: IncomingHttpHeaders): string | undefined {
    const raw = headers.authorization
    if (typeof raw !== 'string') return undefined
    const match = /^Bearer\s+([A-Za-z0-9_-]+)$/u.exec(raw.trim())
    if (match === null) return undefined
    const candidate = Buffer.from(match[1] as string, 'utf8')
    if (candidate.byteLength !== 64) return undefined
    let matched: string | undefined
    for (const [token, userId] of this.tokens) {
      const expected = Buffer.from(token, 'utf8')
      if (timingSafeEqual(candidate, expected)) {
        matched = userId
      }
    }
    return matched
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    /* v8 ignore next -- node:http always sets url on incoming server requests. */
    const target = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (target.pathname !== BRIDGE_PATH) {
      req.resume()
      sendJson(res, 404, { error: { code: 'not_found', message: 'Not found' } })
      return
    }
    if (req.method !== 'POST') {
      req.resume()
      sendJson(res, 405, { error: { code: 'method_not_allowed', message: 'Use POST' } }, { allow: 'POST' })
      return
    }
    const userId = this.resolveToken(req.headers)
    if (userId === undefined) {
      req.resume()
      sendJson(res, 401, { error: { code: 'unauthorized', message: 'Invalid bridge token' } })
      return
    }
    if (!this.registry.hasTunnel(userId)) {
      req.resume()
      sendJson(res, 503, {
        error: {
          code: 'local_llm_tunnel_offline',
          message: '桌面端本地模型隧道未连接，无法访问您配置在本机或内网的自定义模型，请确认桌面客户端已在线登录',
        },
      })
      return
    }
    if (this.activeRequests >= this.maxConcurrentRequests) {
      req.resume()
      sendJson(res, 429, { error: { code: 'too_many_requests', message: 'Too many concurrent bridge requests' } })
      return
    }

    this.activeRequests += 1
    let activeSlotReleased = false
    const releaseActiveSlot = (): void => {
      if (activeSlotReleased) return
      activeSlotReleased = true
      this.activeRequests = Math.max(0, this.activeRequests - 1)
    }

    const bodyText = await this.readBody(req)
    if (bodyText === undefined) {
      releaseActiveSlot()
      sendJson(res, 413, { error: { code: 'body_too_large', message: 'Bridge request body too large' } })
      return
    }
    const payload = parseBridgePayload(bodyText, this.maxRequestBytes)
    if (typeof payload === 'string') {
      releaseActiveSlot()
      sendJson(res, payload === 'body_too_large' || payload === 'headers_too_large' ? 413 : 400, {
        error: { code: payload, message: payload },
      })
      return
    }

    const requestId = randomBytes(16).toString('hex')
    let done = false
    const isDone = (): boolean => done
    let headersSent = false
    let blocked = false
    let ended = false
    const queue: Buffer[] = []
    let queuedBytes = 0
    const dispatchAbort = new AbortController()

    const cleanup = (): void => {
      req.off('aborted', onClientAbort)
      res.off('close', onResponseClose)
      res.off('drain', onDrain)
    }
    const finish = (): void => {
      done = true
      cleanup()
      releaseActiveSlot()
    }
    const onClientAbort = (): void => {
      finish()
      dispatchAbort.abort()
      this.registry.cancelRequest(userId, requestId)
      res.destroy()
    }
    const onResponseClose = (): void => {
      onClientAbort()
    }
    const finishSuccess = (): void => {
      finish()
      res.end()
    }
    const failOverflow = (): void => {
      finish()
      this.registry.cancelRequest(userId, requestId)
      res.destroy()
    }
    const flushQueue = (): void => {
      blocked = false
      while (!done && queue.length > 0) {
        const next = queue.shift() as Buffer
        queuedBytes -= next.byteLength
        if (!res.write(next)) {
          blocked = true
          res.once('drain', onDrain)
          return
        }
      }
      if (!done && ended && queue.length === 0) finishSuccess()
    }
    const onDrain = (): void => { flushQueue() }

    req.on('aborted', onClientAbort)
    res.on('close', onResponseClose)

    let result: 'sent' | 'offline' | 'capacity'
    try {
      result = await this.registry.dispatchAsync(userId, requestId, {
        url: payload.url,
        method: payload.method,
        headers: payload.headers,
        body: payload.body,
        tlsInsecureSkipVerify: payload.tlsInsecureSkipVerify,
      }, {
        onHead: (head) => {
          if (done) return
          headersSent = true
          const headers = sanitizeHopByHopHeaders(head.headers)
          if (head.statusText.length > 0) res.writeHead(head.status, head.statusText, headers)
          else res.writeHead(head.status, headers)
          res.flushHeaders()
        },
        onChunk: (chunk) => {
          if (done) return
          if (blocked) {
            queue.push(chunk)
            queuedBytes += chunk.byteLength
            if (queuedBytes > this.maxResponseBufferBytes) failOverflow()
            return
          }
          if (!res.write(chunk)) {
            blocked = true
            res.once('drain', onDrain)
          }
        },
        onEnd: () => {
          if (done) return
          ended = true
          if (!blocked && queue.length === 0) finishSuccess()
        },
        onError: (error) => {
          if (done) return
          finish()
          if (!headersSent) {
            sendJson(res, 502, {
              error: { code: 'local_llm_upstream_error', message: error.message },
            })
          } else {
            res.destroy()
          }
        },
      }, dispatchAbort.signal)
    } catch (error) {
      finish()
      throw error
    }

    if (isDone()) return
    if (result !== 'sent') {
      finish()
      if (result === 'offline') {
        sendJson(res, 503, {
          error: {
            code: 'local_llm_tunnel_offline',
            message: '桌面端本地模型隧道未连接，无法访问您配置在本机或内网的自定义模型，请确认桌面客户端已在线登录',
          },
        })
      } else {
        sendJson(res, 429, { error: { code: 'too_many_requests', message: 'Too many pending tunnel requests' } })
      }
    }
  }

  private async readBody(req: IncomingMessage): Promise<string | undefined> {
    const chunks: Buffer[] = []
    let total = 0
    try {
      for await (const chunk of req) {
        const data = chunk as Buffer
        total += data.byteLength
        if (total > this.maxRequestBytes) return undefined
        chunks.push(data)
      }
    } catch {
      return ''
    }
    return Buffer.concat(chunks).toString('utf8')
  }
}
