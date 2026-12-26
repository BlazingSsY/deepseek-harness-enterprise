/** HTTP session endpoints, reverse proxy routes, and WebSocket upgrade proxy for per-user hosted `dsh web`. */
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import { connect as netConnect } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import type { Duplex } from 'node:stream'
import type { WebRoute, WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import { findGatewayAccount, readAuthSetting, readPasswordMaxAgeDays, resolvePasswordChangeRequirement } from '../db/repository.ts'
import {
  type HostedInstanceHandle,
  type HostedSessionClaims,
  type HostedUserProfile,
  type HostedUserSeed,
  type HostedWebLogger,
  type HostedWebManager,
  WorkspaceCapacityError,
} from '../services/hosted-web-manager.ts'
import type { EnterpriseUserId } from '../types.ts'
import { readJsonObject, writeAuthResponse, type TrustedProxyMatcher } from './auth-routes.ts'
import { serializeEnterpriseError } from './errors.ts'
import { authenticateGatewayRequest } from './gateway-guard.ts'
import { isAllowedSameOriginMutation, isAllowedUpgradeOrigin } from './origin-guard.ts'

const HOSTED_SESSION_COOKIE = 'dsh_hosted_session'
const HOSTED_AUTH_HEADER = 'x-dsh-hosted-auth'
const HOSTED_AUTH_REQUIRED = 'required'

/** Headers that must not be blindly forwarded across HTTP reverse-proxy hops. */
const HOP_BY_HOP_HEADERS = new Set<string>([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/**
 * Parse a single named cookie from an incoming `Cookie` header.
 *
 * @param cookieHeader Raw `Cookie` request header value.
 * @param name Cookie name to look up.
 * @returns Trimmed cookie value if present, otherwise `undefined`.
 */
export function readCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (cookieHeader === undefined || cookieHeader === '') return undefined
  for (const segment of cookieHeader.split(';')) {
    const eq = segment.indexOf('=')
    if (eq === -1) continue
    if (segment.slice(0, eq).trim() === name) {
      return segment.slice(eq + 1).trim()
    }
  }
  return undefined
}

/**
 * Strip the `/app` mount prefix while preserving the trailing path and query string.
 *
 * @param rawUrl Incoming request URL path and optional query string.
 * @returns Normalized upstream path and query string starting with `/`.
 */
export function stripAppMountPrefix(rawUrl: string | undefined): string {
  const url = rawUrl ?? '/app/'
  const queryIdx = url.indexOf('?')
  const pathname = queryIdx === -1 ? url : url.slice(0, queryIdx)
  const search = queryIdx === -1 ? '' : url.slice(queryIdx)
  let stripped = pathname
  if (pathname === '/app') stripped = '/'
  else if (pathname.startsWith('/app/')) stripped = pathname.slice('/app'.length)
  if (!stripped.startsWith('/')) stripped = '/' + stripped
  return stripped + search
}

function readHostedUserProfile(db: DatabaseSync, userId: EnterpriseUserId): HostedUserProfile | undefined {
  const row = db.prepare(`
    SELECT id AS userId, username, display_name AS displayName, employee_no AS employeeNo, company, department
    FROM users WHERE id = ?
  `).get(userId) as HostedUserProfile | undefined
  return row
}

/**
 * Build the cold-start credential seed for one hosted user from the database.
 * @param db - Enterprise SQLite database used to read the profile and refresh TTL.
 * @param userId - Enterprise user identifier to seed.
 * @param clock - Timestamp provider in milliseconds.
 * @returns Fresh seed input, or undefined when the user profile no longer exists.
 */
export function buildHostedUserSeed(
  db: DatabaseSync,
  userId: EnterpriseUserId,
  clock: () => number,
): HostedUserSeed | undefined {
  const profile = readHostedUserProfile(db, userId)
  if (profile === undefined) return undefined
  const refreshTtlSeconds = Number(readAuthSetting(db, 'refresh_ttl_seconds'))
  const refreshExpiresAt = clock() + (Number.isFinite(refreshTtlSeconds) && refreshTtlSeconds > 0 ? refreshTtlSeconds : 2_592_000) * 1000
  return { profile, refreshExpiresAt }
}

/**
 * Verify the `dsh_hosted_session` cookie and its backing active gateway account.
 * @param db - Enterprise SQLite database used to check account status and token version.
 * @param manager - Hosted web manager owning signed session cookie verification.
 * @param headers - Incoming request headers carrying the cookie.
 * @param now - Current time in Unix milliseconds. Defaults to the system clock.
 * @returns Verified session claims when valid, otherwise `undefined`.
 */
export function authenticateHostedCookie(
  db: DatabaseSync,
  manager: HostedWebManager,
  headers: IncomingHttpHeaders,
  now: number = Date.now(),
): HostedSessionClaims | undefined {
  const rawCookie = typeof headers.cookie === 'string' ? headers.cookie : undefined
  const token = readCookieValue(rawCookie, HOSTED_SESSION_COOKIE)
  const claims = manager.verifySessionToken(token)
  if (claims === undefined) return undefined
  const account = findGatewayAccount(db, claims.userId)
  if (account === undefined || account.status !== 'active') return undefined
  if (account.tokenVersion !== claims.tokenVersion) return undefined
  if (resolvePasswordChangeRequirement(account, readPasswordMaxAgeDays(db), now) !== undefined) return undefined
  return claims
}

function unauthorizedHostedResponse(): Response {
  const response = serializeEnterpriseError('unauthorized')
  response.headers.set(HOSTED_AUTH_HEADER, HOSTED_AUTH_REQUIRED)
  return response
}

function forbiddenOriginResponse(): Response {
  return Response.json(
    {
      error: {
        code: 'forbidden',
        message: '跨站请求被拒绝',
      },
    },
    { status: 403, headers: { 'cache-control': 'no-store' } },
  )
}

function isSafeHttpMethod(method: string | undefined): boolean {
  const upper = (method ?? 'GET').toUpperCase()
  return upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS'
}

function capacityReachedResponse(): Response {
  return Response.json(
    {
      error: {
        code: 'workspace_capacity_reached',
        message: '工作区实例数已达上限，请稍后重试',
      },
    },
    { status: 503 },
  )
}

/**
 * Write a minimal HTTP error response on a socket before closing it.
 * @param socket - Upgraded or upgrade-pending client socket.
 * @param statusCode - HTTP status code to return.
 * @param statusText - HTTP status reason phrase.
 * @param extraHeaders - Additional response headers.
 */
export function writeRawSocketHttpError(
  socket: Duplex,
  statusCode: number,
  statusText: string,
  extraHeaders: Record<string, string> = {},
): void {
  if (socket.destroyed || !socket.writable) return
  const lines = [
    `HTTP/1.1 ${String(statusCode)} ${statusText}`,
    'Connection: close',
    'Cache-Control: no-store',
    'Content-Length: 0',
    ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
    '',
    '',
  ]
  socket.end(lines.join('\r\n'))
}

function buildProxiedHttpHeaders(
  incoming: IncomingHttpHeaders,
  port: number,
  internalCookie: string,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  const connectionTokens = new Set<string>()
  const connHeader = incoming.connection
  if (typeof connHeader === 'string') {
    for (const token of connHeader.split(',')) {
      const normalized = token.trim().toLowerCase()
      if (normalized !== '') connectionTokens.add(normalized)
    }
  }

  for (const [name, value] of Object.entries(incoming)) {
    /* v8 ignore next -- node:http only enumerates defined request header values. */
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) continue
    if (lower === 'host' || lower === 'origin' || lower === 'cookie' || lower === 'referer') continue
    out[lower] = value
  }

  out['host'] = `127.0.0.1:${String(port)}`
  out['origin'] = `http://127.0.0.1:${String(port)}`
  out['cookie'] = internalCookie
  return out
}

async function proxyHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  handle: HostedInstanceHandle,
  logger?: HostedWebLogger,
): Promise<void> {
  const releaseStream = handle.acquireStream()
  const targetPath = stripAppMountPrefix(req.url)
  const headers = buildProxiedHttpHeaders(req.headers, handle.port, handle.internalCookie)

  await new Promise<void>((resolveProxy) => {
    let finished = false
    const done = (): void => {
      if (finished) return
      finished = true
      releaseStream()
      resolveProxy()
    }

    const upstreamReq = httpRequest(
      {
        hostname: '127.0.0.1',
        port: handle.port,
        method: req.method as string,
        path: targetPath,
        headers,
      },
      (upstreamRes) => {
        handle.touch()
        const responseHeaders: Record<string, string | string[]> = {}
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
          /* v8 ignore next -- node:http only enumerates defined response header values. */
          if (value === undefined) continue
          const lower = name.toLowerCase()
          // External browsers must never receive the internal `dsh-auth-*` cookie.
          if (lower === 'set-cookie') continue
          if (HOP_BY_HOP_HEADERS.has(lower)) continue
          responseHeaders[lower] = value
        }
        res.writeHead(upstreamRes.statusCode as number, responseHeaders)

        upstreamRes.on('data', () => { handle.touch() })
        upstreamRes.on('error', (error) => {
          logger?.warn('Hosted web upstream response stream error', handle.userId, error)
          res.destroy()
          done()
        })
        upstreamRes.pipe(res)
      },
    )

    // Register immediately so a client disconnect before the first upstream header byte
    // still tears down `upstreamReq` and releases `activeStreams`.
    res.once('close', () => {
      if (!res.writableEnded) upstreamReq.destroy()
      done()
    })

    upstreamReq.on('error', (error) => {
      logger?.warn('Hosted web upstream request error', handle.userId, error)
      /* v8 ignore next 6 -- once response headers were flushed, upstream socket teardown is observed by the upstreamRes error handler. */
      if (!res.headersSent) {
        void writeAuthResponse(res, serializeEnterpriseError('upstream_error')).finally(done)
      } else {
        if (!res.writableEnded) res.destroy()
        done()
      }
    })

    req.on('aborted', () => {
      upstreamReq.destroy()
      done()
    })

    req.pipe(upstreamReq)
  })
}

function buildUpgradeRequestBlock(
  req: IncomingMessage,
  targetPath: string,
  port: number,
  internalCookie: string,
): string {
  const lines: string[] = [`${req.method as string} ${targetPath} HTTP/1.1`]
  const raw = req.rawHeaders
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i] as string
    const value = raw[i + 1] as string
    const lower = name.toLowerCase()
    if (lower === 'host' || lower === 'origin' || lower === 'cookie' || lower === 'referer') continue
    lines.push(`${name}: ${value}`)
  }
  lines.push(`Host: 127.0.0.1:${String(port)}`)
  lines.push(`Origin: http://127.0.0.1:${String(port)}`)
  lines.push(`Cookie: ${internalCookie}`)
  lines.push('', '')
  return lines.join('\r\n')
}

function proxyWebSocketUpgrade(
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  handle: HostedInstanceHandle,
  logger?: HostedWebLogger,
): void {
  const releaseStream = handle.acquireStream()
  const targetPath = stripAppMountPrefix(req.url)
  const upstreamSocket = netConnect({ host: '127.0.0.1', port: handle.port })

  let closed = false
  const cleanup = (): void => {
    if (closed) return
    closed = true
    releaseStream()
    upstreamSocket.destroy()
    clientSocket.destroy()
  }

  upstreamSocket.once('connect', () => {
    handle.touch()
    const requestHead = buildUpgradeRequestBlock(req, targetPath, handle.port, handle.internalCookie)
    upstreamSocket.write(requestHead)
    if (head.byteLength > 0) upstreamSocket.write(head)
    upstreamSocket.pipe(clientSocket)
    clientSocket.pipe(upstreamSocket)
  })

  upstreamSocket.on('data', () => { handle.touch() })
  clientSocket.on('data', () => { handle.touch() })

  upstreamSocket.on('error', (error) => {
    logger?.warn('Hosted web WS upstream socket error', handle.userId, error)
    writeRawSocketHttpError(clientSocket, 502, 'Bad Gateway')
    cleanup()
  })
  clientSocket.on('error', () => { cleanup() })
  upstreamSocket.once('end', cleanup)
  clientSocket.once('end', cleanup)
  upstreamSocket.once('close', cleanup)
  clientSocket.once('close', cleanup)
}

/** Bundle of HTTP and WebSocket Upgrade routes for `/app` hosted workspaces. */
export interface HostedWebRouteBundle {
  readonly httpRoutes: WebRoute[]
  readonly upgradeRoute: WebUpgradeRoute
}

/**
 * Create the `/app` redirect, `/app/session*` auth endpoints, `/app/*` HTTP reverse proxy,
 * and `/app/api/remote.mux` WebSocket Upgrade proxy routes.
 *
 * @param db Enterprise SQLite database handle for account and token lookups.
 * @param manager Per-user hosted web instance and session cookie manager.
 * @param maxJsonBodyBytes Maximum allowed JSON request body size in bytes.
 * @param clock Monotonic or wall-clock timestamp provider in milliseconds.
 * @param logger Optional structured logger for hosted web routing diagnostics.
 * @param trustedProxies Optional matcher identifying trusted reverse proxy addresses for origin checks.
 * @returns HTTP routes and WebSocket upgrade handler bundle for `/app`.
 */
export function hostedWebRoutes(
  db: DatabaseSync,
  manager: HostedWebManager,
  maxJsonBodyBytes: number,
  clock: () => number,
  logger?: HostedWebLogger,
  trustedProxies?: TrustedProxyMatcher,
): HostedWebRouteBundle {
  const checkSameOriginMutation = (req: IncomingMessage): boolean => {
    const encryptedSocket = Reflect.get(req.socket, 'encrypted') === true
    return isAllowedSameOriginMutation(req.headers, encryptedSocket, manager.gatewayBaseUrl, {
      remoteAddress: req.socket.remoteAddress,
      trustedProxies,
    })
  }
  const handleSessionCreate = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const access = authenticateGatewayRequest(db, req.headers, clock())
    if (access.kind !== 'authorized') {
      req.resume()
      await writeAuthResponse(res, serializeEnterpriseError(access.kind))
      return
    }

    const body = await readJsonObject(req, maxJsonBodyBytes)
    if (body === undefined) {
      await writeAuthResponse(res, serializeEnterpriseError('invalid_request'))
      return
    }
    // Optional backward-compatible `refreshToken` field: validate type if provided,
    // but never consume or persist the client's own single-use refresh token.
    const rawRefreshToken = (body as Record<string, unknown>)['refreshToken']
    if (rawRefreshToken !== undefined && (typeof rawRefreshToken !== 'string' || rawRefreshToken.trim() === '')) {
      await writeAuthResponse(res, serializeEnterpriseError('invalid_request', { field: 'refreshToken' }))
      return
    }

    const account = findGatewayAccount(db, access.userId)
    const seed = buildHostedUserSeed(db, access.userId, clock)
    if (account === undefined || account.status !== 'active' || seed === undefined) {
      await writeAuthResponse(res, serializeEnterpriseError('unauthorized'))
      return
    }

    try {
      await manager.ensureInstance(access.userId, seed)
    } catch (error) {
      if (error instanceof WorkspaceCapacityError) {
        await writeAuthResponse(res, capacityReachedResponse())
        return
      }
      logger?.warn('Failed to start hosted web workspace', access.userId, error)
      await writeAuthResponse(res, serializeEnterpriseError('service_unavailable'))
      return
    }

    const issued = manager.issueSessionToken(access.userId, account.tokenVersion)
    const response = Response.json({
      ok: true,
      appUrl: '/app/',
      userId: access.userId,
      expiresAt: issued.expiresAt,
    })
    response.headers.set('set-cookie', manager.formatSessionCookie(issued.token, issued.maxAgeSeconds))
    await writeAuthResponse(res, response)
  }

  const handleSessionDelete = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    req.resume()
    const rawCookie = typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined
    const token = readCookieValue(rawCookie, HOSTED_SESSION_COOKIE)
    const claims = manager.verifySessionToken(token)
    if (claims !== undefined) {
      manager.revokeSession(claims.sessionId, claims.expiresAt)
      await manager.terminateUser(claims.userId)
    }
    const response = Response.json({ ok: true })
    response.headers.set('set-cookie', manager.formatClearSessionCookie())
    await writeAuthResponse(res, response)
  }

  const handleSessionStatus = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    req.resume()
    if (req.method !== 'GET') {
      const response = serializeEnterpriseError('method_not_allowed')
      response.headers.set('allow', 'GET')
      await writeAuthResponse(res, response)
      return
    }
    const claims = authenticateHostedCookie(db, manager, req.headers, clock())
    if (claims === undefined) {
      await writeAuthResponse(res, unauthorizedHostedResponse())
      return
    }
    const state = manager.getInstanceState(claims.userId) ?? 'starting'
    await writeAuthResponse(res, Response.json({
      authenticated: true,
      userId: claims.userId,
      instanceState: state,
    }))
  }

  const exactAppRedirect: WebRoute = {
    kind: 'exact',
    path: '/app',
    handler: (req, res) => {
      req.resume()
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const response = serializeEnterpriseError('method_not_allowed')
        response.headers.set('allow', 'GET, HEAD')
        return writeAuthResponse(res, response)
      }
      res.writeHead(302, {
        location: '/app/',
        'cache-control': 'no-store',
      })
      res.end()
    },
  }

  const prefixAppHandler: WebRoute = {
    kind: 'prefix',
    path: '/app',
    handler: async (req, res) => {
      const target = new URL(req.url as string, 'http://x')
      const pathname = target.pathname

      if (pathname === '/app/session') {
        if (req.method === 'POST') {
          await handleSessionCreate(req, res)
          return
        }
        if (req.method === 'DELETE') {
          if (!checkSameOriginMutation(req)) {
            req.resume()
            await writeAuthResponse(res, forbiddenOriginResponse())
            return
          }
          await handleSessionDelete(req, res)
          return
        }
        req.resume()
        const response = serializeEnterpriseError('method_not_allowed')
        response.headers.set('allow', 'POST, DELETE')
        await writeAuthResponse(res, response)
        return
      }

      if (pathname === '/app/session/logout') {
        if (req.method !== 'POST') {
          req.resume()
          const response = serializeEnterpriseError('method_not_allowed')
          response.headers.set('allow', 'POST')
          await writeAuthResponse(res, response)
          return
        }
        if (!checkSameOriginMutation(req)) {
          req.resume()
          await writeAuthResponse(res, forbiddenOriginResponse())
          return
        }
        await handleSessionDelete(req, res)
        return
      }

      if (pathname === '/app/session/status') {
        await handleSessionStatus(req, res)
        return
      }

      if (!isSafeHttpMethod(req.method) && !checkSameOriginMutation(req)) {
        req.resume()
        await writeAuthResponse(res, forbiddenOriginResponse())
        return
      }

      const claims = authenticateHostedCookie(db, manager, req.headers, clock())
      if (claims === undefined) {
        req.resume()
        await writeAuthResponse(res, unauthorizedHostedResponse())
        return
      }

      let handle: HostedInstanceHandle
      try {
        handle = await manager.ensureInstance(claims.userId, () => buildHostedUserSeed(db, claims.userId, clock))
      } catch (error) {
        req.resume()
        if (error instanceof WorkspaceCapacityError) {
          await writeAuthResponse(res, capacityReachedResponse())
          return
        }
        logger?.warn('Failed to ensure hosted web workspace for HTTP proxy', claims.userId, error)
        await writeAuthResponse(res, serializeEnterpriseError('service_unavailable'))
        return
      }

      await proxyHttpRequest(req, res, handle, logger)
    },
  }

  const upgradeRoute: WebUpgradeRoute = {
    path: '/app/api/remote.mux',
    handler: async (req, socket, head) => {
      const claims = authenticateHostedCookie(db, manager, req.headers, clock())
      if (claims === undefined) {
        writeRawSocketHttpError(socket, 401, 'Unauthorized', {
          'X-Dsh-Hosted-Auth': HOSTED_AUTH_REQUIRED,
        })
        return
      }

      const encryptedSocket = Reflect.get(req.socket, 'encrypted') === true
      const originOptions = { remoteAddress: req.socket.remoteAddress, trustedProxies }
      if (!isAllowedUpgradeOrigin(req.headers, encryptedSocket, 'require-same-origin', manager.gatewayBaseUrl, originOptions)) {
        writeRawSocketHttpError(socket, 403, 'Forbidden')
        return
      }

      let handle: HostedInstanceHandle
      try {
        handle = await manager.ensureInstance(claims.userId, () => buildHostedUserSeed(db, claims.userId, clock))
      } catch (error) {
        if (error instanceof WorkspaceCapacityError) {
          writeRawSocketHttpError(socket, 503, 'Service Unavailable')
          return
        }
        logger?.warn('Failed to ensure hosted web workspace for WS upgrade', claims.userId, error)
        writeRawSocketHttpError(socket, 503, 'Service Unavailable')
        return
      }

      proxyWebSocketUpgrade(req, socket, head, handle, logger)
    },
  }

  return {
    httpRoutes: [exactAppRedirect, prefixAppHandler],
    upgradeRoute,
  }
}
