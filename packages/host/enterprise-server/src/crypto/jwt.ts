/** Sign and verify enterprise access tokens with HS256. */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { EnterpriseUserId } from '../types.ts'

/** The claims signed into an enterprise access token. */
export interface AccessClaims {
  /** User ID. */
  sub: EnterpriseUserId
  /** Operations the holder can use. */
  scope: 'full' | 'password-change'
  /** User token version at issuance. */
  tv: number
  /** Issuance time in Unix seconds. */
  iat: number
  /** Expiration time in Unix seconds. */
  exp: number
}

const HEADER = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')

function digestSignature(input: string, secretHex: string): Buffer {
  return createHmac('sha256', Buffer.from(secretHex, 'hex')).update(input).digest()
}

/**
 * Sign an access token with the deployment's database-backed key.
 * @param claims - User identity, scope, version, and validity times.
 * @param secretHex - The 32-byte signing key encoded as hex.
 * @returns A compact JWT.
 */
export function signJwt(claims: AccessClaims, secretHex: string): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  const input = HEADER + '.' + payload
  const signature = digestSignature(input, secretHex).toString('base64url')
  return input + '.' + signature
}

/**
 * Verify the signature and claims of an enterprise HS256 access token.
 * @param token - The compact JWT presented by the caller.
 * @param secretHex - The 32-byte signing key encoded as hex.
 * @returns The authenticated claims, or undefined for an invalid token.
 */
export function verifyJwt(token: string, secretHex: string): AccessClaims | undefined {
  const [, encodedHeader, encodedPayload, encodedSignature] = token.match(/^([\w-]+)\.([\w-]+)\.([\w-]+)$/u) ?? []
  if (encodedHeader === undefined || encodedPayload === undefined || encodedSignature === undefined) return undefined

  const signature = Buffer.from(encodedSignature, 'base64url')
  const expected = digestSignature(encodedHeader + '.' + encodedPayload, secretHex)
  if (signature.length !== expected.length || signature.toString('base64url') !== encodedSignature
    || !timingSafeEqual(signature, expected)) return undefined

  let header: unknown
  let payload: unknown
  try {
    header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'))
    payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }

  if (typeof header !== 'object' || header === null || !('alg' in header) || header.alg !== 'HS256') return undefined
  if (
    typeof payload !== 'object' || payload === null
    || !('sub' in payload) || typeof payload.sub !== 'string' || !/^usr_[0-9a-f]{32}$/u.test(payload.sub)
    || !('scope' in payload) || (payload.scope !== 'full' && payload.scope !== 'password-change')
    || !('tv' in payload) || typeof payload.tv !== 'number' || !Number.isSafeInteger(payload.tv) || payload.tv < 0
    || !('iat' in payload) || typeof payload.iat !== 'number' || !Number.isSafeInteger(payload.iat)
    || !('exp' in payload) || typeof payload.exp !== 'number' || !Number.isSafeInteger(payload.exp) || payload.exp <= payload.iat
  ) return undefined

  return {
    sub: brandString<EnterpriseUserId>(payload.sub),
    scope: payload.scope,
    tv: payload.tv,
    iat: payload.iat,
    exp: payload.exp,
  }
}
