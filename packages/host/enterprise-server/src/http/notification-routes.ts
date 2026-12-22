/** Authenticated client notification pull route shared by `/auth/notifications` and `/v1/notifications`. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { listPublishedNotifications } from '../db/notification-repository.ts'
import { CLIENT_NOTIFICATION_LIMIT } from '../services/notification-service.ts'
import { writeAuthResponse } from './auth-routes.ts'
import { serializeEnterpriseError } from './errors.ts'
import { authenticateGatewayRequest } from './gateway-guard.ts'

/**
 * Create the read-only handler returning published notifications to an authenticated client.
 * The guard requires an active `X-DSH-Client-Key` and a current full bearer token for an active account.
 * @param db - Open enterprise database.
 * @param clock - Clock returning Unix milliseconds.
 * @returns The HTTP handler writing the published notification list or a public error.
 */
export function createClientNotificationsHandler(db: DatabaseSync, clock: () => number): WebRoute['handler'] {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'GET') {
      req.resume()
      const response = serializeEnterpriseError('method_not_allowed')
      response.headers.set('allow', 'GET')
      await writeAuthResponse(res, response)
      return
    }
    const access = authenticateGatewayRequest(db, req.headers, clock())
    req.resume()
    if (access.kind !== 'authorized') {
      await writeAuthResponse(res, serializeEnterpriseError(access.kind))
      return
    }
    const notifications = listPublishedNotifications(db, CLIENT_NOTIFICATION_LIMIT)
    await writeAuthResponse(res, Response.json({ notifications }))
  }
}
