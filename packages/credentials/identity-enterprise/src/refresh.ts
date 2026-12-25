/** Read and exchange the enterprise identity provider's saved refresh grant. */
import type { CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { z } from 'zod'
import { assertHttpsAuthBase, AUTH_TIMEOUT_MS, EnterpriseAuthError, profileSchema, requestTokenSet, type TokenSet } from './protocol.ts'

const refreshGrant = z.object({
  version: z.literal(1),
  authBase: z.string(),
  refreshToken: z.string().min(1),
  refreshExpiresAt: z.int().nonnegative(),
  profile: profileSchema,
})

/** Refresh token and issuer saved by the enterprise identity provider. */
export type RefreshGrant = z.infer<typeof refreshGrant>

/** Full-scope response returned by a successful refresh. */
export type FullTokenSet = Extract<TokenSet, { mustChangePassword: false }>

/**
 * Read a version-one enterprise refresh grant from the credential store.
 * @param record - stored credential record for this provider.
 * @returns the validated grant, or undefined when the record cannot be used.
 */
export function readRefreshGrant(record: CredentialRecord | undefined): RefreshGrant | undefined {
  if (record?.kind !== 'grant') return undefined
  const parsed = refreshGrant.safeParse(record.payload)
  return parsed.success ? parsed.data : undefined
}

/**
 * Exchange a saved refresh token over the validated HTTPS endpoint.
 * @param authBase - currently configured issuer of the saved grant.
 * @param refreshToken - saved refresh token.
 * @param lifetime - shared refresh lifetime.
 * @returns the full-scope tokens and current profile.
 */
export async function exchangeRefreshGrant(authBase: string, refreshToken: string, lifetime: AbortSignal): Promise<FullTokenSet> {
  const base = assertHttpsAuthBase(authBase)
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(AUTH_TIMEOUT_MS)])
  const tokens = await requestTokenSet(base + '/refresh', { refreshToken }, signal)
  if (signal.aborted) throw new EnterpriseAuthError('auth-unreachable')
  if (tokens.mustChangePassword) throw new EnterpriseAuthError('protocol')
  return tokens
}

/**
 * Allow a caller to stop waiting without interrupting a shared refresh.
 * @param refresh - shared token refresh.
 * @param signal - optional lifetime of the caller.
 * @returns the access token, or an abort error for this caller.
 */
export async function waitForAccessToken(refresh: Promise<string>, signal?: AbortSignal): Promise<string> {
  if (signal === undefined) return refresh
  const aborted = Promise.withResolvers<never>()
  const cancel = (): void => { aborted.reject(new DOMException('Enterprise token request was aborted', 'AbortError')) }
  signal.addEventListener('abort', cancel, { once: true })
  if (signal.aborted) cancel()
  try {
    return await Promise.race([refresh, aborted.promise])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}
