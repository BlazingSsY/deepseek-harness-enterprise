/** Admit current full administrator tokens to protected management routes. */
import type { AdminAuthorizationResult, AuthService } from '../services/auth-service.ts'
import { readBearerToken } from './auth-routes.ts'

/**
 * Check the Authorization header for a protected management request.
 * @param auth - The service that validates access tokens and current account roles.
 * @param authorization - The request's Authorization header.
 * @returns The administrator's ID or the public rejection.
 */
export function authenticateAdminRequest(auth: AuthService, authorization: string | undefined): AdminAuthorizationResult {
  const token = readBearerToken(authorization)
  if (token === undefined) return { kind: 'unauthorized' }
  return auth.authorizeAdmin(token)
}
