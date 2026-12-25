/** WebSocket upgrade Origin validation for hosted web and local model tunnel routes. */
import type { IncomingHttpHeaders } from 'node:http'

/**
 * Policy describing whether a WebSocket upgrade must carry a same-origin `Origin` header.
 * - `require-same-origin`: browser upgrades without `Origin` are rejected.
 * - `same-origin-or-absent`: native desktop clients without `Origin` are allowed, but any
 *   present `Origin` must match the server origin.
 */
export type UpgradeOriginPolicy = 'require-same-origin' | 'same-origin-or-absent'

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined
  const raw = Array.isArray(value) ? value[0] : value
  if (raw === undefined) return undefined
  return (raw.split(',')[0] as string).trim()
}

function deriveRequestOrigin(headers: IncomingHttpHeaders, encryptedSocket: boolean): string | undefined {
  const host = firstHeaderValue(headers['x-forwarded-host']) ?? firstHeaderValue(headers.host)
  if (host === undefined || host === '' || /[\s/@]/u.test(host)) return undefined
  const forwardedProto = firstHeaderValue(headers['x-forwarded-proto'])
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

/**
 * Determine whether an HTTP upgrade request's `Origin` header is allowed for the target server origin.
 *
 * The allowed origin set always includes the origin derived from `X-Forwarded-Proto`/`X-Forwarded-Host`
 * (or the direct host/encrypted socket), plus an optional configured public origin.
 *
 * @param headers - Incoming upgrade request headers.
 * @param encryptedSocket - Whether the client connection itself is TLS encrypted.
 * @param policy - Whether a missing `Origin` header is permitted.
 * @param configuredPublicOrigin - Optional configured public origin (for example the gateway base URL).
 * @returns `true` when the upgrade origin is acceptable under the policy.
 */
export function isAllowedUpgradeOrigin(
  headers: IncomingHttpHeaders,
  encryptedSocket: boolean,
  policy: UpgradeOriginPolicy,
  configuredPublicOrigin?: string,
): boolean {
  const allowedOrigins = new Set<string>()
  if (configuredPublicOrigin !== undefined && configuredPublicOrigin.trim() !== '') {
    try {
      allowedOrigins.add(new URL(configuredPublicOrigin.trim()).origin)
    } catch {
      // Ignore a malformed configured origin; request-derived origins still apply.
    }
  }
  const derived = deriveRequestOrigin(headers, encryptedSocket)
  if (derived !== undefined) allowedOrigins.add(derived)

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
