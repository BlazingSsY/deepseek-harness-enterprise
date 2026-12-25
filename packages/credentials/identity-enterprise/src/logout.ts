/** In-memory retry of a refresh token revocation. */
import { assertHttpsAuthBase, EnterpriseAuthError } from './protocol.ts'

/** Time allowed for one best-effort shutdown revocation request. */
const BOUNDED_LOGOUT_TIMEOUT_MS = 2_500

/**
 * Send one bounded best-effort revocation request without retrying.
 * @param authBase - configured HTTPS issuer of the refresh token.
 * @param refreshToken - refresh token to revoke.
 * @param timeoutMs - maximum time allowed for the request and response.
 * @returns after the request settles; transport, timeout and malformed URL failures are ignored.
 */
export async function revokeOnceBounded(authBase: string, refreshToken: string, timeoutMs = BOUNDED_LOGOUT_TIMEOUT_MS): Promise<void> {
  try {
    const url = assertHttpsAuthBase(authBase) + '/logout'
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ refreshToken }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    void response.body?.cancel().catch(() => undefined)
  } catch {
    // Shutdown revocation is strictly best-effort and never delays process exit with errors.
  }
}

/**
 * Revoke a captured grant after it has been removed from local storage.
 * @param authBase - configured HTTPS issuer of the removed grant.
 * @param refreshToken - removed grant's refresh token.
 * @param signal - identity provider lifetime.
 * @returns after revocation succeeds or the provider stops.
 * @throws EnterpriseAuthError for an invalid issuer or a permanent HTTP refusal.
 */
export async function revokeInBackground(authBase: string, refreshToken: string, signal: AbortSignal): Promise<void> {
  const url = assertHttpsAuthBase(authBase) + '/logout'
  // A function read keeps the flag honest for flow analysis: awaits inside the loop can flip it.
  const aborted = (): boolean => signal.aborted
  let delay = 1_000
  while (!signal.aborted) {
    let response: Response | undefined
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ refreshToken }),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      })
    } catch {
      // Transport failures are retried until the provider stops.
      if (aborted()) return
    }
    if (response !== undefined) {
      if (response.status === 204) return
      void response.body?.cancel().catch(() => undefined)
      if (response.status < 500 || response.status >= 600) throw new EnterpriseAuthError('protocol')
    }
    if (aborted()) return
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        globalThis.clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        resolve()
      }
      const timer = globalThis.setTimeout(finish, delay)
      timer.unref()
      signal.addEventListener('abort', finish, { once: true })
    })
    delay = Math.min(delay * 2, 60_000)
  }
}
