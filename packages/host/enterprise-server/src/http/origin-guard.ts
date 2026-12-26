/** WebSocket upgrade Origin validation and HTTP mutation CSRF checks for hosted web and tunnel routes. */
import type { IncomingHttpHeaders } from 'node:http'
import { createTrustedProxyMatcher, type TrustedProxyMatcher } from './auth-routes.ts'

/**
 * Policy describing whether a WebSocket upgrade must carry a same-origin `Origin` header.
 * - `require-same-origin`: browser upgrades without `Origin` are rejected.
 * - `same-origin-or-absent`: native desktop clients without `Origin` are allowed, but any
 *   present `Origin` must match the server origin.
 */
export type UpgradeOriginPolicy = 'require-same-origin' | 'same-origin-or-absent'

/** Peer trust context used to decide whether forwarded host/proto headers may be honored. */
export interface OriginGuardOptions {
  /** Direct socket peer IP address (`req.socket.remoteAddress`). */
  readonly remoteAddress?: string | undefined
  /** Optional matcher overriding `DSH_TRUSTED_PROXY_IPS` (loopback is always trusted). */
  readonly trustedProxies?: TrustedProxyMatcher | undefined
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined
  const raw = Array.isArray(value) ? value[0] : value
  if (raw === undefined) return undefined
  return (raw.split(',')[0] as string).trim()
}

function shouldTrustForwardedHeaders(options?: OriginGuardOptions): boolean {
  if (options?.remoteAddress === undefined || options.remoteAddress.trim() === '') return false
  const matcher = options.trustedProxies ?? createTrustedProxyMatcher()
  return matcher.isTrusted(options.remoteAddress)
}

/**
 * Derive the public origin (`scheme://host[:port]`) of an incoming HTTP request.
 * Forwarded host/proto headers are only honored when `trustForwardedHeaders` is true.
 * @param headers - Incoming HTTP request headers.
 * @param encryptedSocket - Whether the client connection itself is TLS encrypted.
 * @param trustForwardedHeaders - Whether `x-forwarded-host` / `x-forwarded-proto` may be trusted.
 * @returns The derived origin string, or undefined when headers are absent or invalid.
 */
export function deriveRequestOrigin(
  headers: IncomingHttpHeaders,
  encryptedSocket: boolean,
  trustForwardedHeaders: boolean,
): string | undefined {
  const host = trustForwardedHeaders
    ? (firstHeaderValue(headers['x-forwarded-host']) ?? firstHeaderValue(headers.host))
    : firstHeaderValue(headers.host)
  if (host === undefined || host === '' || /[\s/@]/u.test(host)) return undefined
  const forwardedProto = trustForwardedHeaders ? firstHeaderValue(headers['x-forwarded-proto']) : undefined
  const proto = forwardedProto === undefined || forwardedProto === ''
    ? (encryptedSocket ? 'https' : 'http')
    : forwardedProto.toLowerCase()
  if (proto !== 'http' && proto !== 'https') return undefined
  try {
    return new URL(`${proto}://${host}`).origin
  } catch {
    return undefined
  }
}

function collectAllowedOrigins(
  headers: IncomingHttpHeaders,
  encryptedSocket: boolean,
  configuredPublicOrigin: string | undefined,
  options?: OriginGuardOptions,
): Set<string> {
  const allowedOrigins = new Set<string>()
  if (configuredPublicOrigin !== undefined && configuredPublicOrigin.trim() !== '') {
    try {
      allowedOrigins.add(new URL(configuredPublicOrigin.trim()).origin)
    } catch {
      // Ignore a malformed configured origin; request-derived origins still apply.
    }
  }
  const derived = deriveRequestOrigin(headers, encryptedSocket, shouldTrustForwardedHeaders(options))
  if (derived !== undefined) allowedOrigins.add(derived)
  return allowedOrigins
}

/**
 * Determine whether an HTTP upgrade request's `Origin` header is allowed for the target server origin.
 *
 * Forwarded host/proto headers are only trusted when the direct socket peer matches `trustedProxies`
 * (loopback by default plus `DSH_TRUSTED_PROXY_IPS`).
 *
 * @param headers - Incoming upgrade request headers.
 * @param encryptedSocket - Whether the client connection itself is TLS encrypted.
 * @param policy - Whether a missing `Origin` header is permitted.
 * @param configuredPublicOrigin - Optional configured public origin (for example the gateway base URL).
 * @param options - Optional socket peer IP and trusted-proxy matcher.
 * @returns `true` when the upgrade origin is acceptable under the policy.
 */
export function isAllowedUpgradeOrigin(
  headers: IncomingHttpHeaders,
  encryptedSocket: boolean,
  policy: UpgradeOriginPolicy,
  configuredPublicOrigin?: string,
  options?: OriginGuardOptions,
): boolean {
  const allowedOrigins = collectAllowedOrigins(headers, encryptedSocket, configuredPublicOrigin, options)

  const rawOrigin: unknown = headers.origin
  if (rawOrigin === undefined) return policy === 'same-origin-or-absent'
  if (typeof rawOrigin !== 'string') return false
  const origin = rawOrigin.trim()
  if (origin === '' || origin === 'null') return false
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  return allowedOrigins.has(parsed.origin)
}

/**
 * Validate same-origin CSRF protection for state-changing HTTP requests on `/app/*`.
 * When `Origin` is present, it must match an allowed server origin; when absent, either
 * `Sec-Fetch-Site: same-origin` or a same-origin `Referer` header is required.
 *
 * @param headers - Incoming HTTP request headers.
 * @param encryptedSocket - Whether the client connection itself is TLS encrypted.
 * @param configuredPublicOrigin - Optional configured public origin (for example the gateway base URL).
 * @param options - Optional socket peer IP and trusted-proxy matcher.
 * @returns `true` when the request passes same-origin validation.
 */
export function isAllowedSameOriginMutation(
  headers: IncomingHttpHeaders,
  encryptedSocket: boolean,
  configuredPublicOrigin?: string,
  options?: OriginGuardOptions,
): boolean {
  if (headers.origin !== undefined) {
    return isAllowedUpgradeOrigin(headers, encryptedSocket, 'require-same-origin', configuredPublicOrigin, options)
  }
  const secFetchSite = firstHeaderValue(headers['sec-fetch-site'])?.toLowerCase()
  if (secFetchSite === 'same-origin') return true
  const rawReferer: unknown = headers.referer
  if (typeof rawReferer !== 'string') return false
  const referer = rawReferer.trim()
  if (referer === '') return false
  let parsed: URL
  try {
    parsed = new URL(referer)
  } catch {
    return false
  }
  const allowedOrigins = collectAllowedOrigins(headers, encryptedSocket, configuredPublicOrigin, options)
  return allowedOrigins.has(parsed.origin)
}
