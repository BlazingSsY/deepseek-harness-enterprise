/** SQLite-backed health, authentication, administrator shell, model discovery, and token maintenance for the enterprise server profile. */
import { randomBytes } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import { readUpstreamTimeoutMs } from './db/repository.ts'
import { ENTERPRISE_SERVER_SCHEMA_VERSION, openEnterpriseDb } from './db/schema.ts'
import {
  adminRoutes, auditLogsRoute, clientKeysRoute, modelsRoute, notificationsRoute, orgRoutes, overviewRoute, sessionsRoute,
  settingsRoute, tokenUsageRoutes, usersRoute,
} from './http/admin-routes.ts'
import { createAdminStatic } from './http/admin-static.ts'
import { createChangePasswordHandler, createCompaniesHandler, createLoginHandler, createLogoutHandler, createRefreshHandler } from './http/auth-routes.ts'
import { downloadRoutes } from './http/download-routes.ts'
import { gatewayRoutes, resolveGatewayMaxJsonBodyBytes } from './http/gateway-routes.ts'
import { hostedWebRoutes } from './http/hosted-web-routes.ts'
import { localLlmTunnelUpgradeRoute } from './http/local-llm-tunnel-routes.ts'
import { createClientNotificationsHandler } from './http/notification-routes.ts'
import { createPortalStatic } from './http/portal-static.ts'
import { pluginMarketRoutes } from './http/plugin-market-routes.ts'
import { updateRoutes } from './http/update-routes.ts'
import { AdminAuditRecorder, AuditLogService } from './services/audit-log-service.ts'
import { AuthService } from './services/auth-service.ts'
import { ClientKeyService } from './services/client-key-service.ts'
import { DownloadCatalog } from './services/download-catalog.ts'
import { HostedWebManager, type HostedWebConfig } from './services/hosted-web-manager.ts'
import { ModelAdminService } from './services/model-admin-service.ts'
import { NotificationAdminService } from './services/notification-service.ts'
import { OrgAdminService } from './services/org-admin-service.ts'
import { OverviewService } from './services/overview-service.ts'
import {
  PLUGIN_MARKET_MAX_CHUNK_BYTES, PLUGIN_MARKET_MAX_PACKAGE_BYTES, PLUGIN_MARKET_UPLOAD_TTL_MS,
  PluginMarketService,
} from './services/plugin-market-service.ts'
import { ProxyService } from './services/proxy-service.ts'
import {
  RELEASE_MAX_ARTIFACT_BYTES, RELEASE_MAX_CHUNK_BYTES, RELEASE_UPLOAD_TTL_MS, ReleaseService,
} from './services/release-service.ts'
import { SessionService } from './services/session-service.ts'
import { SettingsService } from './services/settings-service.ts'
import { TokenUsageService } from './services/token-usage-service.ts'
import { UpstreamProbeService } from './services/upstream-probe-service.ts'
import { UserAdminService } from './services/user-admin-service.ts'
import type { EnterpriseDbConfig } from './types.ts'

export { ENTERPRISE_SERVER_SCHEMA_VERSION, EnterpriseDbError, openEnterpriseDb } from './db/schema.ts'
export { serializeEnterpriseError } from './http/errors.ts'
export type { EnterpriseErrorBody, EnterpriseErrorCode, EnterpriseErrorDetails } from './http/errors.ts'
export {
  HostedWebManager, InvalidHostedUserIdError, WorkspaceCapacityError,
  assertSafeHostedUserId, buildIsolatedChildEnv, renderHostedWebPatchYaml,
} from './services/hosted-web-manager.ts'
export type {
  HostedInstanceHandle, HostedInstanceState, HostedLocalLlmBridgeEnv, HostedSessionClaims,
  HostedUserProfile, HostedUserSeed, HostedUserWorkspace, HostedWebConfig,
  HostedWebLaunchContext, HostedWebLaunchedProcess, HostedWebLauncher,
} from './services/hosted-web-manager.ts'
export { LocalLlmBridge } from './services/local-llm-bridge.ts'
export type { LocalLlmBridgeOptions } from './services/local-llm-bridge.ts'
export { LocalLlmTunnelRegistry, parseLocalLlmTunnelMessage } from './services/local-llm-tunnel.ts'
export type {
  LocalLlmDispatchRequest, LocalLlmDispatchResult, LocalLlmReqAbortMessage, LocalLlmReqBodyMessage,
  LocalLlmReqEndMessage, LocalLlmReqStartMessage, LocalLlmResChunkMessage, LocalLlmResEndMessage,
  LocalLlmResErrorMessage, LocalLlmResHeadMessage, LocalLlmResponseHandlers, LocalLlmTunnelConnection,
  LocalLlmTunnelMessage,
} from './services/local-llm-tunnel.ts'
export { WebSocketPeer, computeWebSocketAccept, WEBSOCKET_GUID } from './services/local-llm-ws.ts'
export type { WebSocketMessage, WebSocketPeerOptions } from './services/local-llm-ws.ts'
export { localLlmTunnelUpgradeRoute } from './http/local-llm-tunnel-routes.ts'
export type { LocalLlmTunnelRouteOptions } from './http/local-llm-tunnel-routes.ts'
export type { ClientKeyId, EnterpriseDbConfig, EnterpriseUserId, NotificationId } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { enterpriseServer: EnterpriseServer }
}

const DEFAULT_ADMIN_STATIC_DIR = fileURLToPath(new URL('../static/', import.meta.url))
const DEFAULT_PORTAL_STATIC_DIR = fileURLToPath(new URL('../portal-static/', import.meta.url))
const DEFAULT_DOWNLOADS_DIR = '/var/lib/dsh-enterprise/downloads'

type EnterpriseRouteRegistration = Parameters<Context['webServer']['register']>[0]
type EnterpriseUpgradeRegistration = Parameters<Context['webServer']['registerUpgrade']>[0]
type EnterpriseFallbackRegistration = Parameters<Context['webServer']['registerFallback']>[0]

/**
 * Register an enterprise HTTP route as anonymous at the webserver boundary so
 * enterprise handlers own authentication and return 401/403 instead of 503.
 */
function registerEnterpriseRoute(ctx: Context, route: EnterpriseRouteRegistration): () => void {
  return ctx.webServer.register({ ...route, auth: 'anonymous' })
}

/**
 * Register an enterprise WebSocket upgrade route as anonymous at the webserver
 * boundary so enterprise upgrade handlers enforce their own token/cookie auth.
 */
function registerEnterpriseUpgrade(ctx: Context, route: EnterpriseUpgradeRegistration): () => void {
  return ctx.webServer.registerUpgrade({ ...route, auth: 'anonymous' })
}

/**
 * Register the enterprise SPA fallback as anonymous at the webserver boundary.
 */
function registerEnterpriseFallback(ctx: Context, fallback: EnterpriseFallbackRegistration): () => void {
  return typeof fallback === 'function'
    ? ctx.webServer.registerFallback({ handler: fallback, auth: 'anonymous' })
    : ctx.webServer.registerFallback({ ...fallback, auth: 'anonymous' })
}

/** Enterprise listener resources and the limits used by its HTTP handlers. */
export interface Config extends EnterpriseDbConfig {
  /** Upstream request deadline in milliseconds. */
  upstreamTimeoutMs: number
  /** Maximum JSON request size in bytes. */
  maxJsonBodyBytes: number
  /** Maximum CSV upload size in bytes. */
  maxCsvBodyBytes: number
  /** Time between refresh-token cleanup runs in milliseconds. */
  cleanupIntervalMs: number
  /** Directory for the administrator's static files. */
  adminStaticDir?: string
  /** Directory holding the public portal homepage and its static assets. */
  portalStaticDir?: string
  /** Public client installer download center backed by a read-only directory. */
  downloads?: {
    /** Serve `/api/downloads` and `/downloads/*`. Default: true. */
    enabled?: boolean
    /** Read-only directory containing client installers. Default: `/var/lib/dsh-enterprise/downloads`. */
    dir?: string
    /** Optional override manifest filename inside `dir`. Default: `manifest.json`. */
    manifestFile?: string
  }
  /** Optional per-user hosted `dsh web` workspace configuration. */
  hostedWeb?: HostedWebConfig
  /** Optional writable client release artifact storage and upload limits. */
  releases?: {
    /** Writable artifact root. Defaults to a `releases` directory beside `dbPath`, or tmpdir for `:memory:`. */
    dir?: string
    /** Maximum accepted artifact size in bytes. Default: 1 GiB. */
    maxArtifactBytes?: number
    /** Maximum accepted single chunk size in bytes. Default: 16 MiB. */
    maxChunkBytes?: number
    /** Upload session lifetime in milliseconds. Default: 1 hour. */
    uploadTtlMs?: number
  }
  /** Optional enterprise plugin market, built-in read-only npm registry, and standalone skills store. */
  pluginMarket?: {
    /** Mount `/npm/*`, `/plugin-market/*`, and `/admin/api/plugin-market/*`. Default: true. */
    enabled?: boolean
    /** Writable plugin market storage root. Defaults to `plugin-market` beside `dbPath`, or tmpdir for `:memory:`. */
    dir?: string
    /** Optional air-gapped seed directory overriding `DSH_PLUGIN_SEED_DIR`. */
    seedDir?: string
    /** Optional fallback public origin used for generated registry and download URLs. */
    publicOrigin?: string
    /** Supported DSH kernel versions for advisory compatibility hints. */
    supportedKernels?: string[]
    /** Maximum accepted compressed package size in bytes. Default: 512 MiB. */
    maxPackageBytes?: number
    /** Maximum accepted single upload chunk size in bytes. Default: 16 MiB. */
    maxChunkBytes?: number
    /** Upload session lifetime in milliseconds. Default: 1 hour. */
    uploadTtlMs?: number
  }
  /** Clock returning Unix milliseconds. Defaults to the system clock. */
  clock?: () => number
}

/** Owns one database connection, its enterprise HTTP routes, and its refresh-token cleanup timer. */
export default class EnterpriseServer extends Service {
  static inject = ['webServer', 'timer']
  static Config: z<Config> = z.object({
    dbPath: z.string().min(1).required(),
    bootstrapAdminUsername: z.string().min(1).default('admin'),
    bootstrapAdminPassword: z.string().role('secret'),
    upstreamTimeoutMs: z.natural().min(1).max(2_147_483_647).default(30_000),
    maxJsonBodyBytes: z.natural().min(1).default(2_097_152),
    maxCsvBodyBytes: z.natural().min(1).default(10_485_760),
    cleanupIntervalMs: z.natural().min(1).max(2_147_483_647).default(3_600_000),
    adminStaticDir: z.string().default(DEFAULT_ADMIN_STATIC_DIR),
    portalStaticDir: z.string().default(DEFAULT_PORTAL_STATIC_DIR),
    downloads: z.object({
      enabled: z.boolean().default(true),
      dir: z.string().default(DEFAULT_DOWNLOADS_DIR),
      manifestFile: z.string().default('manifest.json'),
    }),
    hostedWeb: z.object({
      enabled: z.boolean().default(true),
      dataDir: z.string(),
      maxInstances: z.natural().min(1),
      idleTimeoutMs: z.natural().min(1),
      startupTimeoutMs: z.natural().min(1),
      sessionTtlSeconds: z.natural().min(1),
      gatewayBaseUrl: z.string(),
      clientKey: z.string(),
      dshBinPath: z.string(),
      extraCaCerts: z.string(),
      sessionSecret: z.string(),
      launcher: z.function(),
      stopGraceMs: z.natural().min(1),
    }),
    releases: z.object({
      dir: z.string().min(1),
      maxArtifactBytes: z.natural().min(1).default(RELEASE_MAX_ARTIFACT_BYTES),
      maxChunkBytes: z.natural().min(1).default(RELEASE_MAX_CHUNK_BYTES),
      uploadTtlMs: z.natural().min(1).default(RELEASE_UPLOAD_TTL_MS),
    }),
    pluginMarket: z.object({
      enabled: z.boolean().default(true),
      dir: z.string().min(1),
      seedDir: z.string().min(1),
      publicOrigin: z.string().min(1),
      supportedKernels: z.array(z.string().min(1)),
      maxPackageBytes: z.natural().min(1).default(PLUGIN_MARKET_MAX_PACKAGE_BYTES),
      maxChunkBytes: z.natural().min(1).default(PLUGIN_MARKET_MAX_CHUNK_BYTES),
      uploadTtlMs: z.natural().min(1).default(PLUGIN_MARKET_UPLOAD_TTL_MS),
    }),
    clock: z.function(),
  })

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'enterpriseServer')
  }

  async [Service.init](): Promise<void> {
    const { ctx, config } = this
    if (ctx.webServer.protocol === 'http:' && !isLoopbackHost(ctx.webServer.host)) {
      throw new Error('Enterprise HTTP requires a loopback bind behind the TLS reverse proxy. Configure native TLS for a network listener.')
    }

    await ctx.effect(async function* () {
      const db = await openEnterpriseDb(config)
      yield () => { db.close() }

      const now = config.clock ?? Date.now
      const releasesConfig = config.releases as {
        readonly dir?: string
        readonly maxArtifactBytes: number
        readonly maxChunkBytes: number
        readonly uploadTtlMs: number
      }
      const configuredReleasesDir = releasesConfig.dir
      const autoReleasesDir = configuredReleasesDir === undefined && config.dbPath === ':memory:'
      const releasesDir = configuredReleasesDir
        ?? (autoReleasesDir
          ? join(tmpdir(), 'dsh-enterprise-releases-' + randomBytes(16).toString('hex'))
          : join(dirname(resolve(config.dbPath)), 'releases'))
      await mkdir(releasesDir, { recursive: true, mode: 0o700 })
      if (autoReleasesDir) yield () => rm(releasesDir, { recursive: true, force: true })
      const auth = new AuthService(db, now)
      yield () => auth.close()
      yield registerEnterpriseRoute(ctx, {
        kind: 'exact',
        path: '/auth/companies',
        handler: createCompaniesHandler(db),
      })
      yield registerEnterpriseRoute(ctx, {
        kind: 'exact',
        path: '/auth/login',
        handler: createLoginHandler(auth, config.maxJsonBodyBytes),
      })
      yield registerEnterpriseRoute(ctx, {
        kind: 'exact',
        path: '/auth/refresh',
        handler: createRefreshHandler(auth, config.maxJsonBodyBytes),
      })
      yield registerEnterpriseRoute(ctx, {
        kind: 'exact',
        path: '/auth/logout',
        handler: createLogoutHandler(auth, config.maxJsonBodyBytes),
      })
      yield registerEnterpriseRoute(ctx, {
        kind: 'exact',
        path: '/auth/change-password',
        handler: createChangePasswordHandler(auth, config.maxJsonBodyBytes),
      })
      yield registerEnterpriseRoute(ctx, {
        kind: 'exact',
        path: '/auth/notifications',
        handler: createClientNotificationsHandler(db, now),
      })

      const proxy = new ProxyService(db, () => readUpstreamTimeoutMs(db, config.upstreamTimeoutMs), ctx.logger, now)
      yield () => proxy.close()
      for (const route of gatewayRoutes(db, proxy, resolveGatewayMaxJsonBodyBytes(config.maxJsonBodyBytes), now, ctx.logger)) {
        yield registerEnterpriseRoute(ctx, route)
      }

      const audit = new AdminAuditRecorder(ctx.logger, new AuditLogService(db, now))
      const releaseService = new ReleaseService(db, {
        dir: releasesDir,
        maxArtifactBytes: releasesConfig.maxArtifactBytes,
        maxChunkBytes: releasesConfig.maxChunkBytes,
        uploadTtlMs: releasesConfig.uploadTtlMs,
      }, now)
      for (const route of updateRoutes(db, auth, releaseService, config.maxJsonBodyBytes, audit, now)) {
        yield registerEnterpriseRoute(ctx, route)
      }
      const upstreamProbe = new UpstreamProbeService(db)
      const users = new UserAdminService(db, now)
      yield () => users.close()
      for (const route of adminRoutes(auth, config.maxJsonBodyBytes, audit)) yield registerEnterpriseRoute(ctx, route)
      for (const route of orgRoutes(auth, new OrgAdminService(db, now), config.maxJsonBodyBytes, audit)) {
        yield registerEnterpriseRoute(ctx, route)
      }
      yield registerEnterpriseRoute(ctx, usersRoute(auth, users, config.maxJsonBodyBytes, config.maxCsvBodyBytes, audit))
      yield registerEnterpriseRoute(ctx, modelsRoute(
        auth, new ModelAdminService(db, now, upstreamProbe), upstreamProbe, config.maxJsonBodyBytes, audit,
      ))
      yield registerEnterpriseRoute(ctx, clientKeysRoute(auth, new ClientKeyService(db, now), config.maxJsonBodyBytes, audit))
      yield registerEnterpriseRoute(ctx, settingsRoute(auth, new SettingsService(db), config.maxJsonBodyBytes, audit))
      yield registerEnterpriseRoute(ctx, overviewRoute(
        auth, new OverviewService(db, now, ENTERPRISE_SERVER_SCHEMA_VERSION),
      ))
      yield registerEnterpriseRoute(ctx, auditLogsRoute(auth, new AuditLogService(db, now)))
      yield registerEnterpriseRoute(ctx, sessionsRoute(auth, new SessionService(db, now), audit))
      yield registerEnterpriseRoute(ctx, notificationsRoute(
        auth, new NotificationAdminService(db, now), config.maxJsonBodyBytes, audit,
      ))
      for (const route of tokenUsageRoutes(auth, new TokenUsageService(db, now))) {
        yield registerEnterpriseRoute(ctx, route)
      }

      const hostedWebConfig: HostedWebConfig = config.hostedWeb ?? {}
      if (hostedWebConfig.enabled !== false) {
        const hostedWeb = new HostedWebManager(db, hostedWebConfig, dirname(config.dbPath), now, ctx.logger)
        yield () => hostedWeb.close()
        const hostedRoutes = hostedWebRoutes(db, hostedWeb, config.maxJsonBodyBytes, now, ctx.logger)
        for (const route of hostedRoutes.httpRoutes) yield registerEnterpriseRoute(ctx, route)
        yield registerEnterpriseUpgrade(ctx, hostedRoutes.upgradeRoute)
        yield registerEnterpriseUpgrade(ctx, localLlmTunnelUpgradeRoute(
          db, hostedWeb, hostedWeb.localLlmTunnelRegistry, ctx.logger, { clock: now },
        ))
        const reapIntervalMs = Math.min(60_000, Math.max(1_000, Math.floor(hostedWeb.idleTimeoutMs / 2)))
        yield ctx.interval(() => {
          void hostedWeb.reapIdleInstances().catch((error: unknown) => {
            ctx.logger.warn('Hosted web idle reaper failed', error)
          })
        }, reapIntervalMs)
      }

      const portal = await createPortalStatic(config.portalStaticDir ?? DEFAULT_PORTAL_STATIC_DIR)
      yield registerEnterpriseRoute(ctx, { kind: 'exact', path: '/', handler: portal.index })
      yield registerEnterpriseRoute(ctx, { kind: 'exact', path: '/ecosystem', handler: portal.index })
      yield registerEnterpriseRoute(ctx, { kind: 'exact', path: '/ecosystem/', handler: portal.index })
      yield registerEnterpriseRoute(ctx, { kind: 'prefix', path: '/portal-assets', handler: portal.assets })

      if (config.downloads?.enabled !== false) {
        const catalog = new DownloadCatalog(config.downloads?.dir ?? DEFAULT_DOWNLOADS_DIR, {
          manifestFile: config.downloads?.manifestFile ?? 'manifest.json',
          logger: ctx.logger,
        })
        yield () => catalog.close()
        for (const route of downloadRoutes(catalog)) yield registerEnterpriseRoute(ctx, route)
      }

      if (config.pluginMarket?.enabled !== false) {
        const pmConfig = config.pluginMarket ?? {}
        const autoPmDir = pmConfig.dir === undefined && config.dbPath === ':memory:'
        const pmDir = pmConfig.dir
          ?? (autoPmDir
            ? join(tmpdir(), 'dsh-enterprise-plugin-market-' + randomBytes(16).toString('hex'))
            : join(dirname(resolve(config.dbPath)), 'plugin-market'))
        await mkdir(pmDir, { recursive: true, mode: 0o700 })
        if (autoPmDir) yield () => rm(pmDir, { recursive: true, force: true })
        const resolvedPublicOrigin = pmConfig.publicOrigin ?? hostedWebConfig.gatewayBaseUrl
        const pluginMarket = new PluginMarketService(db, {
          dir: pmDir,
          ...(pmConfig.seedDir === undefined ? {} : { seedDir: pmConfig.seedDir }),
          ...(resolvedPublicOrigin === undefined ? {} : { publicOrigin: resolvedPublicOrigin }),
          ...(pmConfig.supportedKernels === undefined ? {} : { supportedKernels: pmConfig.supportedKernels }),
          maxPackageBytes: pmConfig.maxPackageBytes ?? PLUGIN_MARKET_MAX_PACKAGE_BYTES,
          maxChunkBytes: pmConfig.maxChunkBytes ?? PLUGIN_MARKET_MAX_CHUNK_BYTES,
          uploadTtlMs: pmConfig.uploadTtlMs ?? PLUGIN_MARKET_UPLOAD_TTL_MS,
        }, now, ctx.logger)
        try {
          await pluginMarket.syncSeedOnStartup()
        } catch (error: unknown) {
          ctx.logger.warn('Plugin market seed sync failed during startup', error)
        }
        for (const route of pluginMarketRoutes(auth, pluginMarket, config.maxJsonBodyBytes, audit, {
          ...(resolvedPublicOrigin === undefined ? {} : { configuredPublicOrigin: resolvedPublicOrigin }),
          logger: ctx.logger,
        })) {
          yield registerEnterpriseRoute(ctx, route)
        }
        const uploadCleanupIntervalMs = Math.min(600_000, Math.max(1_000, config.cleanupIntervalMs))
        yield ctx.interval(() => {
          void pluginMarket.cleanupExpiredUploads().catch((error: unknown) => {
            ctx.logger.warn('Plugin market upload cleanup failed', error)
          })
        }, uploadCleanupIntervalMs)
      }

      const adminStatic = await createAdminStatic(config.adminStaticDir ?? DEFAULT_ADMIN_STATIC_DIR)
      yield registerEnterpriseFallback(ctx, adminStatic)

      // Publish readiness only after all routes and the SPA fallback are mounted.
      const probe = db.prepare('SELECT 1')
      yield registerEnterpriseRoute(ctx, {
        kind: 'exact',
        path: '/healthz',
        resource: () => {
          try {
            probe.get()
            return Promise.resolve(Response.json({ ok: true }))
          } catch {
            return Promise.resolve(Response.json({ ok: false }, { status: 503 }))
          }
        },
      })

      const cleanup = (): void => {
        try {
          const cutoff = now() - 7 * 24 * 60 * 60 * 1000
          db.prepare(`
            DELETE FROM refresh_tokens
            WHERE revoked_at < ?
               OR last_used_at < ? - 1000 * (
                 SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'refresh_ttl_seconds'
               )
          `).run(cutoff, cutoff)
        } catch (error) {
          ctx.logger.warn('Enterprise refresh-token cleanup failed', error)
        }
      }
      cleanup()
      yield ctx.interval(cleanup, config.cleanupIntervalMs)
    }, 'enterpriseServer.database')
  }
}
