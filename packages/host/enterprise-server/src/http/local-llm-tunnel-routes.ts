/** WebSocket Upgrade route authenticating desktop-win7 local model tunnels per enterprise user. */
import type { Socket } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import type { WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import { isAllowedUpgradeOrigin } from './origin-guard.ts'
import type { TrustedProxyMatcher } from './auth-routes.ts'
import {
  authenticateHostedCookie,
  readCookieValue,
  writeRawSocketHttpError,
} from './hosted-web-routes.ts'
import type { HostedWebManager, HostedWebLogger } from '../services/hosted-web-manager.ts'
import {
  parseLocalLlmTunnelMessage,
  type LocalLlmTunnelConnection,
  type LocalLlmTunnelRegistry,
} from '../services/local-llm-tunnel.ts'
import { WebSocketPeer, computeWebSocketAccept } from '../services/local-llm-ws.ts'

const HOSTED_SESSION_COOKIE = 'dsh_hosted_session'
const HOSTED_AUTH_HEADER = 'x-dsh-hosted-auth'
const HOSTED_AUTH_REQUIRED = 'required'
const DEFAULT_PING_INTERVAL_MS = 25_000
const DEFAULT_MAX_SILENCE_MS = 75_000

/** Timing options for server-side WebSocket keepalive heartbeats. */
export interface LocalLlmTunnelRouteOptions {
  /** Interval between server ping frames in milliseconds. Default: 25,000. */
  readonly pingIntervalMs?: number
  /** Maximum silence before the connection is terminated in milliseconds. Default: 75,000. */
  readonly maxSilenceMs?: number
  /** Clock returning Unix milliseconds for cookie age policy checks. Defaults to the system clock. */
  readonly clock?: () => number
  /** Optional override for the configured public origin used during WebSocket Origin validation. */
  readonly configuredPublicOrigin?: string
  /** Optional trusted-proxy matcher overriding `DSH_TRUSTED_PROXY_IPS`. */
  readonly trustedProxies?: TrustedProxyMatcher
}

/**
 * Create the exact-path `/app/__local-llm-tunnel` WebSocket Upgrade handler.
 * Authentication reuses the signed `dsh_hosted_session` cookie and authoritative
 * session user ID, rejecting anonymous, tampered, expired, or disabled accounts.
 *
 * @param db - Enterprise SQLite database for account status checks.
 * @param manager - Hosted web manager providing cookie signature verification.
 * @param registry - Per-user tunnel registry receiving accepted connections.
 * @param logger - Optional logger for connection diagnostics without secret values.
 * @param options - Optional heartbeat timing overrides used by tests.
 * @returns WebSocket upgrade route registered on the enterprise web server.
 */
export function localLlmTunnelUpgradeRoute(
  db: DatabaseSync,
  manager: HostedWebManager,
  registry: LocalLlmTunnelRegistry,
  logger?: HostedWebLogger,
  options: LocalLlmTunnelRouteOptions = {},
): WebUpgradeRoute {
  const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS
  const maxSilenceMs = options.maxSilenceMs ?? DEFAULT_MAX_SILENCE_MS
  const clock = options.clock ?? Date.now

  return {
    path: '/app/__local-llm-tunnel',
    handler: (req, socket, head) => {
      const rawCookie = typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined
      const claims = authenticateHostedCookie(db, manager, req.headers, clock())
      if (claims === undefined) {
        const token = readCookieValue(rawCookie, HOSTED_SESSION_COOKIE)
        const verified = manager.verifySessionToken(token)
        if (verified !== undefined) {
          // Valid signature but disabled account or stale token version.
          writeRawSocketHttpError(socket, 403, 'Forbidden')
          logger?.warn('Rejected local LLM tunnel for inactive or stale account', verified.userId)
        } else {
          writeRawSocketHttpError(socket, 401, 'Unauthorized', {
            [HOSTED_AUTH_HEADER]: HOSTED_AUTH_REQUIRED,
          })
        }
        return
      }
      const encryptedSocket = Reflect.get(req.socket, 'encrypted') === true
      if (!isAllowedUpgradeOrigin(
        req.headers,
        encryptedSocket,
        'same-origin-or-absent',
        options.configuredPublicOrigin ?? manager.gatewayBaseUrl,
        { remoteAddress: req.socket.remoteAddress, trustedProxies: options.trustedProxies },
      )) {
        writeRawSocketHttpError(socket, 403, 'Forbidden')
        return
      }
      const key = req.headers['sec-websocket-key']
      if (req.method !== 'GET' || typeof key !== 'string' || key.length === 0) {
        writeRawSocketHttpError(socket, 400, 'Bad Request')
        return
      }

      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${computeWebSocketAccept(key)}`,
        '',
        '',
      ].join('\r\n'))
      ;(socket as Socket).setNoDelay(true)

      const peerRef: { current?: WebSocketPeer } = {}
      const getPeer = (): WebSocketPeer => peerRef.current as WebSocketPeer
      let heartbeat: NodeJS.Timeout | undefined
      let lastActivity = Date.now()
      const connection: LocalLlmTunnelConnection = {
        transport: 'websocket',
        send: message => getPeer().sendText(JSON.stringify(message)),
        waitForDrain: () => getPeer().waitForDrain(),
        close: (code, reason) => { getPeer().close(code, reason) },
        isOpen: () => getPeer().isOpen,
      }
      const peer = new WebSocketPeer(socket, head, {
        onActivity: () => { lastActivity = Date.now() },
        onMessage: (message) => {
          if (message.type !== 'text') return
          const parsed = parseLocalLlmTunnelMessage(message.data)
          if (parsed === undefined) return
          registry.handleMessage(claims.userId, connection, parsed)
        },
        onClose: () => {
          clearInterval(heartbeat)
          heartbeat = undefined
          registry.detach(claims.userId, connection)
        },
        onError: (error) => {
          logger?.warn('Local LLM tunnel protocol error', claims.userId, error.message)
        },
      })
      peerRef.current = peer

      registry.attach(claims.userId, connection)
      logger?.info?.('Local LLM tunnel connected', claims.userId)

      lastActivity = Date.now()
      heartbeat = setInterval(() => {
        if (Date.now() - lastActivity > maxSilenceMs) {
          peer.terminate()
          return
        }
        peer.ping()
      }, pingIntervalMs)
      heartbeat.unref()
    },
  }
}
