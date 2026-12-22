/** HTTPS transport and wire validation for the enterprise authentication API. */
import { brandString } from '@deepseek-ai/dsh-brand'
import { z } from 'zod'
import type { EnterpriseCompanyOption, EnterpriseSignInErrorCode, EnterpriseUserId } from './types.ts'

/** Authentication failure safe to expose through the account view. */
export class EnterpriseAuthError extends Error {
  /**
   * @param code - stable client error code.
   * @param retryAfterSeconds - remaining lock duration supplied by the server.
   */
  constructor(readonly code: EnterpriseSignInErrorCode, readonly retryAfterSeconds?: number) {
    super('enterprise identity: ' + code)
  }
}

/**
 * Validate the configured authentication base before sending credentials.
 * @param value - authentication base, including its configured path.
 * @returns the normalized HTTPS base without trailing slashes.
 */
export function assertHttpsAuthBase(value: string): string {
  // URL parsing removes empty userinfo, query and fragment delimiters.
  if (!/^https:\/\/[^/@?#\\\s]+(?:\/[^?#\\\s]*)?$/iu.test(value) || !URL.canParse(value)) {
    throw new EnterpriseAuthError('insecure-auth-url')
  }
  return new URL(value).href.replace(/\/+$/u, '')
}

/** Time allowed for one authentication request and response. */
export const AUTH_TIMEOUT_MS = 15_000

/** Validated company account profile carried by tokens and saved grants. */
export const profileSchema = z.object({
  userId: z.string().regex(/^usr_.+$/u).transform(brandString<EnterpriseUserId>),
  username: z.string().min(1),
  displayName: z.string(),
  // Older servers omit the employee number entirely; any non-string value falls back to
  // an empty string so protocol compatibility never breaks.
  employeeNo: z.unknown().optional().transform(value => (typeof value === 'string' ? value : '')),
  company: z.string(),
  department: z.string(),
})
const accessFields = {
  ...profileSchema.shape,
  accessToken: z.string().regex(/^[\x21-\x7e]+$/u),
  accessExpiresAt: z.int().nonnegative(),
}
const tokenSet = z.discriminatedUnion('mustChangePassword', [
  z.object({
    ...accessFields,
    mustChangePassword: z.literal(true),
    passwordChangeReason: z.enum(['initial', 'expired']).optional(),
  }),
  z.object({
    ...accessFields,
    mustChangePassword: z.literal(false),
    refreshToken: z.string().min(1),
    refreshExpiresAt: z.int().nonnegative(),
  }),
])

/** Validated login tokens and profile fields from the authentication server. */
export type TokenSet = z.infer<typeof tokenSet>

const errorEnvelope = z.object({
  error: z.object({
    code: z.string(),
    retryAfterSeconds: z.int().nonnegative().optional(),
  }),
})
const tlsCodes = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_SIGNATURE_FAILURE',
  'INVALID_CA',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'CERT_UNTRUSTED',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

function transportError(error: unknown): EnterpriseAuthError {
  const cause: unknown = error instanceof Error ? error.cause : undefined
  const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined
  return new EnterpriseAuthError(typeof code === 'string' && tlsCodes.has(code) ? 'tls-cert-error' : 'auth-unreachable')
}

function responseError(value: unknown): EnterpriseAuthError {
  const parsed = errorEnvelope.safeParse(value)
  if (!parsed.success) return new EnterpriseAuthError('protocol')
  const { code, retryAfterSeconds } = parsed.data.error
  switch (code) {
    case 'invalid_credentials': return new EnterpriseAuthError('invalid-credentials')
    case 'account_locked': return new EnterpriseAuthError('account-locked', retryAfterSeconds)
    case 'account_disabled': return new EnterpriseAuthError('account-disabled')
    case 'company_required': return new EnterpriseAuthError('company-required')
    case 'company_mismatch': return new EnterpriseAuthError('company-mismatch')
    case 'refresh_token_invalid': return new EnterpriseAuthError('session-expired')
    case 'token_expired':
    case 'unauthorized': return new EnterpriseAuthError('session-expired')
    case 'password_unchanged': return new EnterpriseAuthError('password-unchanged')
    case 'password_change_required': return new EnterpriseAuthError('session-expired')
    default: return new EnterpriseAuthError('protocol')
  }
}

/** Validated public company options from the authentication server. */
const companiesEnvelope = z.object({
  companies: z.array(z.object({ id: z.string().min(1), name: z.string() })),
})

/**
 * Fetch the public company options for the sign-in selector. The request uses the
 * same HTTPS base validation and transport error mapping as the credential endpoints.
 * @param authBase - configured authentication base including its path.
 * @param signal - lifetime of the operation, including its timeout.
 * @returns the validated company options; transport, TLS, and validation failures throw
 *   `EnterpriseAuthError` so the caller can keep the last published list.
 */
export async function fetchEnterpriseCompanies(
  authBase: string, signal: AbortSignal,
): Promise<readonly EnterpriseCompanyOption[]> {
  const base = assertHttpsAuthBase(authBase)
  let response: Response
  try {
    response = await fetch(base + '/companies', {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal,
    })
  } catch (error) {
    throw transportError(error)
  }
  if (!response.ok) throw responseError(await response.json().catch(() => undefined))
  const parsed = companiesEnvelope.safeParse(await response.json().catch(() => undefined))
  if (!parsed.success) throw new EnterpriseAuthError('protocol')
  return parsed.data.companies
}

/**
 * Send a JSON request to an authenticated HTTPS endpoint. Transport errors and
 * invalid responses expose only stable error codes.
 * @param url - validated authentication endpoint.
 * @param body - request JSON.
 * @param signal - lifetime of the operation, including its timeout.
 * @param accessToken - Bearer token for authenticated requests.
 * @returns validated token and profile fields.
 */
export async function requestTokenSet(url: string, body: object, signal: AbortSignal, accessToken?: string): Promise<TokenSet> {
  const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' })
  if (accessToken !== undefined) headers.set('authorization', 'Bearer ' + accessToken)
  let response: Response
  try {
    response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal })
  } catch (error) {
    throw transportError(error)
  }
  let value: unknown
  try {
    value = await response.json()
  } catch (error) {
    throw error instanceof SyntaxError ? new EnterpriseAuthError('protocol') : transportError(error)
  }
  if (!response.ok) throw responseError(value)
  const parsed = tokenSet.safeParse(value)
  if (!parsed.success) throw new EnterpriseAuthError('protocol')
  return parsed.data
}
