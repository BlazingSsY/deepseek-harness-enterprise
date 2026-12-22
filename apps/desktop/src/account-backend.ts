/** Native account commands and Gateway state stream; no renderer receives credentials. */
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { parseRemoteStreamServerMessage, REMOTE_STREAM_MUX_PATH } from '@deepseek-ai/dsh-api-gateway/stream-protocol'
import type { AccountClientMetadata, SignInAttemptId } from '@deepseek-ai/dsh-deepseek-account/types'

/** UI-safe login attempt projection without credentials. */
export interface DesktopAccountAttempt {
  readonly id: SignInAttemptId
  readonly phase:
    | 'initializing'
    | 'waiting-browser'
    | 'exchanging'
    | 'committing'
    | 'succeeded'
    | 'cancelled'
    | 'expired'
    | 'failed'
  readonly authorizeUrl?: string
  readonly expiresAt?: number
  readonly errorCode?:
    | 'no-response'
    | 'network'
    | 'protocol'
    | 'expired'
    | 'storage'
    | 'invalid-credentials'
    | 'account-locked'
    | 'account-disabled'
    | 'password-unchanged'
    | 'session-revoked'
    | 'session-expired'
    | 'insecure-auth-url'
    | 'tls-cert-error'
    | 'auth-unreachable'
}

/** UI-safe account projection without DeepSeek platform links or credentials. */
export interface DesktopAccountView {
  readonly status: 'signed-out' | 'credential-stored' | 'password-change-required' | 'signed-in'
  readonly attempt: DesktopAccountAttempt | null
  /** Why the account must change its password, present only when the server supplied a reason. */
  readonly passwordChangeReason?: 'initial' | 'expired'
}

const ACCOUNT_STATUSES: readonly DesktopAccountView['status'][] = [
  'signed-out', 'credential-stored', 'password-change-required', 'signed-in',
]
const ATTEMPT_PHASES: readonly DesktopAccountAttempt['phase'][] = [
  'initializing', 'waiting-browser', 'exchanging', 'committing',
  'succeeded', 'cancelled', 'expired', 'failed',
]
const ATTEMPT_ERROR_CODES: readonly NonNullable<DesktopAccountAttempt['errorCode']>[] = [
  'no-response', 'network', 'protocol', 'expired', 'storage',
  'invalid-credentials', 'account-locked', 'account-disabled', 'password-unchanged',
  'session-revoked', 'session-expired', 'insecure-auth-url', 'tls-cert-error', 'auth-unreachable',
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Authenticated unary caller shared with native onboarding. */
export type AccountInvoke = (request: { namespace: string; method: string; args: Record<string, unknown> }) => Promise<unknown>

/**
 * Decode the UI-safe state received across HTTP or WebSocket without DeepSeek platform links.
 * @param value - wire value.
 * @returns account projection.
 */
export function accountView(value: unknown): DesktopAccountView {
  if (!isRecord(value) || !('status' in value) || !('attempt' in value)) {
    throw new Error('desktop account: invalid state')
  }
  const status = ACCOUNT_STATUSES.find(candidate => candidate === value.status)
  if (status === undefined) throw new Error('desktop account: invalid state')
  let passwordChangeReason: DesktopAccountView['passwordChangeReason']
  if ('passwordChangeReason' in value && value.passwordChangeReason !== undefined) {
    if (value.passwordChangeReason !== 'initial' && value.passwordChangeReason !== 'expired') {
      throw new Error('desktop account: invalid state')
    }
    passwordChangeReason = value.passwordChangeReason
  }
  const changeReason = passwordChangeReason === undefined ? {} : { passwordChangeReason }
  const rawAttempt = value.attempt
  if (rawAttempt === null) return { status, attempt: null, ...changeReason }
  if (!isRecord(rawAttempt) || typeof rawAttempt.id !== 'string') {
    throw new Error('desktop account: invalid attempt')
  }
  const phase = ATTEMPT_PHASES.find(candidate => candidate === rawAttempt.phase)
  if (phase === undefined) throw new Error('desktop account: invalid attempt')
  let authorizeUrl: string | undefined
  if ('authorizeUrl' in rawAttempt && rawAttempt.authorizeUrl !== undefined) {
    if (typeof rawAttempt.authorizeUrl !== 'string') throw new Error('desktop account: invalid attempt')
    validateBrowserDestination(rawAttempt.authorizeUrl)
    authorizeUrl = rawAttempt.authorizeUrl
  }
  let expiresAt: number | undefined
  if ('expiresAt' in rawAttempt && rawAttempt.expiresAt !== undefined) {
    if (typeof rawAttempt.expiresAt !== 'number' || !Number.isFinite(rawAttempt.expiresAt)) {
      throw new Error('desktop account: invalid attempt')
    }
    expiresAt = rawAttempt.expiresAt
  }
  let errorCode: DesktopAccountAttempt['errorCode']
  if ('errorCode' in rawAttempt && rawAttempt.errorCode !== undefined) {
    errorCode = ATTEMPT_ERROR_CODES.find(candidate => candidate === rawAttempt.errorCode)
    if (errorCode === undefined) throw new Error('desktop account: invalid attempt')
  }
  return {
    status,
    attempt: {
      id: rawAttempt.id as SignInAttemptId,
      phase,
      ...authorizeUrl === undefined ? {} : { authorizeUrl },
      ...expiresAt === undefined ? {} : { expiresAt },
      ...errorCode === undefined ? {} : { errorCode },
    },
    ...changeReason,
  }
}

/** Only HTTP loopback or HTTPS destinations can leave the native app. */
function validateBrowserDestination(value: string): void {
  const url = new URL(value)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || !(url.protocol === 'https:' || (loopback && url.protocol === 'http:'))) {
    throw new Error('desktop account: invalid browser destination')
  }
}

/** Native account operations and explicitly owned stream lifetime. */
export interface DesktopAccountBackend {
  /** @returns current account snapshot. */
  state(): Promise<DesktopAccountView>
  /** @param client - this window's identity and current language. @returns new or already-running login attempt. */
  start(client: AccountClientMetadata): Promise<DesktopAccountView>
  /** @param id - attempt to cancel. @returns cancellation or completed commit state. */
  cancel(id: SignInAttemptId): Promise<DesktopAccountView>
  /** @param client - this window's identity. @returns state after local sign-out. */
  signOut(client: AccountClientMetadata): Promise<DesktopAccountView>
  /**
   * @param listener - state recipient.
   * @param failed - stream failure recipient.
   * @param expired - live credential-expiry recipient.
   * @param onAnalyticsEnabledChanged - optional Desktop collection-policy recipient; disconnected streams publish false.
   * @returns stream disposer.
   */
  watch(
    listener: (state: DesktopAccountView) => void, failed: () => void, expired: () => void,
    onAnalyticsEnabledChanged?: (enabled: boolean) => void,
  ): () => void
}

/**
 * Connect native account operations to the standard authenticated Web backend.
 * @param origin - Host Web origin.
 * @param invoke - validated unary RPC caller.
 * @param cookies - Electron session cookie reader.
 * @returns account operations; watch callers own their subscriptions.
 */
export function desktopAccountBackend(origin: string, invoke: AccountInvoke, cookies: () => Promise<string>): DesktopAccountBackend {
  const call = async (method: string, args: Record<string, unknown> = {}): Promise<DesktopAccountView> =>
    accountView(await invoke({ namespace: 'account', method, args }))
  return {
    state: () => call('getState'),
    start: client => call('startSignIn', { client, callbackOrigin: new URL(origin).origin, loginSource: 'desktop' }),
    cancel: attemptId => call('cancelSignIn', { attemptId }), signOut: client => call('signOut', { client }),
    watch(listener, failed, expired, onAnalyticsEnabledChanged) {
      let closed = false
      let socket: WebSocket | undefined
      let retry: ReturnType<typeof setTimeout> | undefined
      const connect = (): void => {
        const streamId = randomUUID()
        const expiryStreamId = randomUUID()
        const analyticsPolicyStreamId = randomUUID()
        void cookies().then((cookie) => {
          if (closed) return
          const url = new URL(REMOTE_STREAM_MUX_PATH, origin)
          url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
          socket = new WebSocket(url, { headers: { cookie, origin }, maxPayload: 65_536 })
          socket.on('open', () => {
            if (onAnalyticsEnabledChanged !== undefined) socket?.send(JSON.stringify({ type: 'open', streamId: analyticsPolicyStreamId, endpoint: 'productAnalytics/watchPolicy', payload: { args: {} } }))
            socket?.send(JSON.stringify({ type: 'open', streamId: expiryStreamId, endpoint: 'account/watchExpiry', payload: { args: {} } }))
            socket?.send(JSON.stringify({ type: 'open', streamId, endpoint: 'account/watch', payload: { args: {} } }))
          })
          socket.on('message', (data) => {
            try {
              const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)
              const frame = parseRemoteStreamServerMessage(bytes.toString('utf8'))
              if (frame.streamId === analyticsPolicyStreamId) {
                if (frame.type === 'item' && typeof frame.value === 'boolean') onAnalyticsEnabledChanged?.(frame.value)
                else onAnalyticsEnabledChanged?.(false)
                return
              }
              if (frame.streamId === expiryStreamId && frame.type === 'item' && frame.value === 'session-expired') { expired(); return }
              if (frame.streamId !== streamId) throw new Error('desktop account: unexpected stream')
              if (frame.type === 'item') listener(accountView(frame.value))
              else socket?.close()
            } catch { socket?.close() }
          })
          socket.on('error', () => { socket?.close() })
          socket.on('close', () => { if (!closed) { onAnalyticsEnabledChanged?.(false); failed(); retry = setTimeout(connect, 1000) } })
        }).catch(() => { if (!closed) { onAnalyticsEnabledChanged?.(false); failed(); retry = setTimeout(connect, 1000) } })
      }
      connect()
      return () => { closed = true; onAnalyticsEnabledChanged?.(false); clearTimeout(retry); socket?.close() }
    },
  }
}
