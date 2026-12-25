/** Verify login transport errors and the SQLite lifetime during auth drain. */
import { randomBytes } from 'node:crypto'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, describe, expect, it, onTestFinished, vi } from 'vitest'
import { openEnterpriseDb } from '../src/db/schema.ts'
import {
  createAdminLogoutHandler, createAdminRefreshHandler, createChangePasswordHandler, createCompaniesHandler, createLoginHandler,
  createLogoutHandler, createRefreshHandler, createTrustedProxyMatcher, extractClientIp, normalizeIp,
  writeAuthResponse, type TrustedProxyMatcher,
} from '../src/http/auth-routes.ts'
import { serializeEnterpriseError } from '../src/http/errors.ts'
import { AdminAuditRecorder, AuditLogService } from '../src/services/audit-log-service.ts'
import { AuthService, type AuthRateLimitConfig } from '../src/services/auth-service.ts'
import type { EnterpriseUserId } from '../src/types.ts'

const START = 1_763_600_000_000

async function routeFixture(
  now: () => number = Date.now, config?: AuthRateLimitConfig, trustedProxies?: TrustedProxyMatcher, maxBytes = 1024,
) {
  const ctx = new Context()
  const adminPassword = randomBytes(24).toString('base64url')
  const db = await openEnterpriseDb({
    dbPath: ':memory:',
    bootstrapAdminUsername: 'admin',
    bootstrapAdminPassword: adminPassword,
  })
  db.exec('UPDATE users SET must_change_password = 0')
  const auth = new AuthService(db, now, config)
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await auth.close()
      if (db.isOpen) db.close()
    }
  })

  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const routes = [
    ctx.webServer.register({
      kind: 'exact',
      path: '/auth/login',
      auth: 'anonymous',
      handler: createLoginHandler(auth, maxBytes, 'client', undefined, trustedProxies),
    }),
    ctx.webServer.register({
      kind: 'exact',
      path: '/admin/api/login',
      auth: 'anonymous',
      handler: createLoginHandler(auth, maxBytes, 'admin', undefined, trustedProxies),
    }),
    ctx.webServer.register({
      kind: 'exact',
      path: '/auth/change-password',
      auth: 'anonymous',
      handler: createChangePasswordHandler(auth, maxBytes, 'client', undefined, trustedProxies),
    }),
    ctx.webServer.register({
      kind: 'exact',
      path: '/admin/api/change-password',
      auth: 'anonymous',
      handler: createChangePasswordHandler(auth, maxBytes, 'admin', undefined, trustedProxies),
    }),
  ]
  onTestFinished(() => { for (const unregister of routes) unregister() })
  const origin = ctx.webServer.getOrigin()
  const url = origin + '/auth/login'

  function postTo(targetUrl: string, body: object, headers: Record<string, string> = {}) {
    return fetch(targetUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  }

  return {
    auth,
    db,
    origin,
    url,
    adminPassword,
    login() {
      return fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: randomBytes(24).toString('base64url') }),
      })
    },
    post(body: object, headers: Record<string, string> = {}) {
      return postTo(url, body, headers)
    },
    postTo,
  }
}

function postUnknownLogin(fixture: Awaited<ReturnType<typeof routeFixture>>, ip: string): Promise<Response> {
  return fixture.post({ username: 'nobody', password: 'wrong-password' }, { 'x-real-ip': ip })
}

function insertMemberUser(db: DatabaseSync, username: string, suffix: string): void {
  db.prepare(`INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department,
    password_hash, role, status, must_change_password, created_at, updated_at)
    SELECT ?, ?, ?, ?, company_id, company, department_id, department,
    password_hash, 'user', 'active', 0, 1763600000000, 1763600000000 FROM users WHERE username = 'admin'`)
    .run('usr_' + suffix.repeat(32), username, username, username)
}

async function adminAccessToken(fixture: Awaited<ReturnType<typeof routeFixture>>): Promise<string> {
  const login = await fixture.auth.login('admin', fixture.adminPassword, 'admin')
  assert(login.kind === 'success')
  assert('accessToken' in login.body)
  return login.body.accessToken
}

async function adminSessionFixture() {
  const ctx = new Context()
  const adminPassword = randomBytes(24).toString('base64url')
  const db = await openEnterpriseDb({
    dbPath: ':memory:',
    bootstrapAdminUsername: 'admin',
    bootstrapAdminPassword: adminPassword,
  })
  db.exec('UPDATE users SET must_change_password = 0')
  const auth = new AuthService(db, () => START)
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await auth.close()
      if (db.isOpen) db.close()
    }
  })
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const unregisterRefresh = ctx.webServer.register({
    kind: 'exact',
    path: '/admin/api/auth/refresh',
    auth: 'anonymous',
    handler: createAdminRefreshHandler(auth),
  })
  const unregisterLogout = ctx.webServer.register({
    kind: 'exact',
    path: '/admin/api/auth/logout',
    auth: 'anonymous',
    handler: createAdminLogoutHandler(auth),
  })
  onTestFinished(() => {
    unregisterRefresh()
    unregisterLogout()
  })
  const origin = ctx.webServer.getOrigin()
  return {
    auth,
    adminPassword,
    origin,
    async token(): Promise<string> {
      const result = await auth.login('admin', adminPassword, 'admin')
      assert(result.kind === 'success')
      assert('accessToken' in result.body)
      return result.body.accessToken
    },
    post(path: string, token?: string, body?: string) {
      const headers = new Headers()
      if (token !== undefined) headers.set('authorization', 'Bearer ' + token)
      if (body !== undefined) headers.set('content-type', 'application/json; charset=utf-8')
      return fetch(origin + path, {
        method: 'POST',
        headers,
        ...(body === undefined ? {} : { body }),
      })
    },
  }
}

describe('enterprise login transport', () => {
  it('returns a safe 405 envelope and Allow header for an unsupported method', async () => {
    const { url } = await routeFixture()
    const response = await fetch(url, { method: 'PUT' })

    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('POST')
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({
      error: { code: 'method_not_allowed', message: '不支持此请求方法' },
    })
  })

  it('drains admitted login writes before closing SQLite and rejects later login with a safe 503 envelope', async () => {
    const admitted = Promise.withResolvers<undefined>()
    const fixture = await routeFixture(() => {
      admitted.resolve(undefined)
      return 1_763_600_000_000
    })
    const pending = fixture.login()
    await admitted.promise

    const drain = fixture.auth.close().then(() => {
      expect(fixture.db.prepare("SELECT failed_attempts FROM users WHERE username = 'admin'").get())
        .toEqual({ failed_attempts: 0 })
      fixture.db.close()
    })
    const [accepted, rejected] = await Promise.all([pending, fixture.login(), drain])

    expect(accepted.status).toBe(401)
    expect(await accepted.json()).toEqual({
      error: { code: 'invalid_credentials', message: '账号名或密码错误' },
    })
    expect(rejected.status).toBe(503)
    expect(rejected.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(rejected.headers.get('cache-control')).toBe('no-store')
    expect(await rejected.json()).toEqual({
      error: { code: 'service_unavailable', message: '服务暂时不可用' },
    })
  })

  it('T5 gates X-Real-IP behind trusted proxy peers and validates IPv4/IPv6 literals and CIDRs', () => {
    const make = (value?: string | string[], remoteAddress?: string): IncomingMessage => {
      const request = new IncomingMessage(new Socket())
      if (remoteAddress !== undefined) {
        Object.defineProperty(request.socket, 'remoteAddress', { value: remoteAddress, configurable: true })
      }
      if (value !== undefined) request.headers['x-real-ip'] = value
      return request
    }
    expect(normalizeIp(' 10.20.30.40 ')).toBe('10.20.30.40')
    expect(normalizeIp('::ffff:127.0.0.1')).toBe('127.0.0.1')
    expect(normalizeIp('::ffff:127.0.0.1%eth0')).toBe('127.0.0.1')
    expect(normalizeIp('fe80::1%eth0')).toBe('fe80::1')
    expect(normalizeIp('::ffff:7f00:1')).toBe('::ffff:7f00:1')
    expect(normalizeIp('')).toBeUndefined()
    expect(normalizeIp('a'.repeat(65))).toBeUndefined()
    expect(normalizeIp('not-an-ip')).toBeUndefined()

    expect(extractClientIp(make('10.20.30.40', '203.0.113.5'))).toBe('203.0.113.5')
    expect(extractClientIp(make('10.20.30.40'))).toBe('unknown')
    expect(extractClientIp(make(' 10.20.30.40 ', '127.0.0.1'))).toBe('10.20.30.40')
    expect(extractClientIp(make('::ffff:10.20.30.41', '::ffff:127.0.0.1'))).toBe('10.20.30.41')
    expect(extractClientIp(make('::ffff:10.20.30.41', '::1'))).toBe('10.20.30.41')
    expect(extractClientIp(make('bad', '127.0.0.1'))).toBe('127.0.0.1')
    expect(extractClientIp(make(['10.0.0.1', '10.0.0.2'], '127.0.0.1'))).toBe('127.0.0.1')
    expect(extractClientIp(make('', '127.0.0.1'))).toBe('127.0.0.1')

    vi.stubEnv('DSH_TRUSTED_PROXY_IPS', '172.18.0.0/16,10.0.0.5,fd00::/8,::1/128,,bad,10.0.0.0/x,10.0.0.0/-1,10.0.0.0/33,::1/129,172.30.0.10/,10.0.0.0/')
    onTestFinished(() => { vi.unstubAllEnvs() })
    const matcher = createTrustedProxyMatcher()
    expect(matcher.isTrusted('172.18.4.5')).toBe(true)
    expect(matcher.isTrusted('172.19.0.1')).toBe(false)
    expect(matcher.isTrusted('10.0.0.5')).toBe(true)
    expect(matcher.isTrusted('10.0.0.6')).toBe(false)
    expect(matcher.isTrusted('fd00::1234')).toBe(true)
    expect(matcher.isTrusted('2001:db8::1')).toBe(false)
    expect(matcher.isTrusted('127.0.0.2')).toBe(true)
    expect(matcher.isTrusted('::1')).toBe(true)
    expect(matcher.isTrusted('bad')).toBe(false)
    expect(extractClientIp(make('10.20.30.40', '172.18.1.2'))).toBe('10.20.30.40')
    expect(extractClientIp(make('10.20.30.40', '203.0.113.5'))).toBe('203.0.113.5')
    const explicit = createTrustedProxyMatcher('10.1.0.0/16')
    expect(explicit.isTrusted('10.1.2.3')).toBe(true)
    expect(explicit.isTrusted('10.2.0.1')).toBe(false)
    expect(extractClientIp(make('10.20.30.40', '10.1.9.9'), explicit)).toBe('10.20.30.40')
    expect(createTrustedProxyMatcher(undefined).isTrusted('127.0.0.1')).toBe(true)
    expect(createTrustedProxyMatcher('172.30.0.10/').isTrusted('203.0.113.5')).toBe(false)
    expect(createTrustedProxyMatcher('172.30.0.10/').isTrusted('172.30.0.10')).toBe(false)
  })

  it('T5 honors an injected trusted-proxy matcher in the login handler', async () => {
    const fixture = await routeFixture(() => START, { maxAttemptsPerIp: 2 }, { isTrusted: () => false })
    const body = { username: 'admin', password: 'wrong-password' }
    expect((await fixture.post(body, { 'x-real-ip': '10.0.0.1' })).status).toBe(401)
    expect((await fixture.post(body, { 'x-real-ip': '10.0.0.1' })).status).toBe(401)
    const limited = await fixture.post(body, { 'x-real-ip': '10.0.0.2' })
    expect(limited.status).toBe(429)
  })

  it('T6 bounds IP rate-limit buckets with periodic sweeps and LRU eviction', async () => {
    let now = START
    const fixture = await routeFixture(() => now, { ipWindowMs: 60_000, maxAttemptsPerIp: 1, maxTrackedIps: 2 })
    expect((await postUnknownLogin(fixture, '10.0.0.1')).status).toBe(401)
    expect((await postUnknownLogin(fixture, '10.0.0.2')).status).toBe(401)
    expect((await postUnknownLogin(fixture, '10.0.0.3')).status).toBe(401)
    expect((await postUnknownLogin(fixture, '10.0.0.2')).status).toBe(429)
    expect((await postUnknownLogin(fixture, '10.0.0.1')).status).toBe(401)
    now += 30_000
    expect((await postUnknownLogin(fixture, '10.0.0.4')).status).toBe(401)
    now += 40_000
    expect((await postUnknownLogin(fixture, '10.0.0.5')).status).toBe(401)
  })

  it('T6 rate-limits cross-IP failures for untrusted and unknown IPs while honoring trusted office IPs and TTL', async () => {
    let now = START
    const fixture = await routeFixture(() => now, {
      adminGlobalFailureWindowMs: 10_000, adminGlobalFailureThreshold: 2, maxTrackedIps: 10, refreshReplayGraceMs: 10,
    })
    const wrong = 'wrong-password'
    expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.9.1.1')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.9.1.2')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.9.2.1'))
      .toEqual({ kind: 'too_many_requests', retryAfterSeconds: 10 })
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'admin')).toEqual({ kind: 'too_many_requests', retryAfterSeconds: 10 })
    now += 10_001
    const trustedLogin = await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.9.0.1')
    assert(trustedLogin.kind === 'success')
    expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.9.1.3')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.9.1.4')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.9.2.2'))
      .toEqual({ kind: 'too_many_requests', retryAfterSeconds: 10 })
    expect((await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.9.0.1'))).toMatchObject({ kind: 'success' })
    now += 30 * 24 * 60 * 60 * 1000 + 1_000
    expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.9.1.5')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.9.1.6')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.9.0.1'))
      .toEqual({ kind: 'too_many_requests', retryAfterSeconds: 10 })

    const clientFixture = await routeFixture(() => START, { adminGlobalFailureThreshold: 2 })
    assert((await clientFixture.auth.login('admin', clientFixture.adminPassword, 'client', undefined, '10.9.3.0')).kind === 'success')
    expect(await clientFixture.auth.login('admin', wrong, 'client', undefined, '10.9.3.1')).toEqual({ kind: 'invalid_credentials' })
    expect(await clientFixture.auth.login('admin', wrong, 'client', undefined, '10.9.3.2')).toEqual({ kind: 'invalid_credentials' })
    expect(await clientFixture.auth.login('admin', clientFixture.adminPassword, 'client', undefined, '10.9.3.3'))
      .toEqual({ kind: 'invalid_credentials' })
    expect(await clientFixture.auth.login('admin', clientFixture.adminPassword, 'client', undefined, '10.9.3.0'))
      .toMatchObject({ kind: 'success' })
    expect(await clientFixture.auth.login('admin', clientFixture.adminPassword, 'admin', undefined, '10.9.3.0'))
      .toMatchObject({ kind: 'success' })
    expect(await clientFixture.auth.login('admin', clientFixture.adminPassword, 'admin', undefined, '10.9.3.4'))
      .toEqual({ kind: 'too_many_requests', retryAfterSeconds: 900 })
  })

  it('does not record global failures for trusted administrator IPs and keeps client throttling opaque', async () => {
    const fixture = await routeFixture(() => START, { adminGlobalFailureThreshold: 2 })
    const wrong = 'wrong-password'
    assert((await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.13.0.1')).kind === 'success')
    // A wrong credential from a remembered office IP does not advance the global failure counter.
    expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.13.0.1')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.13.1.1')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.13.1.2'))
      .toMatchObject({ kind: 'success' })
    // One more untrusted failure reaches the threshold and blocks untrusted client admin logins with 401.
    expect(await fixture.auth.login('admin', wrong, 'client', undefined, '10.13.1.3')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'client', undefined, '10.13.1.4'))
      .toEqual({ kind: 'invalid_credentials' })
  })

  it('N-B1 equalizes admin client login lockout sequences against member and unknown accounts', async () => {
    const fixture = await routeFixture(() => START)
    insertMemberUser(fixture.db, 'member', 'b')
    const wrong = 'wrong-password'
    const officeIp = '10.20.0.1'
    const officeLogin = await fixture.postTo(fixture.origin + '/admin/api/login', {
      username: 'admin', password: fixture.adminPassword,
    }, { 'x-real-ip': officeIp })
    expect(officeLogin.status).toBe(200)
    for (const ip of ['10.20.1.1', '10.20.1.2', '10.20.1.3']) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const response = await fixture.postTo(fixture.origin + '/admin/api/login', {
          username: 'admin', password: wrong,
        }, { 'x-real-ip': ip })
        expect(response.status).toBe(401)
      }
    }
    const attempts = [
      { username: 'admin', password: wrong, ip: '10.20.2.1' },
      { username: 'admin', password: fixture.adminPassword, ip: '10.20.2.2' },
      { username: 'member', password: wrong, ip: '10.20.2.3' },
      { username: 'ghost', password: wrong, ip: '10.20.2.4' },
    ]
    const statuses: number[][] = []
    const retryAfterSeconds: unknown[] = []
    for (const attempt of attempts) {
      const sequence: number[] = []
      for (let index = 0; index < 6; index++) {
        const response = await fixture.postTo(fixture.origin + '/auth/login', {
          username: attempt.username, password: attempt.password,
        }, { 'x-real-ip': attempt.ip })
        sequence.push(response.status)
        if (index === 5) {
          retryAfterSeconds.push((await response.json() as { error?: { retryAfterSeconds?: number } }).error?.retryAfterSeconds)
        }
      }
      statuses.push(sequence)
    }
    expect(statuses).toEqual([
      [401, 401, 401, 401, 401, 423],
      [401, 401, 401, 401, 401, 423],
      [401, 401, 401, 401, 401, 423],
      [401, 401, 401, 401, 401, 423],
    ])
    expect(retryAfterSeconds).toEqual([900, 900, 900, 900])
    const trusted = await fixture.postTo(fixture.origin + '/auth/login', {
      username: 'admin', password: fixture.adminPassword,
    }, { 'x-real-ip': officeIp })
    expect(trusted.status).toBe(200)
  })

  it('N-B1 records cross-IP client login failures uniformly for admin, member, and unknown accounts', async () => {
    const fixture = await routeFixture(() => START)
    insertMemberUser(fixture.db, 'member', 'c')
    const wrong = 'wrong-password'
    const companyId = fixture.db.prepare("SELECT company_id AS id FROM users WHERE username = 'member'").get()?.['id']
    assert(typeof companyId === 'string')
    for (const [index, username] of ['admin', 'member', 'ghost'].entries()) {
      for (let ipIndex = 1; ipIndex <= 4; ipIndex++) {
        for (let attempt = 0; attempt < 4; attempt++) {
          const response = await fixture.postTo(fixture.origin + '/auth/login', {
            username, password: wrong,
          }, { 'x-real-ip': `10.30.${index}.${ipIndex}` })
          expect(response.status).toBe(401)
        }
      }
      const adminSurface = await fixture.postTo(fixture.origin + '/admin/api/login', {
        username, password: wrong,
      }, { 'x-real-ip': `10.30.${index}.9` })
      expect(adminSurface.status).toBe(429)
    }
    const memberLogin = await fixture.postTo(fixture.origin + '/auth/login', {
      username: 'member', password: fixture.adminPassword, companyId,
    }, { 'x-real-ip': '10.30.4.1' })
    expect(memberLogin.status).toBe(200)
  })

  it('N-B1 keeps client non-admin failures opaque when the global failure map is full and protected', async () => {
    const fixture = await routeFixture(() => START, { maxTrackedIps: 1, adminGlobalFailureThreshold: 2 })
    insertMemberUser(fixture.db, 'member', 'd')
    const wrong = 'wrong-password'
    for (let attempt = 1; attempt <= 2; attempt++) {
      const response = await fixture.postTo(fixture.origin + '/admin/api/login', {
        username: 'admin', password: wrong,
      }, { 'x-real-ip': `10.31.0.${attempt}` })
      expect(response.status).toBe(401)
    }
    const response = await fixture.postTo(fixture.origin + '/auth/login', {
      username: 'member', password: wrong,
    }, { 'x-real-ip': '10.31.1.1' })
    expect(response.status).toBe(401)
    const globalFailures = Reflect.get(fixture.auth, 'globalFailuresByUser') as Map<string, unknown>
    expect([...globalFailures.keys()]).toEqual(['admin'])
  })

  it('N-B2 expires global cooldowns simultaneously for admin, member, and unknown accounts', async () => {
    let now = START
    const fixture = await routeFixture(() => now)
    insertMemberUser(fixture.db, 'member', 'e')
    const wrong = 'wrong-password'
    const usernames = ['admin', 'member', 'ghost'] as const
    for (const [userIndex, username] of usernames.entries()) {
      for (let ipIndex = 1; ipIndex <= 3; ipIndex++) {
        for (let attempt = 0; attempt < 5; attempt++) {
          const response = await fixture.postTo(fixture.origin + '/admin/api/login', {
            username, password: wrong,
          }, { 'x-real-ip': `10.50.${userIndex}.${ipIndex}` })
          expect(response.status).toBe(401)
        }
      }
    }
    now += 5 * 60 * 1000
    for (const [userIndex, username] of usernames.entries()) {
      for (let ipIndex = 4; ipIndex <= 6; ipIndex++) {
        for (let attempt = 0; attempt < 5; attempt++) {
          const response = await fixture.postTo(fixture.origin + '/auth/login', {
            username, password: wrong,
          }, { 'x-real-ip': `10.50.${userIndex}.${ipIndex}` })
          expect(response.status).toBe(401)
        }
      }
    }
    const globalFailures = Reflect.get(fixture.auth, 'globalFailuresByUser') as Map<string, number[]>
    expect(globalFailures.get('admin')).toHaveLength(15)
    expect(globalFailures.get('member')).toHaveLength(15)
    expect(globalFailures.get('ghost')).toHaveLength(15)

    now += 10 * 60 * 1000 + 1
    for (const [userIndex, username] of usernames.entries()) {
      const response = await fixture.postTo(fixture.origin + '/admin/api/login', {
        username, password: wrong,
      }, { 'x-real-ip': `10.50.${userIndex}.7` })
      expect(response.status).toBe(401)
    }
  }, 30_000)

  it('rejects over-limit login and change inputs before consuming rate limits or scrypt slots', async () => {
    const fixture = await routeFixture(() => START, {
      maxAttemptsPerIp: 2, maxConcurrentScrypt: 1, maxQueuedScrypt: 0, adminGlobalFailureThreshold: 1,
    }, undefined, 200_000)
    const longUsername = 'u'.repeat(129)
    const hugeUsername = 'u'.repeat(100 * 1024)
    for (const path of ['/auth/login', '/admin/api/login'] as const) {
      for (const username of [longUsername, hugeUsername]) {
        const response = await fixture.postTo(fixture.origin + path, {
          username, password: fixture.adminPassword,
        }, { 'x-real-ip': '10.40.0.1' })
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: { code: 'invalid_request', message: '请求参数无效', field: 'username' } })
      }
    }
    for (const [path, body, field] of [
      ['/auth/login', { username: 'admin', password: 'p'.repeat(1025) }, 'password'],
      ['/admin/api/login', { username: 'admin', password: 'p'.repeat(1025) }, 'password'],
      ['/auth/login', { username: 'admin', password: fixture.adminPassword, companyId: 'c'.repeat(129) }, 'companyId'],
      ['/admin/api/login', { username: 'admin', password: fixture.adminPassword, companyId: 'c'.repeat(129) }, 'companyId'],
    ] as const) {
      const response = await fixture.postTo(fixture.origin + path, body, { 'x-real-ip': '10.40.0.1' })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: { code: 'invalid_request', message: '请求参数无效', field } })
    }
    expect((Reflect.get(fixture.auth, 'loginFailures') as Map<string, unknown>).size).toBe(0)
    expect((Reflect.get(fixture.auth, 'globalFailuresByUser') as Map<string, unknown>).size).toBe(0)
    expect((await fixture.postTo(fixture.origin + '/auth/login', {
      username: 'admin', password: fixture.adminPassword,
    }, { 'x-real-ip': '10.40.0.1' })).status).toBe(200)
    const adminLoginResponse = await fixture.postTo(fixture.origin + '/admin/api/login', {
      username: 'admin', password: fixture.adminPassword,
    }, { 'x-real-ip': '10.40.0.2' })
    expect(adminLoginResponse.status).toBe(200)
    const adminToken = (await adminLoginResponse.json() as { accessToken: string }).accessToken

    const directPassword = 'direct-pass-1234'
    expect(await fixture.auth.login('', directPassword)).toEqual({ kind: 'invalid_request', field: 'username' })
    expect(await fixture.auth.login(longUsername, directPassword)).toEqual({ kind: 'invalid_request', field: 'username' })
    expect(await fixture.auth.login('admin', '')).toEqual({ kind: 'invalid_request', field: 'password' })
    expect(await fixture.auth.login('admin', 'p'.repeat(1025))).toEqual({ kind: 'invalid_request', field: 'password' })
    expect(await fixture.auth.login('admin', directPassword, 'client', 'c'.repeat(129), '10.40.0.3'))
      .toEqual({ kind: 'invalid_request', field: 'companyId' })
    const clientLogin = await fixture.auth.login('admin', fixture.adminPassword, 'client', undefined, '10.40.0.3')
    assert(clientLogin.kind === 'success' && 'accessToken' in clientLogin.body)
    const token = clientLogin.body.accessToken
    expect(await fixture.auth.changePassword(token, '', directPassword)).toEqual({ kind: 'invalid_request', field: 'oldPassword' })
    expect(await fixture.auth.changePassword(token, 'o'.repeat(1025), directPassword))
      .toEqual({ kind: 'invalid_request', field: 'oldPassword' })
    expect(await fixture.auth.changePassword(token, directPassword, 'n'.repeat(1025)))
      .toEqual({ kind: 'invalid_request', field: 'newPassword' })
    for (const [path, body, field] of [
      ['/auth/change-password', { oldPassword: 'o'.repeat(1025), newPassword: directPassword }, 'oldPassword'],
      ['/admin/api/change-password', { oldPassword: 'o'.repeat(1025), newPassword: directPassword }, 'oldPassword'],
      ['/auth/change-password', { oldPassword: directPassword, newPassword: 'n'.repeat(1025) }, 'newPassword'],
      ['/admin/api/change-password', { oldPassword: directPassword, newPassword: 'n'.repeat(1025) }, 'newPassword'],
    ] as const) {
      const response = await fixture.postTo(fixture.origin + path, body, {
        authorization: 'Bearer ' + adminToken, 'x-real-ip': '10.40.0.4',
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: { code: 'invalid_request', message: '请求参数无效', field } })
    }
  })

  it('rate-limits password changes per IP on both surfaces with Retry-After', async () => {
    const fixture = await routeFixture(() => START, { maxAttemptsPerIp: 1 }, { isTrusted: () => true })
    const clientLogin = await fixture.auth.login('admin', fixture.adminPassword, 'client', undefined, '10.41.0.1')
    assert(clientLogin.kind === 'success' && 'accessToken' in clientLogin.body)
    const wrong = 'wrong-password'
    const next = 'new-credential-1234'
    const first = await fixture.postTo(fixture.origin + '/auth/change-password',
      { oldPassword: wrong, newPassword: next }, { authorization: 'Bearer ' + clientLogin.body.accessToken, 'x-real-ip': '10.41.0.2' })
    expect(first.status).toBe(401)
    const limited = await fixture.postTo(fixture.origin + '/auth/change-password',
      { oldPassword: wrong, newPassword: next }, { authorization: 'Bearer ' + clientLogin.body.accessToken, 'x-real-ip': '10.41.0.2' })
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('60')
    expect(await limited.json()).toEqual({
      error: { code: 'too_many_requests', message: '请求过于频繁，请稍后重试', retryAfterSeconds: 60 },
    })
    const adminLogin = await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.41.0.3')
    assert(adminLogin.kind === 'success' && 'accessToken' in adminLogin.body)
    const adminFirst = await fixture.postTo(fixture.origin + '/admin/api/change-password',
      { oldPassword: wrong, newPassword: next }, { authorization: 'Bearer ' + adminLogin.body.accessToken, 'x-real-ip': '10.41.0.4' })
    expect(adminFirst.status).toBe(401)
    const adminLimited = await fixture.postTo(fixture.origin + '/admin/api/change-password',
      { oldPassword: wrong, newPassword: next }, { authorization: 'Bearer ' + adminLogin.body.accessToken, 'x-real-ip': '10.41.0.4' })
    expect(adminLimited.status).toBe(429)
    expect(adminLimited.headers.get('retry-after')).toBe('60')
  })

  it('rejects per-IP limited password changes before entering the scrypt queue', async () => {
    const fixture = await routeFixture(() => START, {
      maxAttemptsPerIp: 1, maxConcurrentScrypt: 1, maxQueuedScrypt: 0,
    })
    const login = await fixture.auth.login('admin', fixture.adminPassword, 'client', undefined, '10.42.0.3')
    assert(login.kind === 'success' && 'accessToken' in login.body)
    expect(await fixture.auth.login('nobody', 'wrong-password', 'client', undefined, '10.42.0.2'))
      .toEqual({ kind: 'invalid_credentials' })
    const holder = fixture.auth.login('nobody', 'wrong-password', 'client', undefined, '10.42.0.1')
    expect(await fixture.auth.changePassword(
      login.body.accessToken, 'wrong-password', 'new-credential-1234', 'client', '10.42.0.2',
    )).toEqual({ kind: 'too_many_requests', retryAfterSeconds: 60 })
    expect(await holder).toEqual({ kind: 'invalid_credentials' })
  })

  it('enforces in-memory password change cooldowns, expiry, successful reset, and clearLoginLock', async () => {
    let now = START
    const fixture = await routeFixture(() => now, { maxAttemptsPerIp: 1000 })
    const initial = fixture.adminPassword
    const wrong = 'wrong-password'
    const login1 = await fixture.auth.login('admin', initial, 'client', undefined, '10.50.0.1')
    assert(login1.kind === 'success' && 'accessToken' in login1.body && 'userId' in login1.body)
    const adminId = login1.body.userId
    const token1 = login1.body.accessToken
    for (let attempt = 0; attempt < 4; attempt++) {
      expect(await fixture.auth.changePassword(token1, wrong, 'new-credential-1', 'client', '10.50.0.1'))
        .toEqual({ kind: 'invalid_credentials' })
    }
    expect(await fixture.auth.changePassword(token1, initial, 'new-credential-1', 'client', '10.50.0.1'))
      .toMatchObject({ kind: 'success' })
    const login2 = await fixture.auth.login('admin', 'new-credential-1', 'client', undefined, '10.50.0.1')
    assert(login2.kind === 'success' && 'accessToken' in login2.body)
    const token2 = login2.body.accessToken
    for (let attempt = 0; attempt < 4; attempt++) {
      expect(await fixture.auth.changePassword(token2, wrong, 'new-credential-2', 'client', '10.50.0.2'))
        .toEqual({ kind: 'invalid_credentials' })
    }
    expect(await fixture.auth.changePassword(token2, wrong, 'new-credential-2', 'client', '10.50.0.2'))
      .toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.changePassword(token2, 'new-credential-1', 'new-credential-2', 'client', '10.50.0.3'))
      .toEqual({ kind: 'too_many_requests', retryAfterSeconds: 900 })
    fixture.auth.clearLoginLock(adminId)
    expect(await fixture.auth.changePassword(token2, 'new-credential-1', 'new-credential-2', 'client', '10.50.0.3'))
      .toMatchObject({ kind: 'success' })
    now += 900_001
    const login3 = await fixture.auth.login('admin', 'new-credential-2', 'client', undefined, '10.50.0.4')
    assert(login3.kind === 'success' && 'accessToken' in login3.body)
    const token3 = login3.body.accessToken
    for (let attempt = 0; attempt < 4; attempt++) {
      expect(await fixture.auth.changePassword(token3, wrong, 'new-credential-3', 'client', '10.50.0.4'))
        .toEqual({ kind: 'invalid_credentials' })
    }
    now += 900_001
    const login4 = await fixture.auth.login('admin', 'new-credential-2', 'client', undefined, '10.50.0.5')
    assert(login4.kind === 'success' && 'accessToken' in login4.body)
    expect(await fixture.auth.changePassword(login4.body.accessToken, wrong, 'new-credential-3', 'client', '10.50.0.5'))
      .toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.changePassword(login4.body.accessToken, 'new-credential-2', 'new-credential-3', 'client', '10.50.0.5'))
      .toMatchObject({ kind: 'success' })
  })

  it('rechecks password change cooldown inside the commit transaction for concurrent attempts', async () => {
    const fixture = await routeFixture(() => START, { maxAttemptsPerIp: 1000 })
    const login = await fixture.auth.login('admin', fixture.adminPassword, 'client', undefined, '10.51.0.1')
    assert(login.kind === 'success' && 'accessToken' in login.body)
    const token = login.body.accessToken
    const wrong = 'wrong-password'
    for (let attempt = 0; attempt < 4; attempt++) {
      expect(await fixture.auth.changePassword(token, wrong, 'new-credential-1', 'client', '10.51.0.1'))
        .toEqual({ kind: 'invalid_credentials' })
    }
    const results = await Promise.all([
      fixture.auth.changePassword(token, wrong, 'new-credential-1', 'client', '10.51.0.2'),
      fixture.auth.changePassword(token, wrong, 'new-credential-1', 'client', '10.51.0.3'),
    ])
    expect(results).toEqual(expect.arrayContaining([
      { kind: 'invalid_credentials' },
      { kind: 'too_many_requests', retryAfterSeconds: 900 },
    ]))
  })

  it('rejects password changes when the password-change failure map is full of locks', async () => {
    const fixture = await routeFixture(() => START, {
      maxTrackedIps: 1, maxAttemptsPerIp: 1000, maxConcurrentScrypt: 1, maxQueuedScrypt: 0,
    })
    insertMemberUser(fixture.db, 'member2', 'c')
    const adminLogin = await fixture.auth.login('admin', fixture.adminPassword, 'client', undefined, '10.52.0.1')
    assert(adminLogin.kind === 'success' && 'accessToken' in adminLogin.body)
    const companyId = fixture.db.prepare("SELECT company_id AS id FROM users WHERE username = 'member2'").get()?.['id']
    assert(typeof companyId === 'string')
    const memberLogin = await fixture.auth.login('member2', fixture.adminPassword, 'client', companyId, '10.52.0.2')
    assert(memberLogin.kind === 'success' && 'accessToken' in memberLogin.body)
    const wrong = 'wrong-password'
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(await fixture.auth.changePassword(adminLogin.body.accessToken, wrong, 'new-credential-1', 'client', '10.52.0.3'))
        .toEqual({ kind: 'invalid_credentials' })
    }
    const holder = fixture.auth.login('nobody', 'wrong-password', 'client', undefined, '10.52.0.4')
    expect(await fixture.auth.changePassword(memberLogin.body.accessToken, wrong, 'new-credential-2', 'client', '10.52.0.5'))
      .toEqual({ kind: 'too_many_requests', retryAfterSeconds: 900 })
    expect(await holder).toEqual({ kind: 'invalid_credentials' })
  })

  it('rejects concurrent password failures when the failure map saturates between precheck and commit', async () => {
    const fixture = await routeFixture(() => START, {
      maxTrackedIps: 1, maxAttemptsPerIp: 1000, maxConcurrentScrypt: 1, maxQueuedScrypt: 4,
    })
    insertMemberUser(fixture.db, 'member2', 'd')
    const adminLogin = await fixture.auth.login('admin', fixture.adminPassword, 'client', undefined, '10.53.0.1')
    assert(adminLogin.kind === 'success' && 'accessToken' in adminLogin.body)
    const companyId = fixture.db.prepare("SELECT company_id AS id FROM users WHERE username = 'member2'").get()?.['id']
    assert(typeof companyId === 'string')
    const memberLogin = await fixture.auth.login('member2', fixture.adminPassword, 'client', companyId, '10.53.0.2')
    assert(memberLogin.kind === 'success' && 'accessToken' in memberLogin.body)
    const wrong = 'wrong-password'
    for (let attempt = 0; attempt < 4; attempt++) {
      expect(await fixture.auth.changePassword(adminLogin.body.accessToken, wrong, 'new-credential-1', 'client', '10.53.0.3'))
        .toEqual({ kind: 'invalid_credentials' })
    }
    const first = fixture.auth.changePassword(adminLogin.body.accessToken, wrong, 'new-credential-1', 'client', '10.53.0.4')
    const second = fixture.auth.changePassword(memberLogin.body.accessToken, wrong, 'new-credential-2', 'client', '10.53.0.5')
    expect(await first).toEqual({ kind: 'invalid_credentials' })
    expect(await second).toEqual({ kind: 'too_many_requests', retryAfterSeconds: 900 })
  })

  it('T6 bounds account failure maps and clearLoginLock clears both single-IP and global failure tables', async () => {
    const now = START
    const fixture = await routeFixture(() => now, { maxTrackedIps: 10, adminGlobalFailureThreshold: 6 })
    fixture.db.exec(`INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department,
      password_hash, role, status, must_change_password, created_at, updated_at)
      SELECT 'usr_33333333333333333333333333333333', 'member2', '成员二', 'M2', company_id, company, department_id, department,
      password_hash, 'user', 'active', 0, 1763600000000, 1763600000000 FROM users WHERE username = 'admin'`)
    const wrong = 'wrong-password'
    expect(() => { fixture.auth.clearLoginLock(brandString<EnterpriseUserId>('usr_' + '0'.repeat(32))) }).not.toThrow()
    const adminLogin = await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.7.0.1')
    assert(adminLogin.kind === 'success' && 'userId' in adminLogin.body)
    const adminId = adminLogin.body.userId
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.7.0.2')).toEqual({ kind: 'invalid_credentials' })
    }
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.7.0.2'))
      .toEqual({ kind: 'account_locked', retryAfterSeconds: 900 })
    expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.7.0.3')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.7.0.3'))
      .toEqual({ kind: 'too_many_requests', retryAfterSeconds: 900 })
    expect(await fixture.auth.login('member2', wrong, 'admin', undefined, '10.7.0.4')).toEqual({ kind: 'invalid_credentials' })

    fixture.auth.clearLoginLock(adminId)

    expect(await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.7.0.2'))
      .toMatchObject({ kind: 'success' })
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.7.0.3'))
      .toMatchObject({ kind: 'success' })
  })

  it('T6 clears expired attempt timestamps for the current IP even when periodic sweeps are not due', async () => {
    let now = START
    const fixture = await routeFixture(() => now, { ipWindowMs: 100_000, maxAttemptsPerIp: 1, maxTrackedIps: 10 })
    expect((await postUnknownLogin(fixture, '10.0.0.2')).status).toBe(401)
    now += 50_000
    expect((await postUnknownLogin(fixture, '10.0.0.1')).status).toBe(401)
    now += 50_000
    expect((await postUnknownLogin(fixture, '10.0.0.2')).status).toBe(401)
    now += 60_000
    const stillLimited = await postUnknownLogin(fixture, '10.0.0.2')
    expect(stillLimited.status).toBe(429)
    expect(stillLimited.headers.get('retry-after')).toBe('40')
    now += 20_000
    const recovered = await postUnknownLogin(fixture, '10.0.0.1')
    expect(recovered.status).toBe(401)
    expect(recovered.headers.get('retry-after')).toBeNull()
  })

  it('T6 preserves active failure locks and evicts the lowest-count unlocked entry when full', async () => {
    const fixture = await routeFixture(() => START, { maxTrackedIps: 3 })
    fixture.db.exec(`INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department,
      password_hash, role, status, must_change_password, created_at, updated_at)
      SELECT 'usr_44444444444444444444444444444444', 'member2', '成员二', 'M2', company_id, company, department_id, department,
      password_hash, 'user', 'active', 0, 1763600000000, 1763600000000 FROM users WHERE username = 'admin'`)
    const wrong = 'wrong-password'
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(await fixture.auth.login('admin', wrong, 'client', undefined, '10.0.0.1')).toEqual({ kind: 'invalid_credentials' })
    }
    expect(await fixture.auth.login('member2', wrong, 'client', undefined, '10.0.0.2')).toEqual({ kind: 'invalid_credentials' })
    for (let attempt = 0; attempt < 4; attempt++) {
      expect(await fixture.auth.login('member2', wrong, 'client', undefined, '10.0.0.3')).toEqual({ kind: 'invalid_credentials' })
    }
    expect(await fixture.auth.login('member2', wrong, 'client', undefined, '10.0.0.4')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('member2', wrong, 'client', undefined, '10.0.0.3')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('member2', fixture.adminPassword, 'client', undefined, '10.0.0.3'))
      .toEqual({ kind: 'account_locked', retryAfterSeconds: 900 })
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'client', undefined, '10.0.0.1'))
      .toEqual({ kind: 'account_locked', retryAfterSeconds: 900 })
  })

  it('T6 keeps active locks when every tracked failure entry is an active lock', async () => {
    let now = START
    const fixture = await routeFixture(() => now, { maxTrackedIps: 1 })
    fixture.db.exec(`INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department,
      password_hash, role, status, must_change_password, created_at, updated_at)
      SELECT 'usr_55555555555555555555555555555555', 'member2', '成员二', 'M2', company_id, company, department_id, department,
      password_hash, 'user', 'active', 0, 1763600000000, 1763600000000 FROM users WHERE username = 'admin'`)
    const wrong = 'wrong-password'
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(await fixture.auth.login('admin', wrong, 'client', undefined, '10.0.0.1')).toEqual({ kind: 'invalid_credentials' })
    }
    expect(await fixture.auth.login('member2', wrong, 'client', undefined, '10.0.0.2'))
      .toEqual({ kind: 'too_many_requests', retryAfterSeconds: 900 })
    expect(await fixture.auth.login('member2', fixture.adminPassword, 'client', undefined, '10.0.0.2'))
      .toEqual({ kind: 'too_many_requests', retryAfterSeconds: 900 })
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'client', undefined, '10.0.0.1'))
      .toEqual({ kind: 'account_locked', retryAfterSeconds: 900 })
    const companyId = fixture.db.prepare("SELECT company_id AS id FROM users WHERE username = 'admin'").get()?.['id']
    assert(typeof companyId === 'string')
    now += 900_000
    expect(await fixture.auth.login('member2', fixture.adminPassword, 'client', companyId, '10.0.0.2'))
      .toMatchObject({ kind: 'success' })
  })

  it('T6 removes expired failure entries before evicting when the failure map is full', async () => {
    let now = START
    const fixture = await routeFixture(() => now, { ipWindowMs: 60_000, maxTrackedIps: 2, adminFailureWindowMs: 100 })
    const wrong = 'wrong-password'
    expect(await fixture.auth.login('admin', wrong, 'client', undefined, '10.0.0.1')).toEqual({ kind: 'invalid_credentials' })
    now += 200
    expect(await fixture.auth.login('admin', wrong, 'client', undefined, '10.0.0.2')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', wrong, 'client', undefined, '10.0.0.3')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'client', undefined, '10.0.0.3'))
      .toMatchObject({ kind: 'success' })
  })

  it('T6 preserves global cooldown records when the global failure map is full', async () => {
    const fixture = await routeFixture(() => START, {
      maxTrackedIps: 3, adminGlobalFailureThreshold: 2, adminGlobalFailureWindowMs: 60_000,
    })
    insertMemberUser(fixture.db, 'member2', '6')
    insertMemberUser(fixture.db, 'member3', '7')
    insertMemberUser(fixture.db, 'member4', '8')
    const wrong = 'wrong-password'
    expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.10.1.1')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.10.1.2')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('member2', wrong, 'admin', undefined, '10.10.2.1')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('member3', wrong, 'admin', undefined, '10.10.2.2')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('member4', wrong, 'admin', undefined, '10.10.2.3')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.10.3.1'))
      .toEqual({ kind: 'too_many_requests', retryAfterSeconds: 60 })
  })

  it('T6 keeps global cooldown entries when every tracked username is above the global threshold', async () => {
    const fixture = await routeFixture(() => START, {
      maxTrackedIps: 1, adminGlobalFailureThreshold: 2, adminGlobalFailureWindowMs: 60_000,
    })
    fixture.db.exec(`INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department,
      password_hash, role, status, must_change_password, created_at, updated_at)
      SELECT 'usr_99999999999999999999999999999999', 'member2', '成员二', 'M2', company_id, company, department_id, department,
      password_hash, 'user', 'active', 0, 1763600000000, 1763600000000 FROM users WHERE username = 'admin'`)
    fixture.db.exec(`INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department,
      password_hash, role, status, must_change_password, created_at, updated_at)
      SELECT 'usr_88888888888888888888888888888888', 'admin2', '管理员二', 'A2', company_id, company, department_id, department,
      password_hash, 'admin', 'active', 0, 1763600000000, 1763600000000 FROM users WHERE username = 'admin'`)
    const wrong = 'wrong-password'
    assert((await fixture.auth.login('admin2', fixture.adminPassword, 'admin', undefined, '10.11.0.1')).kind === 'success')
    expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.11.1.1')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.11.1.2')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('member2', wrong, 'admin', undefined, '10.11.2.1'))
      .toEqual({ kind: 'too_many_requests', retryAfterSeconds: 60 })
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.11.3.1'))
      .toEqual({ kind: 'too_many_requests', retryAfterSeconds: 60 })
    // Another real administrator is also blocked from untrusted IPs on both surfaces, but trusted office IPs work.
    expect(await fixture.auth.login('admin2', fixture.adminPassword, 'admin', undefined, '10.11.3.2'))
      .toEqual({ kind: 'too_many_requests', retryAfterSeconds: 60 })
    expect(await fixture.auth.login('admin2', fixture.adminPassword, 'admin', undefined, '10.11.0.1'))
      .toMatchObject({ kind: 'success' })
    expect(await fixture.auth.login('admin2', fixture.adminPassword, 'client', undefined, '10.11.3.3'))
      .toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin2', fixture.adminPassword, 'client', undefined, '10.11.0.1'))
      .toMatchObject({ kind: 'success' })
    const companyId = fixture.db.prepare("SELECT company_id AS id FROM users WHERE username = 'member2'").get()?.['id']
    assert(typeof companyId === 'string')
    expect(await fixture.auth.login('member2', fixture.adminPassword, 'client', companyId, '10.11.3.4'))
      .toMatchObject({ kind: 'success' })
  })

  it('T6 prunes expired global failure entries before deciding eviction when the global map is full', async () => {
    let now = START
    const fixture = await routeFixture(() => now, {
      maxTrackedIps: 2, adminGlobalFailureWindowMs: 10_000, adminGlobalFailureThreshold: 15,
    })
    insertMemberUser(fixture.db, 'member2', 'a')
    insertMemberUser(fixture.db, 'member3', 'b')
    insertMemberUser(fixture.db, 'member4', 'c')
    fixture.db.exec("UPDATE users SET role = 'admin' WHERE username = 'member2'")
    const wrong = 'wrong-password'
    expect(await fixture.auth.login('member2', wrong, 'admin', undefined, '10.12.1.1')).toEqual({ kind: 'invalid_credentials' })
    now += 6_000
    expect(await fixture.auth.login('member3', wrong, 'admin', undefined, '10.12.1.2')).toEqual({ kind: 'invalid_credentials' })
    now += 5_000
    expect(await fixture.auth.login('member4', wrong, 'admin', undefined, '10.12.1.3')).toEqual({ kind: 'invalid_credentials' })
    const companyId = fixture.db.prepare("SELECT company_id AS id FROM users WHERE username = 'member2'").get()?.['id']
    assert(typeof companyId === 'string')
    expect(await fixture.auth.login('member2', fixture.adminPassword, 'admin', companyId, '10.12.2.1'))
      .toMatchObject({ kind: 'success' })
  })

  it('T6 bounds the trusted office IP account map across administrator accounts', async () => {
    const fixture = await routeFixture(() => START, { maxTrackedIps: 1 })
    fixture.db.exec(`INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department,
      password_hash, role, status, must_change_password, created_at, updated_at)
      SELECT 'usr_66666666666666666666666666666666', 'admin2', '管理员二', 'A2', company_id, company, department_id, department,
      password_hash, 'admin', 'active', 0, 1763600000000, 1763600000000 FROM users WHERE username = 'admin'`)
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.8.1.1'))
      .toMatchObject({ kind: 'success' })
    expect(await fixture.auth.login('admin2', fixture.adminPassword, 'admin', undefined, '10.8.1.2'))
      .toMatchObject({ kind: 'success' })
  })

  it('T6 keeps at most sixteen trusted office IPs per account and evicts the oldest', async () => {
    const fixture = await routeFixture(() => START, { adminGlobalFailureThreshold: 2 })
    assert((await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.8.0.1')).kind === 'success')
    for (let index = 2; index <= 17; index++) {
      assert((await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.8.0.' + String(index))).kind === 'success')
    }
    const wrong = 'wrong-password'
    expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.8.1.1')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', wrong, 'admin', undefined, '10.8.1.2')).toEqual({ kind: 'invalid_credentials' })
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.8.0.1'))
      .toEqual({ kind: 'too_many_requests', retryAfterSeconds: 900 })
    expect(await fixture.auth.login('admin', fixture.adminPassword, 'admin', undefined, '10.8.0.2'))
      .toMatchObject({ kind: 'success' })
  })

  it('rejects non-JSON content types and non-object JSON bodies and writes CSV and binary responses', async () => {
    const fixture = await routeFixture()
    const plain = await fetch(fixture.url, {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ username: 'admin' }),
    })
    expect(plain.status).toBe(400)
    const arrayBody = await fixture.postTo(fixture.url, ['not-an-object'])
    expect(arrayBody.status).toBe(400)

    const res = new ServerResponse(new IncomingMessage(new Socket()))
    const state = { status: 0, body: '' }
    Object.assign(res, {
      writeHead(status: number) { state.status = status; return res },
      end(chunk?: string | Buffer) { state.body = chunk === undefined ? '' : String(chunk); return res },
    })
    await writeAuthResponse(res, new Response('a,b\n', {
      status: 200, headers: { 'content-type': 'text/csv' },
    }))
    expect(state).toEqual({ status: 200, body: 'a,b\n' })
    await writeAuthResponse(res, new Response(new Uint8Array([1, 2, 3])))
    expect(state.status).toBe(200)
    expect(state.body.length).toBeGreaterThan(0)
  })

  it('serializes too_many_requests with an optional Retry-After header', () => {
    const withRetry = serializeEnterpriseError('too_many_requests', { retryAfterSeconds: 7 })
    expect(withRetry.status).toBe(429)
    expect(withRetry.headers.get('retry-after')).toBe('7')
    const withoutRetry = serializeEnterpriseError('too_many_requests')
    expect(withoutRetry.status).toBe(429)
    expect(withoutRetry.headers.get('retry-after')).toBeNull()
    const invalidRetry = serializeEnterpriseError('too_many_requests', { retryAfterSeconds: -1 })
    expect(invalidRetry.headers.get('retry-after')).toBeNull()
    expect(serializeEnterpriseError('account_locked', { retryAfterSeconds: 5 }).status).toBe(423)
    expect(serializeEnterpriseError('invalid_request', { field: 'x' }).status).toBe(400)
  })

  it('validates login, refresh, logout, and change payloads and reports closing routes as 503', async () => {
    const fixture = await allAuthRoutesFixture()
    const malformed = await fixture.json('/auth/login', '{bad')
    expect(malformed.status).toBe(400)
    expect(await malformed.json()).toEqual({ error: { code: 'invalid_request', message: '请求参数无效' } })
    for (const [body, field] of [
      [{}, 'username'],
      [{ username: 'admin' }, 'password'],
      [{ username: 'admin', password: 'x', companyId: 1 }, 'companyId'],
    ] as const) {
      const response = await fixture.json('/auth/login', JSON.stringify(body))
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: { code: 'invalid_request', message: '请求参数无效', field } })
    }
    expect((await fixture.json('/auth/refresh', '{}')).status).toBe(400)
    expect((await fixture.json('/auth/logout', '{}')).status).toBe(400)
    const missingBearer = await fixture.json('/auth/change-password', JSON.stringify({ oldPassword: 'x', newPassword: '12345678' }))
    expect(missingBearer.status).toBe(401)
    const login = await fixture.json('/admin/api/login', JSON.stringify({ username: 'admin', password: fixture.adminPassword }))
    expect(login.status).toBe(200)
    const loginBody = await login.json() as { accessToken: string }
    for (const [body, field] of [
      [{ newPassword: '12345678' }, 'oldPassword'],
      [{ oldPassword: fixture.adminPassword }, 'newPassword'],
      [{ oldPassword: fixture.adminPassword, newPassword: 'short' }, 'newPassword'],
    ] as const) {
      const response = await fixture.json('/auth/change-password', JSON.stringify(body), {
        authorization: 'Bearer ' + loginBody.accessToken,
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: { code: 'invalid_request', message: '请求参数无效', field } })
    }
    const unchanged = await fixture.json('/admin/api/change-password', JSON.stringify({
      oldPassword: fixture.adminPassword, newPassword: fixture.adminPassword,
    }), { authorization: 'Bearer ' + loginBody.accessToken })
    expect(unchanged.status).toBe(400)
    expect(await unchanged.json()).toEqual({ error: { code: 'password_unchanged', message: '新密码不能与旧密码相同' } })
    expect((await fixture.json('/admin/api/unaudited-login', JSON.stringify({
      username: 'admin', password: fixture.adminPassword,
    }))).status).toBe(200)
    expect((await fixture.json('/admin/api/unaudited-change', JSON.stringify({
      oldPassword: fixture.adminPassword, newPassword: fixture.adminPassword,
    }), { authorization: 'Bearer ' + loginBody.accessToken })).status).toBe(400)
    const originalLogin = fixture.auth.login.bind(fixture.auth)
    fixture.auth.login = async () => ({ kind: 'invalid_request', field: 'username' })
    const defensiveLogin = await fixture.json('/auth/login', JSON.stringify({
      username: 'admin', password: fixture.adminPassword,
    }))
    expect(defensiveLogin.status).toBe(400)
    expect(await defensiveLogin.json()).toEqual({
      error: { code: 'invalid_request', message: '请求参数无效', field: 'username' },
    })
    fixture.auth.login = originalLogin

    const originalChangePassword = fixture.auth.changePassword.bind(fixture.auth)
    fixture.auth.changePassword = async () => ({ kind: 'invalid_request', field: 'newPassword' })
    const defensive = await fixture.json('/auth/change-password', JSON.stringify({
      oldPassword: fixture.adminPassword, newPassword: 'long-enough-password',
    }), { authorization: 'Bearer ' + loginBody.accessToken })
    expect(defensive.status).toBe(400)
    expect(await defensive.json()).toEqual({
      error: { code: 'invalid_request', message: '请求参数无效', field: 'newPassword' },
    })
    fixture.auth.changePassword = originalChangePassword

    await fixture.auth.close()
    await expect(fixture.json('/auth/refresh', JSON.stringify({ refreshToken: 'x' })).then(response => response.status)).resolves.toBe(503)
    await expect(fixture.json('/auth/logout', JSON.stringify({ refreshToken: 'x' })).then(response => response.status)).resolves.toBe(503)
    const closingChange = await fixture.json('/auth/change-password', JSON.stringify({
      oldPassword: fixture.adminPassword, newPassword: 'replacement-value',
    }), { authorization: 'Bearer ' + loginBody.accessToken })
    expect(closingChange.status).toBe(503)
    const closingAdminChange = await fixture.json('/admin/api/change-password', JSON.stringify({
      oldPassword: fixture.adminPassword, newPassword: 'replacement-value',
    }), { authorization: 'Bearer ' + loginBody.accessToken })
    expect(closingAdminChange.status).toBe(503)
    const closingAdminLogin = await fixture.json('/admin/api/login', JSON.stringify({
      username: 'admin', password: fixture.adminPassword,
    }))
    expect(closingAdminLogin.status).toBe(503)
    await fixture.auth.close()
  })

  it('serves company options on GET and rejects other methods', async () => {
    const fixture = await allAuthRoutesFixture()
    const ok = await fetch(fixture.origin + '/auth/companies')
    expect(ok.status).toBe(200)
    const body = await ok.json() as {
      companies: Array<{ id: string; name: string }>
    }
    expect(Array.isArray(body.companies)).toBe(true)
    const denied = await fetch(fixture.origin + '/auth/companies', { method: 'POST' })
    expect(denied.status).toBe(405)
    expect(denied.headers.get('allow')).toBe('GET')
  })

  it('limits login attempts per client IP and returns 429 with Retry-After', async () => {
    let now = START
    const fixture = await routeFixture(() => now, { ipWindowMs: 60_000, maxAttemptsPerIp: 2 })
    const attempt = (ip: string) => fixture.post({
      username: 'admin', password: 'wrong-password',
    }, { 'x-real-ip': ip })

    expect((await attempt('10.0.0.1')).status).toBe(401)
    expect((await attempt('10.0.0.1')).status).toBe(401)
    const limited = await attempt('10.0.0.1')
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('60')
    expect(await limited.json()).toEqual({
      error: { code: 'too_many_requests', message: '请求过于频繁，请稍后重试', retryAfterSeconds: 60 },
    })
    expect((await attempt('10.0.0.2')).status).toBe(401)
    now += 60_000
    expect((await attempt('10.0.0.1')).status).toBe(401)
  })

  it('rejects scrypt work when the concurrency queue is full and queues one waiter when capacity exists', async () => {
    const fixture = await routeFixture(() => START, { maxConcurrentScrypt: 1, maxQueuedScrypt: 0 })
    const login = await fixture.auth.login('admin', fixture.adminPassword, 'client')
    assert(login.kind === 'success')
    assert('accessToken' in login.body)
    const token = login.body.accessToken

    const holder = fixture.auth.login('missing-user', 'wrong-password', 'client', undefined, '10.0.0.9')
    const blockedLogin = fixture.auth.login('admin', 'wrong-password', 'client', undefined, '10.0.0.10')
    const blockedMissing = fixture.auth.login('another-missing', 'wrong-password', 'client', undefined, '10.0.0.11')
    const blockedChange = fixture.auth.changePassword(token, fixture.adminPassword, randomBytes(24).toString('base64url'))
    const [holderResult, blockedLoginResult, blockedMissingResult, blockedChangeResult] = await Promise.all([
      holder, blockedLogin, blockedMissing, blockedChange,
    ])
    expect(holderResult).toEqual({ kind: 'invalid_credentials' })
    expect(blockedLoginResult).toEqual({ kind: 'unavailable' })
    expect(blockedMissingResult).toEqual({ kind: 'unavailable' })
    expect(blockedChangeResult).toEqual({ kind: 'unavailable' })

    const queuedFixture = await routeFixture(() => START, { maxConcurrentScrypt: 1, maxQueuedScrypt: 1 })
    const first = queuedFixture.auth.login('admin', 'wrong-password', 'client', undefined, '10.0.0.20')
    const second = queuedFixture.auth.login('admin', 'wrong-password', 'client', undefined, '10.0.0.21')
    expect(await Promise.all([first, second])).toEqual([{ kind: 'invalid_credentials' }, { kind: 'invalid_credentials' }])
  })

  it('rejects a short replacement credential inside the auth service defensively', async () => {
    const fixture = await routeFixture(() => START)
    const login = await fixture.auth.login('admin', fixture.adminPassword, 'client')
    assert(login.kind === 'success')
    assert('accessToken' in login.body)
    expect(await fixture.auth.changePassword(login.body.accessToken, fixture.adminPassword, 'short')).toEqual({
      kind: 'invalid_request', field: 'newPassword',
    })
    expect(await fixture.auth.changePassword(login.body.accessToken, fixture.adminPassword, '   ')).toEqual({
      kind: 'invalid_request', field: 'newPassword',
    })
  })

  it('returns unavailable for every service entry after closing', async () => {
    const fixture = await routeFixture(() => START)
    const login = await fixture.auth.login('admin', fixture.adminPassword, 'client')
    assert(login.kind === 'success')
    assert('accessToken' in login.body)
    const token = login.body.accessToken
    await fixture.auth.close()
    expect(await fixture.auth.login('admin', fixture.adminPassword)).toEqual({ kind: 'unavailable' })
    expect(fixture.auth.refresh('token')).toEqual({ kind: 'unavailable' })
    expect(fixture.auth.logout('token')).toBe('unavailable')
    expect(await fixture.auth.changePassword(token, fixture.adminPassword, randomBytes(24).toString('base64url')))
      .toEqual({ kind: 'unavailable' })
  })

  it('handles row changes between credential verification and the login transaction', async () => {
    const locked = await routeFixture(() => START)
    locked.db.exec("UPDATE users SET role = 'user'")
    const companyId = locked.db.prepare('SELECT company_id AS id FROM users WHERE username = ?')
      .get('admin')?.['id']
    assert(typeof companyId === 'string')
    const pending = locked.auth.login('admin', locked.adminPassword, 'client', companyId, '10.1.0.1')
    locked.db.prepare('UPDATE users SET locked_until = ? WHERE username = ?')
      .run(START + 900_000, 'admin')
    expect(await pending).toEqual({ kind: 'account_locked', retryAfterSeconds: 900 })

    const changed = await routeFixture(() => START)
    changed.db.exec("UPDATE users SET role = 'user'")
    const company = changed.db.prepare('SELECT company_id AS id FROM users WHERE username = ?').get('admin')?.['id']
    assert(typeof company === 'string')
    const changedPending = changed.auth.login('admin', changed.adminPassword, 'client', company, '10.1.0.2')
    changed.db.prepare('UPDATE users SET password_hash = ? WHERE username = ?')
      .run('mutated-hash', 'admin')
    expect(await changedPending).toEqual({ kind: 'invalid_credentials' })

    const deleted = await routeFixture(() => START)
    const deletedPending = deleted.auth.login('admin', deleted.adminPassword, 'client', undefined, '10.1.0.3')
    deleted.db.exec('DELETE FROM users')
    expect(await deletedPending).toEqual({ kind: 'invalid_credentials' })
  })

  it('rolls back a login transaction when persistence fails', async () => {
    const fixture = await routeFixture(() => START)
    fixture.db.exec("CREATE TRIGGER fail_login BEFORE UPDATE ON users BEGIN SELECT RAISE(ABORT, 'boom'); END")
    await expect(fixture.auth.login('admin', fixture.adminPassword, 'client', undefined, '10.1.0.4')).rejects.toThrow(/boom/u)
  })

  it('handles account state changes during password change verification', async () => {
    const missing = await routeFixture(() => START)
    const missingToken = await adminAccessToken(missing)
    const missingPending = missing.auth.changePassword(
      missingToken, missing.adminPassword, randomBytes(24).toString('base64url'), 'admin',
    )
    missing.db.exec('DELETE FROM users')
    expect(await missingPending).toEqual({ kind: 'unauthorized' })

    const disabled = await routeFixture(() => START)
    const disabledToken = await adminAccessToken(disabled)
    const disabledPending = disabled.auth.changePassword(
      disabledToken, disabled.adminPassword, randomBytes(24).toString('base64url'), 'admin',
    )
    disabled.db.exec("UPDATE users SET status = 'disabled'")
    expect(await disabledPending).toEqual({ kind: 'account_disabled' })

    const demoted = await routeFixture(() => START)
    const demotedToken = await adminAccessToken(demoted)
    const demotedPending = demoted.auth.changePassword(
      demotedToken, demoted.adminPassword, randomBytes(24).toString('base64url'), 'admin',
    )
    demoted.db.exec("UPDATE users SET role = 'user'")
    expect(await demotedPending).toEqual({ kind: 'admin_required' })

  })
})

async function allAuthRoutesFixture() {
  const ctx = new Context()
  const adminPassword = randomBytes(24).toString('base64url')
  const db = await openEnterpriseDb({
    dbPath: ':memory:',
    bootstrapAdminUsername: 'admin',
    bootstrapAdminPassword: adminPassword,
  })
  db.exec('UPDATE users SET must_change_password = 0')
  const auth = new AuthService(db, () => START)
  const audit = new AdminAuditRecorder(undefined, new AuditLogService(db, () => START))
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await auth.close()
      if (db.isOpen) db.close()
    }
  })
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const routes = [
    ctx.webServer.register({ kind: 'exact', path: '/auth/login', auth: 'anonymous', handler: createLoginHandler(auth, 1024) }),
    ctx.webServer.register({ kind: 'exact', path: '/auth/refresh', auth: 'anonymous', handler: createRefreshHandler(auth, 1024) }),
    ctx.webServer.register({ kind: 'exact', path: '/auth/logout', auth: 'anonymous', handler: createLogoutHandler(auth, 1024) }),
    ctx.webServer.register({ kind: 'exact', path: '/auth/change-password', auth: 'anonymous', handler: createChangePasswordHandler(auth, 1024) }),
    ctx.webServer.register({ kind: 'exact', path: '/auth/companies', auth: 'anonymous', handler: createCompaniesHandler(db) }),
    ctx.webServer.register({ kind: 'exact', path: '/admin/api/login', auth: 'anonymous', handler: createLoginHandler(auth, 1024, 'admin', audit) }),
    ctx.webServer.register({
      kind: 'exact', path: '/admin/api/change-password', auth: 'anonymous', handler: createChangePasswordHandler(auth, 1024, 'admin', audit),
    }),
    ctx.webServer.register({ kind: 'exact', path: '/admin/api/unaudited-login', auth: 'anonymous', handler: createLoginHandler(auth, 1024, 'admin') }),
    ctx.webServer.register({
      kind: 'exact', path: '/admin/api/unaudited-change', auth: 'anonymous', handler: createChangePasswordHandler(auth, 1024, 'admin'),
    }),
  ]
  onTestFinished(() => { for (const unregister of routes) unregister() })
  const origin = ctx.webServer.getOrigin()
  return {
    auth,
    adminPassword,
    origin,
    json(path: string, body: string, headers: Record<string, string> = {}) {
      return fetch(origin + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
      })
    },
  }
}

describe('administrator session transport', () => {
  it('serves refresh and logout without an audit recorder and maps closing to 503', async () => {
    const fixture = await adminSessionFixture()
    const token = await fixture.token()
    const refreshed = await fixture.post('/admin/api/auth/refresh', token)
    expect(refreshed.status).toBe(200)
    await refreshed.json()
    const loggedOut = await fixture.post('/admin/api/auth/logout', token)
    expect(loggedOut.status).toBe(200)
    expect(await loggedOut.json()).toEqual({ ok: true })

    const next = await fixture.token()
    await fixture.auth.close()
    const [refreshResponse, logoutResponse] = await Promise.all([
      fixture.post('/admin/api/auth/refresh', next),
      fixture.post('/admin/api/auth/logout', next),
    ])
    expect(refreshResponse.status).toBe(503)
    expect(logoutResponse.status).toBe(503)
    expect(await refreshResponse.json()).toEqual({
      error: { code: 'service_unavailable', message: '服务暂时不可用' },
    })
    expect(await logoutResponse.json()).toEqual({
      error: { code: 'service_unavailable', message: '服务暂时不可用' },
    })
  })
})
