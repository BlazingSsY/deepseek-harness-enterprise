/** Validate the client installation key and the current account for a gateway request. */
import { createHash } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { verifyJwt } from '../crypto/jwt.ts'
import {
  findActiveClientKeyId, findGatewayAccount, readAuthSetting, readPasswordMaxAgeDays, recordClientKeyUsage,
  resolvePasswordChangeRequirement,
} from '../db/repository.ts'
import type { ClientKeyId, EnterpriseCompanyId, EnterpriseUserId } from '../types.ts'
import { readBearerToken } from './auth-routes.ts'

/** Outcome of authenticating a gateway HTTP request. */
export type GatewayAuthentication =
  | { kind: 'authorized'; userId: EnterpriseUserId; companyId: EnterpriseCompanyId; clientKeyId: ClientKeyId }
  | { kind: 'client_key_invalid' | 'unauthorized' | 'token_expired' | 'account_disabled' | 'password_change_required' }

/**
 * Validate the installation key first, then check the bearer token against the current account.
 * @param db - Open enterprise database.
 * @param headers - Gateway request headers.
 * @param now - Current time in Unix milliseconds.
 * @returns The account's visibility inputs or a public authentication rejection. Successful checks record key usage.
 */
export function authenticateGatewayRequest(db: DatabaseSync, headers: IncomingHttpHeaders, now: number): GatewayAuthentication {
  const key = headers['x-dsh-client-key']
  if (typeof key !== 'string' || key.length === 0) return { kind: 'client_key_invalid' }

  const keyId = findActiveClientKeyId(db, createHash('sha256').update(key).digest('hex'))
  if (keyId === undefined) return { kind: 'client_key_invalid' }

  const token = readBearerToken(headers.authorization)
  if (token === undefined) return { kind: 'unauthorized' }
  const claims = verifyJwt(token, readAuthSetting(db, 'jwt_secret'))
  if (claims === undefined || claims.aud !== 'client') return { kind: 'unauthorized' }
  if (claims.exp <= Math.floor(now / 1000)) return { kind: 'token_expired' }

  const account = findGatewayAccount(db, claims.sub)
  if (account === undefined) return { kind: 'unauthorized' }
  if (account.status !== 'active') return { kind: 'account_disabled' }
  if (account.tokenVersion !== claims.tv) return { kind: 'unauthorized' }
  if (claims.scope !== 'full') return { kind: 'password_change_required' }
  if (resolvePasswordChangeRequirement(account, readPasswordMaxAgeDays(db), now) !== undefined) {
    return { kind: 'password_change_required' }
  }

  recordClientKeyUsage(db, keyId, now)
  return { kind: 'authorized', userId: claims.sub, companyId: account.companyId, clientKeyId: keyId }
}
