/** Pull published enterprise notifications with the installation key and current account token. */
import { brandString } from '@deepseek-ai/dsh-brand'
import { z } from 'zod'
import { assertHttpsAuthBase, AUTH_TIMEOUT_MS } from './protocol.ts'
import type { EnterpriseNotificationId, EnterpriseNotificationItem } from './types.ts'

/** Stable notification pull failure categories safe for Host callers. */
export type EnterpriseNotificationsErrorCode =
  | 'unauthorized'
  | 'token_expired'
  | 'account_disabled'
  | 'password_change_required'
  | 'protocol'
  | 'network'

/** Notification pull failure carrying its stable category and optional HTTP status. */
export class EnterpriseNotificationsError extends Error {
  /**
   * @param code - stable failure category.
   * @param status - HTTP status when the failure was an error response.
   */
  constructor(readonly code: EnterpriseNotificationsErrorCode, readonly status?: number) {
    super('enterprise notifications: ' + code)
  }
}

const MAX_EPOCH_MS = 8_640_000_000_000_000

const notificationItemSchema = z.object({
  id: z.string().regex(/^ntf_.+$/u).transform(brandString<EnterpriseNotificationId>),
  title: z.string(),
  versionTag: z.string(),
  content: z.string(),
  publishedAt: z.int().nonnegative().max(MAX_EPOCH_MS),
  updatedAt: z.int().nonnegative().max(MAX_EPOCH_MS),
})

const notificationsEnvelope = z.object({ notifications: z.array(notificationItemSchema) })
const errorEnvelope = z.object({ error: z.object({ code: z.string() }) })

function failureCode(code: string | undefined): EnterpriseNotificationsErrorCode {
  switch (code) {
    case 'unauthorized': return 'unauthorized'
    case 'token_expired': return 'token_expired'
    case 'account_disabled': return 'account_disabled'
    case 'password_change_required': return 'password_change_required'
    default: return 'protocol'
  }
}

/**
 * Fetch and validate published notifications for one authenticated client.
 * @param authBase - configured authentication base including its path.
 * @param clientKey - installation client key sent as `X-DSH-Client-Key`.
 * @param accessToken - current account bearer token.
 * @param signal - optional caller cancellation joined with the request timeout.
 * @returns validated notifications in server order.
 * @throws EnterpriseNotificationsError for recognized refusals, transport errors, or malformed responses.
 * @throws DOMException with name `AbortError` when the caller signal aborts the request.
 */
export async function fetchEnterpriseNotifications(
  authBase: string,
  clientKey: string,
  accessToken: string,
  signal?: AbortSignal,
): Promise<EnterpriseNotificationItem[]> {
  const base = assertHttpsAuthBase(authBase)
  if (signal?.aborted) throw new DOMException('Enterprise notification request was aborted', 'AbortError')
  const timeout = AbortSignal.timeout(AUTH_TIMEOUT_MS)
  const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  const headers = new Headers({
    accept: 'application/json',
    'x-dsh-client-key': clientKey,
    authorization: 'Bearer ' + accessToken,
  })
  let response: Response
  try {
    response = await fetch(base + '/notifications', {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: requestSignal,
    })
  } catch {
    if (signal?.aborted) throw new DOMException('Enterprise notification request was aborted', 'AbortError')
    throw new EnterpriseNotificationsError('network')
  }
  const value: unknown = await response.json().catch(() => undefined)
  if (!response.ok) {
    const parsed = errorEnvelope.safeParse(value)
    throw new EnterpriseNotificationsError(failureCode(parsed.success ? parsed.data.error.code : undefined), response.status)
  }
  const parsed = notificationsEnvelope.safeParse(value)
  if (!parsed.success) throw new EnterpriseNotificationsError('protocol', response.status)
  return parsed.data.notifications
}
