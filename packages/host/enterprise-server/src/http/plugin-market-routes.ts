/** Public read-only npm registry / Format 1 market routes and guarded admin plugin market management routes. */
import { createReadStream } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { AdminAuditRecorder } from '../services/audit-log-service.ts'
import type { AdminAuthorizationResult, AuthService } from '../services/auth-service.ts'
import type { PluginMarketListFilter, PluginMarketStatus } from '../db/plugin-market-repository.ts'
import type { PluginMarketFailure, PluginMarketService, ResolvedMarketFile } from '../services/plugin-market-service.ts'
import type { EnterpriseUserId } from '../types.ts'
import { authenticateAdminRequest } from './admin-guard.ts'
import { createTrustedProxyMatcher, readJsonObject, writeAuthResponse } from './auth-routes.ts'
import { serializeEnterpriseError, type EnterpriseErrorCode } from './errors.ts'
import { deriveRequestOrigin, isAllowedSameOriginMutation } from './origin-guard.ts'
import { streamFile, writeMethodNotAllowed, writeNotFound } from './range-stream.ts'
import { isStaticNotModified } from './static-assets.ts'

const ADMIN_PREFIX = '/admin/api/plugin-market'
const NPM_PREFIX = '/npm/'
const MARKET_PREFIX = '/plugin-market'
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable'
const ASSET_CSP = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'"

const ADMIN_AUTH_ERROR_CODES: Record<Exclude<AdminAuthorizationResult['kind'], 'authorized'>, EnterpriseErrorCode> = {
  unauthorized: 'unauthorized',
  token_expired: 'token_expired',
  account_disabled: 'account_disabled',
  admin_required: 'admin_required',
  password_change_required: 'password_change_required',
  unavailable: 'service_unavailable',
}

/** Optional origin-derivation and logging settings for {@link pluginMarketRoutes}. */
export interface PluginMarketRouteOptions {
  /** Optional fallback public origin (for example `hostedWeb.gatewayBaseUrl`). */
  readonly configuredPublicOrigin?: string | undefined
  /** Optional logger for unexpected admin route failures. */
  readonly logger?: {
    warn?(message: string, ...args: unknown[]): void
    info?(message: string, ...args: unknown[]): void
  }
}

function decodeSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw)
  } catch {
    return undefined
  }
}

function rawPathname(url: string): string {
  const queryIndex = url.indexOf('?')
  return queryIndex === -1 ? url : url.slice(0, queryIndex)
}

function isEncryptedSocket(req: IncomingMessage): boolean {
  return 'encrypted' in req.socket && req.socket.encrypted === true
}

function resolveRequestOrigin(
  req: IncomingMessage,
  configuredPublicOrigin: string | undefined,
  trustedProxies: ReturnType<typeof createTrustedProxyMatcher>,
): string | undefined {
  const remoteAddress = req.socket.remoteAddress
  const trustForwarded = remoteAddress !== undefined && remoteAddress.trim() !== '' && trustedProxies.isTrusted(remoteAddress)
  const derived = deriveRequestOrigin(req.headers, isEncryptedSocket(req), trustForwarded)
  if (derived !== undefined) return derived
  if (configuredPublicOrigin !== undefined && configuredPublicOrigin.trim() !== '') {
    try {
      return new URL(configuredPublicOrigin.trim()).origin
    } catch {
      return undefined
    }
  }
  return undefined
}

function sendCachedJson(
  req: IncomingMessage, res: ServerResponse, body: Buffer, etag: string,
): void {
  const headers: Record<string, string | number> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    etag,
  }
  if (isStaticNotModified(req.headers['if-none-match'], etag)) {
    res.writeHead(304, headers).end()
    return
  }
  res.writeHead(200, { ...headers, 'content-length': body.length })
  res.end(req.method === 'HEAD' ? undefined : body)
}

async function sendSandboxedAsset(req: IncomingMessage, res: ServerResponse, file: ResolvedMarketFile): Promise<void> {
  res.writeHead(200, {
    'content-type': file.contentType,
    'content-length': file.size,
    'cache-control': 'public, max-age=86400',
    'content-security-policy': ASSET_CSP,
    'x-content-type-options': 'nosniff',
  })
  if (req.method === 'HEAD' || file.size === 0) {
    res.end()
    return
  }
  try {
    await pipeline(createReadStream(file.path), res)
  } catch {
    res.destroy()
  }
}

function serviceFailure(result: PluginMarketFailure): Response {
  return serializeEnterpriseError(result.error, {
    ...(result.field === undefined ? {} : { field: result.field }),
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...(result.missingDependencies === undefined ? {} : { missingDependencies: result.missingDependencies }),
    ...(result.lifecycleScripts === undefined ? {} : { lifecycleScripts: result.lifecycleScripts }),
  })
}

function methodNotAllowed(allow: string): Response {
  const response = serializeEnterpriseError('method_not_allowed')
  response.headers.set('allow', allow)
  return response
}

function recordAuditOk(
  audit: AdminAuditRecorder, adminUserId: EnterpriseUserId, action: string, targetId: string, summary?: string,
): void {
  audit.record({
    adminUserId,
    action,
    targetId,
    result: 'ok',
    ...(summary === undefined ? {} : { summary }),
  })
}

function recordAuditRejected(
  audit: AdminAuditRecorder, adminUserId: EnterpriseUserId, action: string, targetId: string, errorCode: EnterpriseErrorCode,
): void {
  audit.record({ adminUserId, action, targetId, result: 'rejected', errorCode })
}

function parseListFilter(searchParams: URLSearchParams): PluginMarketListFilter {
  const q = searchParams.get('q')?.trim()
  const category = searchParams.get('category')?.trim()
  const statusRaw = searchParams.get('status')
  const recommendedRaw = searchParams.get('recommended')
  const status: PluginMarketStatus | undefined = statusRaw === 'published' || statusRaw === 'unpublished'
    ? statusRaw
    : undefined
  const recommended = recommendedRaw === 'true' || recommendedRaw === '1'
    ? true
    : (recommendedRaw === 'false' || recommendedRaw === '0' ? false : undefined)
  return {
    ...(q === undefined || q === '' ? {} : { q }),
    ...(category === undefined || category === '' ? {} : { category }),
    ...(status === undefined ? {} : { status }),
    ...(recommended === undefined ? {} : { recommended }),
  }
}

/**
 * Parse a raw `/npm/*` path into package name and optional tarball filename without decoding `%2f`/`%2F`
 * before splitting path delimiters.
 */
function parseNpmRoutePath(pathname: string): { readonly packageName: string; readonly filename?: string } | undefined {
  if (!pathname.startsWith(NPM_PREFIX)) return undefined
  const rest = pathname.slice(NPM_PREFIX.length)
  if (rest === '' || rest.includes('\\')) return undefined

  const tarballSep = rest.indexOf('/-/')
  if (tarballSep !== -1) {
    const rawPkg = rest.slice(0, tarballSep)
    const rawFile = rest.slice(tarballSep + 3)
    if (rawPkg === '' || rawFile === '' || rawFile.includes('/')) return undefined
    const pkgParts = rawPkg.split('/')
    if (pkgParts.length > 2) return undefined
    const packageName = decodeSegment(rawPkg)
    const filename = decodeSegment(rawFile)
    if (packageName === undefined || filename === undefined) return undefined
    if (filename.includes('/') || filename.includes('\\') || filename.includes('..') || filename === '.') return undefined
    return { packageName, filename }
  }

  const trimmed = rest.endsWith('/') ? rest.slice(0, -1) : rest
  if (trimmed === '') return undefined
  const parts = trimmed.split('/')
  if (parts.length > 2) return undefined
  const packageName = decodeSegment(trimmed)
  if (packageName === undefined || packageName === '') return undefined
  return { packageName }
}

/**
 * Parse a package name followed by trailing segments from raw path segments.
 * Supports both URL-encoded scoped names (`@scope%2fname`) and literal two-segment scoped names (`@scope/name`).
 */
function extractPackageAndTail(
  rawSegments: readonly string[],
): { readonly packageName: string; readonly tail: readonly string[] } | undefined {
  if (rawSegments.length < 1) return undefined
  const firstDecoded = decodeSegment(rawSegments[0] as string)
  if (firstDecoded === undefined || firstDecoded === '') return undefined
  if (firstDecoded.startsWith('@') && !firstDecoded.includes('/')) {
    if (rawSegments.length < 2) return undefined
    const secondDecoded = decodeSegment(rawSegments[1] as string)
    if (secondDecoded === undefined || secondDecoded === '' || secondDecoded.includes('/')) return undefined
    return { packageName: firstDecoded + '/' + secondDecoded, tail: rawSegments.slice(2) }
  }
  return { packageName: firstDecoded, tail: rawSegments.slice(1) }
}

function createNpmHandler(
  service: PluginMarketService,
  options: PluginMarketRouteOptions,
  trustedProxies: ReturnType<typeof createTrustedProxyMatcher>,
): WebRoute['handler'] {
  return async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      writeMethodNotAllowed(req, res)
      return
    }
    const parsed = parseNpmRoutePath(rawPathname(req.url as string))
    if (parsed === undefined) {
      writeNotFound(req, res)
      return
    }

    if (parsed.filename !== undefined) {
      const tarball = await service.resolveTarball(parsed.packageName, parsed.filename)
      if (tarball === undefined) {
        writeNotFound(req, res)
        return
      }
      await streamFile(req, res, {
        path: tarball.path,
        filename: tarball.filename,
        size: tarball.size,
        mtimeMs: tarball.mtimeMs,
        contentType: tarball.contentType,
        cacheControl: IMMUTABLE_CACHE,
      })
      return
    }

    req.resume()
    const origin = resolveRequestOrigin(req, options.configuredPublicOrigin, trustedProxies)
    const packument = service.getPackument(parsed.packageName, origin)
    if (packument === undefined) {
      res.writeHead(404, { 'x-content-type-options': 'nosniff' }).end()
      return
    }
    sendCachedJson(req, res, packument.body, packument.etag)
  }
}

function createMarketHandler(
  service: PluginMarketService,
  options: PluginMarketRouteOptions,
  trustedProxies: ReturnType<typeof createTrustedProxyMatcher>,
): WebRoute['handler'] {
  return async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      writeMethodNotAllowed(req, res)
      return
    }
    const pathname = rawPathname(req.url as string)
    const origin = resolveRequestOrigin(req, options.configuredPublicOrigin, trustedProxies)

    if (pathname === MARKET_PREFIX + '/index.json') {
      req.resume()
      const payload = service.buildMarketIndex(origin)
      sendCachedJson(req, res, payload.body, payload.etag)
      return
    }

    if (pathname === MARKET_PREFIX + '/skills.json') {
      req.resume()
      const payload = service.buildSkillsCatalog(origin)
      sendCachedJson(req, res, payload.body, payload.etag)
      return
    }

    const skillTarballMatch = /^\/plugin-market\/skills\/([0-9a-f]{64})\.tar\.gz$/u.exec(pathname)
    if (skillTarballMatch !== null) {
      const sha256 = skillTarballMatch[1] as string
      const file = await service.resolveSkillTarball(sha256)
      if (file === undefined) {
        writeNotFound(req, res)
        return
      }
      await streamFile(req, res, {
        path: file.path,
        filename: file.filename,
        size: file.size,
        mtimeMs: file.mtimeMs,
        contentType: file.contentType,
        cacheControl: IMMUTABLE_CACHE,
      })
      return
    }

    if (pathname.startsWith(MARKET_PREFIX + '/packages/')) {
      const rawSegments = pathname.slice((MARKET_PREFIX + '/packages/').length).split('/')
      const extracted = extractPackageAndTail(rawSegments)
      if (extracted === undefined || extracted.tail.length !== 2 || extracted.tail[1] !== 'detail.json') {
        writeNotFound(req, res)
        return
      }
      const version = decodeSegment(extracted.tail[0] as string)
      if (version === undefined || version === '') {
        writeNotFound(req, res)
        return
      }
      req.resume()
      const detail = await service.getPackageDetail(extracted.packageName, version, false)
      if (detail === undefined) {
        res.writeHead(404, { 'x-content-type-options': 'nosniff' }).end()
        return
      }
      sendCachedJson(req, res, detail.body, detail.etag)
      return
    }

    if (pathname.startsWith(MARKET_PREFIX + '/assets/')) {
      const rawSegments = pathname.slice((MARKET_PREFIX + '/assets/').length).split('/')
      const extracted = extractPackageAndTail(rawSegments)
      if (extracted === undefined || extracted.tail.length < 2) {
        writeNotFound(req, res)
        return
      }
      const version = decodeSegment(extracted.tail[0] as string)
      if (version === undefined || version === '') {
        writeNotFound(req, res)
        return
      }
      const decodedAssetParts: string[] = []
      for (const rawPart of extracted.tail.slice(1)) {
        const part = decodeSegment(rawPart)
        if (part === undefined || part === '' || part === '.' || part === '..' || part.includes('/') || part.includes('\\')) {
          writeNotFound(req, res)
          return
        }
        decodedAssetParts.push(part)
      }
      const asset = await service.resolveDetailAsset(extracted.packageName, version, decodedAssetParts.join('/'))
      if (asset === undefined) {
        writeNotFound(req, res)
        return
      }
      await sendSandboxedAsset(req, res, asset)
      return
    }

    writeNotFound(req, res)
  }
}

function createAdminPluginMarketHandler(
  auth: AuthService,
  service: PluginMarketService,
  maxJsonBodyBytes: number,
  audit: AdminAuditRecorder,
  options: PluginMarketRouteOptions,
  trustedProxies: ReturnType<typeof createTrustedProxyMatcher>,
): WebRoute['handler'] {
  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown> | undefined> => {
    const body = await readJsonObject(req, maxJsonBodyBytes)
    return body === undefined ? undefined : (body as Record<string, unknown>)
  }

  return async (req, res) => {
    const guard = authenticateAdminRequest(auth, req.headers.authorization)
    if (guard.kind !== 'authorized') {
      req.resume()
      await writeAuthResponse(res, serializeEnterpriseError(ADMIN_AUTH_ERROR_CODES[guard.kind]))
      return
    }
    const adminUserId = guard.userId
    const method = req.method ?? 'GET'
    const isMutation = method !== 'GET' && method !== 'HEAD'
    if (isMutation && req.headers.origin !== undefined) {
      const allowed = isAllowedSameOriginMutation(req.headers, isEncryptedSocket(req), options.configuredPublicOrigin, {
        remoteAddress: req.socket.remoteAddress,
        trustedProxies,
      })
      if (!allowed) {
        req.resume()
        await writeAuthResponse(res, serializeEnterpriseError('admin_required'))
        return
      }
    }

    const fullUrl = new URL(req.url as string, 'http://x')
    const rawPath = rawPathname(req.url as string)
    const rest = rawPath.slice(ADMIN_PREFIX.length)
    const rawSegments = rest.split('/').filter(segment => segment !== '')

    let response: Response
    if (rawSegments.length === 1 && rawSegments[0] === 'overview') {
      response = method === 'GET' ? Response.json(service.getOverview()) : methodNotAllowed('GET')
    } else if (rawSegments.length === 1 && rawSegments[0] === 'dependencies') {
      if (method !== 'GET') {
        response = methodNotAllowed('GET')
      } else {
        const q = fullUrl.searchParams.get('q') ?? undefined
        response = Response.json({ items: service.listAdminDependencies(q) })
      }
    } else if (rawSegments[0] === 'plugins') {
      if (rawSegments.length === 1) {
        response = method === 'GET'
          ? Response.json({ items: service.listAdminPlugins(parseListFilter(fullUrl.searchParams)) })
          : methodNotAllowed('GET')
      } else {
        const extracted = extractPackageAndTail(rawSegments.slice(1))
        if (extracted === undefined) {
          response = serializeEnterpriseError('not_found')
        } else if (extracted.tail.length === 0) {
          if (method !== 'PATCH') {
            response = methodNotAllowed('PATCH')
          } else {
            const body = await readJson(req)
            if (body === undefined) {
              recordAuditRejected(audit, adminUserId, 'plugin_market.plugin_update', extracted.packageName, 'invalid_request')
              response = serializeEnterpriseError('invalid_request')
            } else {
              const result = service.updatePlugin(extracted.packageName, body)
              if (!result.ok) {
                recordAuditRejected(audit, adminUserId, 'plugin_market.plugin_update', extracted.packageName, result.error)
                response = serviceFailure(result)
              } else {
                recordAuditOk(audit, adminUserId, 'plugin_market.plugin_update', extracted.packageName)
                response = Response.json(result.value)
              }
            }
          }
        } else if (extracted.tail.length === 2 && extracted.tail[0] === 'versions') {
          const version = decodeSegment(extracted.tail[1] as string)
          if (version === undefined) {
            response = serializeEnterpriseError('not_found')
          } else if (method !== 'PATCH') {
            response = methodNotAllowed('PATCH')
          } else {
            const body = await readJson(req)
            const targetId = extracted.packageName + '@' + version
            if (body === undefined) {
              recordAuditRejected(audit, adminUserId, 'plugin_market.version_update', targetId, 'invalid_request')
              response = serializeEnterpriseError('invalid_request')
            } else {
              const result = service.updatePluginVersion(extracted.packageName, version, body)
              if (!result.ok) {
                recordAuditRejected(audit, adminUserId, 'plugin_market.version_update', targetId, result.error)
                response = serviceFailure(result)
              } else {
                recordAuditOk(audit, adminUserId, 'plugin_market.version_update', targetId)
                response = Response.json(result.value)
              }
            }
          }
        } else {
          response = serializeEnterpriseError('not_found')
        }
      }
    } else if (rawSegments[0] === 'skills') {
      if (rawSegments.length === 1) {
        response = method === 'GET'
          ? Response.json({ items: service.listAdminSkills(parseListFilter(fullUrl.searchParams)) })
          : methodNotAllowed('GET')
      } else if (rawSegments.length === 2) {
        const skillName = decodeSegment(rawSegments[1] as string)
        if (skillName === undefined) {
          response = serializeEnterpriseError('not_found')
        } else if (method !== 'PATCH') {
          response = methodNotAllowed('PATCH')
        } else {
          const body = await readJson(req)
          if (body === undefined) {
            recordAuditRejected(audit, adminUserId, 'plugin_market.skill_update', skillName, 'invalid_request')
            response = serializeEnterpriseError('invalid_request')
          } else {
            const result = service.updateSkill(skillName, body)
            if (!result.ok) {
              recordAuditRejected(audit, adminUserId, 'plugin_market.skill_update', skillName, result.error)
              response = serviceFailure(result)
            } else {
              recordAuditOk(audit, adminUserId, 'plugin_market.skill_update', skillName)
              response = Response.json(result.value)
            }
          }
        }
      } else {
        response = serializeEnterpriseError('not_found')
      }
    } else if (rawSegments[0] === 'uploads') {
      if (rawSegments.length === 2 && rawSegments[1] === 'init') {
        if (method !== 'POST') {
          response = methodNotAllowed('POST')
        } else {
          const body = await readJson(req)
          if (body === undefined) {
            recordAuditRejected(audit, adminUserId, 'plugin_market.upload_init', '', 'invalid_request')
            response = serializeEnterpriseError('invalid_request')
          } else {
            const result = await service.initUpload(body, adminUserId)
            if (!result.ok) {
              recordAuditRejected(audit, adminUserId, 'plugin_market.upload_init', '', result.error)
              response = serviceFailure(result)
            } else {
              recordAuditOk(audit, adminUserId, 'plugin_market.upload_init', result.value.uploadId)
              response = Response.json(result.value, { status: 201 })
            }
          }
        }
      } else if (rawSegments.length === 2) {
        const uploadId = decodeSegment(rawSegments[1] as string)
        if (uploadId === undefined) {
          response = serializeEnterpriseError('not_found')
        } else if (method !== 'DELETE') {
          response = methodNotAllowed('DELETE')
        } else {
          const result = await service.cancelUpload(uploadId)
          if (!result.ok) {
            recordAuditRejected(audit, adminUserId, 'plugin_market.upload_cancel', uploadId, result.error)
            response = serviceFailure(result)
          } else {
            recordAuditOk(audit, adminUserId, 'plugin_market.upload_cancel', uploadId)
            response = Response.json(result.value)
          }
        }
      } else if (rawSegments.length === 4 && rawSegments[2] === 'chunks') {
        const uploadId = decodeSegment(rawSegments[1] as string)
        const chunkIndex = decodeSegment(rawSegments[3] as string)
        if (uploadId === undefined || chunkIndex === undefined) {
          response = serializeEnterpriseError('not_found')
        } else if (method !== 'PUT') {
          response = methodNotAllowed('PUT')
        } else {
          const result = await service.writeChunk(uploadId, chunkIndex, req as AsyncIterable<Buffer>)
          response = result.ok ? Response.json(result.value) : serviceFailure(result)
        }
      } else if (rawSegments.length === 3 && (rawSegments[2] === 'complete' || rawSegments[2] === 'commit')) {
        const uploadId = decodeSegment(rawSegments[1] as string)
        const isCommit = rawSegments[2] === 'commit'
        const action = isCommit ? 'plugin_market.upload_commit' : 'plugin_market.upload_complete'
        if (uploadId === undefined) {
          response = serializeEnterpriseError('not_found')
        } else if (method !== 'POST') {
          response = methodNotAllowed('POST')
        } else {
          const body = await readJson(req)
          if (body === undefined) {
            recordAuditRejected(audit, adminUserId, action, uploadId, 'invalid_request')
            response = serializeEnterpriseError('invalid_request')
          } else {
            try {
              const result = isCommit
                ? await service.commitUpload(uploadId, body)
                : await service.completeUpload(uploadId, body)
              if (!result.ok) {
                recordAuditRejected(audit, adminUserId, action, uploadId, result.error)
                response = serviceFailure(result)
              } else {
                const target = result.value.name + '@' + result.value.version
                recordAuditOk(audit, adminUserId, action, target)
                response = Response.json(result.value)
              }
            } catch (error) {
              options.logger?.warn?.('plugin-market admin route failed', { action, uploadId, adminUserId, error })
              recordAuditRejected(audit, adminUserId, action, uploadId, 'internal_error')
              response = serializeEnterpriseError('internal_error')
            }
          }
        }
      } else {
        response = serializeEnterpriseError('not_found')
      }
    } else {
      response = serializeEnterpriseError('not_found')
    }

    req.resume()
    await writeAuthResponse(res, response)
  }
}

/**
 * Create the public read-only `/npm/*`, `/plugin-market/*` routes and guarded `/admin/api/plugin-market/*` routes.
 * @param auth - Authentication service validating administrator bearer tokens.
 * @param service - Plugin market storage, registry, and upload service.
 * @param maxJsonBodyBytes - Maximum JSON body size for admin mutations.
 * @param audit - Audit recorder for administrative plugin market mutations.
 * @param options - Optional fallback public origin configuration.
 * @returns Web routes ready for registration on the enterprise listener.
 */
export function pluginMarketRoutes(
  auth: AuthService,
  service: PluginMarketService,
  maxJsonBodyBytes: number,
  audit: AdminAuditRecorder,
  options: PluginMarketRouteOptions = {},
): WebRoute[] {
  const trustedProxies = createTrustedProxyMatcher()
  return [
    { kind: 'prefix', path: '/npm', handler: createNpmHandler(service, options, trustedProxies) },
    { kind: 'prefix', path: MARKET_PREFIX, handler: createMarketHandler(service, options, trustedProxies) },
    {
      kind: 'prefix',
      path: ADMIN_PREFIX,
      handler: createAdminPluginMarketHandler(auth, service, maxJsonBodyBytes, audit, options, trustedProxies),
    },
  ]
}
