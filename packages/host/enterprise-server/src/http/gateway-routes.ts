/** HTTP model discovery and OpenAI-compatible chat completion proxy routes for authenticated gateway clients. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { listVisibleForUser } from '../services/model-service.ts'
import { elapsedMs, logGatewayRequest, type GatewayLogger, type ProxyService } from '../services/proxy-service.ts'
import { readJsonObject, writeAuthResponse } from './auth-routes.ts'
import { serializeEnterpriseError } from './errors.ts'
import { authenticateGatewayRequest, type GatewayAuthentication } from './gateway-guard.ts'

async function authorizeGatewayCall(
  req: IncomingMessage,
  res: ServerResponse,
  method: 'GET' | 'POST',
  route: '/v1/models' | '/v1/chat/completions',
  db: DatabaseSync,
  clock: () => number,
  logger: GatewayLogger,
  startedPerf: number,
): Promise<Extract<GatewayAuthentication, { kind: 'authorized' }> | undefined> {
  if (req.method !== method) {
    req.resume()
    const response = serializeEnterpriseError('method_not_allowed')
    response.headers.set('allow', method)
    await writeAuthResponse(res, response)
    logGatewayRequest(logger, {
      route,
      status: response.status,
      code: 'method_not_allowed',
      durationMs: elapsedMs(startedPerf),
    })
    return undefined
  }
  const access = authenticateGatewayRequest(db, req.headers, clock())
  if (access.kind !== 'authorized') {
    req.resume()
    const response = serializeEnterpriseError(access.kind)
    await writeAuthResponse(res, response)
    logGatewayRequest(logger, {
      route,
      status: response.status,
      code: access.kind,
      durationMs: elapsedMs(startedPerf),
    })
    return undefined
  }
  return access
}

/**
 * Create the gateway routes for `/v1/models`, `/v1/chat/completions`, and the `/v1` JSON 404 fallback.
 * @param db - Open enterprise database.
 * @param proxy - Upstream chat completion proxy service.
 * @param maxJsonBodyBytes - Maximum JSON request size in bytes.
 * @param clock - Current Unix time in milliseconds.
 * @param logger - Logger for gateway audit events.
 * @returns The routes to register on the enterprise listener.
 */
export function gatewayRoutes(
  db: DatabaseSync,
  proxy: ProxyService,
  maxJsonBodyBytes: number,
  clock: () => number,
  logger: GatewayLogger,
): WebRoute[] {
  return [
    {
      kind: 'exact',
      path: '/v1/models',
      handler: async (req, res) => {
        const startedPerf = performance.now()
        const access = await authorizeGatewayCall(req, res, 'GET', '/v1/models', db, clock, logger, startedPerf)
        if (access === undefined) return
        const response = Response.json({ object: 'list', data: listVisibleForUser(db, access.userId, access.department) })
        await writeAuthResponse(res, response)
        logGatewayRequest(logger, {
          route: '/v1/models',
          userId: access.userId,
          clientKeyId: access.clientKeyId,
          status: 200,
          durationMs: elapsedMs(startedPerf),
        })
      },
    },
    {
      kind: 'exact',
      path: '/v1/chat/completions',
      handler: async (req, res) => {
        const startedPerf = performance.now()
        const access = await authorizeGatewayCall(req, res, 'POST', '/v1/chat/completions', db, clock, logger, startedPerf)
        if (access === undefined) return
        const body = await readJsonObject(req, maxJsonBodyBytes)
        if (body === undefined) {
          const response = serializeEnterpriseError('invalid_request')
          await writeAuthResponse(res, response)
          logGatewayRequest(logger, {
            route: '/v1/chat/completions',
            userId: access.userId,
            clientKeyId: access.clientKeyId,
            status: response.status,
            code: 'invalid_request',
            durationMs: elapsedMs(startedPerf),
          })
          return
        }
        await proxy.proxyChatCompletion(res, access, body)
      },
    },
    {
      kind: 'prefix',
      path: '/v1',
      handler: (req, res) => {
        req.resume()
        return writeAuthResponse(res, serializeEnterpriseError('not_found'))
      },
    },
  ]
}
