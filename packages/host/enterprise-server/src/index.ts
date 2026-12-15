/** SQLite-backed health, authentication, administrator shell, model discovery, and token maintenance for the enterprise server profile. */
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import { readUpstreamTimeoutMs } from './db/repository.ts'
import { ENTERPRISE_SERVER_SCHEMA_VERSION, openEnterpriseDb } from './db/schema.ts'
import {
  adminRoutes, auditLogsRoute, clientKeysRoute, modelsRoute, orgRoutes, overviewRoute, sessionsRoute, settingsRoute,
  usersRoute,
} from './http/admin-routes.ts'
import { createAdminStatic } from './http/admin-static.ts'
import { createChangePasswordHandler, createCompaniesHandler, createLoginHandler, createLogoutHandler, createRefreshHandler } from './http/auth-routes.ts'
import { gatewayRoutes } from './http/gateway-routes.ts'
import { hostedWebRoutes } from './http/hosted-web-routes.ts'
import { AdminAuditRecorder, AuditLogService } from './services/audit-log-service.ts'
import { AuthService } from './services/auth-service.ts'
import { ClientKeyService } from './services/client-key-service.ts'
import { HostedWebManager, type HostedWebConfig } from './services/hosted-web-manager.ts'
import { ModelAdminService } from './services/model-admin-service.ts'
import { OrgAdminService } from './services/org-admin-service.ts'
import { OverviewService } from './services/overview-service.ts'
import { ProxyService } from './services/proxy-service.ts'
import { SessionService } from './services/session-service.ts'
import { SettingsService } from './services/settings-service.ts'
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
  HostedInstanceHandle, HostedInstanceState, HostedSessionClaims, HostedUserProfile,
  HostedUserSeed, HostedUserWorkspace, HostedWebConfig, HostedWebLaunchContext,
  HostedWebLaunchedProcess, HostedWebLauncher,
} from './services/hosted-web-manager.ts'
export type { ClientKeyId, EnterpriseDbConfig, EnterpriseUserId } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { enterpriseServer: EnterpriseServer }
}

const DEFAULT_ADMIN_STATIC_DIR = fileURLToPath(new URL('../static/', import.meta.url))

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
  /** Optional per-user hosted `dsh web` workspace configuration. */
  hostedWeb?: HostedWebConfig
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

      const probe = db.prepare('SELECT 1')
      yield ctx.webServer.register({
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

      const now = config.clock ?? Date.now
      const auth = new AuthService(db, now)
      yield () => auth.close()
      yield ctx.webServer.register({
        kind: 'exact',
        path: '/auth/companies',
        handler: createCompaniesHandler(db),
      })
      yield ctx.webServer.register({
        kind: 'exact',
        path: '/auth/login',
        handler: createLoginHandler(auth, config.maxJsonBodyBytes),
      })
      yield ctx.webServer.register({
        kind: 'exact',
        path: '/auth/refresh',
        handler: createRefreshHandler(auth, config.maxJsonBodyBytes),
      })
      yield ctx.webServer.register({
        kind: 'exact',
        path: '/auth/logout',
        handler: createLogoutHandler(auth, config.maxJsonBodyBytes),
      })
      yield ctx.webServer.register({
        kind: 'exact',
        path: '/auth/change-password',
        handler: createChangePasswordHandler(auth, config.maxJsonBodyBytes),
      })

      const proxy = new ProxyService(db, () => readUpstreamTimeoutMs(db, config.upstreamTimeoutMs), ctx.logger)
      yield () => proxy.close()
      for (const route of gatewayRoutes(db, proxy, config.maxJsonBodyBytes, now, ctx.logger)) {
        yield ctx.webServer.register(route)
      }

      const audit = new AdminAuditRecorder(ctx.logger, new AuditLogService(db, now))
      const upstreamProbe = new UpstreamProbeService(db)
      const users = new UserAdminService(db, now)
      yield () => users.close()
      for (const route of adminRoutes(auth, config.maxJsonBodyBytes, audit)) yield ctx.webServer.register(route)
      for (const route of orgRoutes(auth, new OrgAdminService(db, now), config.maxJsonBodyBytes, audit)) {
        yield ctx.webServer.register(route)
      }
      yield ctx.webServer.register(usersRoute(auth, users, config.maxJsonBodyBytes, config.maxCsvBodyBytes, audit))
      yield ctx.webServer.register(modelsRoute(
        auth, new ModelAdminService(db, now, upstreamProbe), upstreamProbe, config.maxJsonBodyBytes, audit,
      ))
      yield ctx.webServer.register(clientKeysRoute(auth, new ClientKeyService(db, now), config.maxJsonBodyBytes, audit))
      yield ctx.webServer.register(settingsRoute(auth, new SettingsService(db), config.maxJsonBodyBytes, audit))
      yield ctx.webServer.register(overviewRoute(
        auth, new OverviewService(db, now, ENTERPRISE_SERVER_SCHEMA_VERSION),
      ))
      yield ctx.webServer.register(auditLogsRoute(auth, new AuditLogService(db, now)))
      yield ctx.webServer.register(sessionsRoute(auth, new SessionService(db, now), audit))

      const hostedWebConfig: HostedWebConfig = config.hostedWeb ?? {}
      if (hostedWebConfig.enabled !== false) {
        const hostedWeb = new HostedWebManager(db, hostedWebConfig, dirname(config.dbPath), now, ctx.logger)
        yield () => hostedWeb.close()
        const hostedRoutes = hostedWebRoutes(db, hostedWeb, config.maxJsonBodyBytes, now, ctx.logger)
        for (const route of hostedRoutes.httpRoutes) yield ctx.webServer.register(route)
        yield ctx.webServer.registerUpgrade(hostedRoutes.upgradeRoute)
        const reapIntervalMs = Math.min(60_000, Math.max(1_000, Math.floor(hostedWeb.idleTimeoutMs / 2)))
        yield ctx.interval(() => {
          void hostedWeb.reapIdleInstances().catch((error: unknown) => {
            ctx.logger.warn('Hosted web idle reaper failed', error)
          })
        }, reapIntervalMs)
      }

      const adminStatic = await createAdminStatic(config.adminStaticDir ?? DEFAULT_ADMIN_STATIC_DIR)
      yield ctx.webServer.registerFallback(adminStatic)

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
