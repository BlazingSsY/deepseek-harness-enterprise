/** Verify login transport errors and the SQLite lifetime during auth drain. */
import { randomBytes } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { describe, expect, it, onTestFinished } from 'vitest'
import { openEnterpriseDb } from '../src/db/schema.ts'
import { createLoginHandler } from '../src/http/auth-routes.ts'
import { AuthService } from '../src/services/auth-service.ts'

async function routeFixture(now = Date.now) {
  const ctx = new Context()
  const db = await openEnterpriseDb({
    dbPath: ':memory:',
    bootstrapAdminUsername: 'admin',
    bootstrapAdminPassword: randomBytes(24).toString('base64url'),
  })
  const auth = new AuthService(db, now)
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await auth.close()
      if (db.isOpen) db.close()
    }
  })

  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const unregister = ctx.webServer.register({
    kind: 'exact',
    path: '/auth/login',
    handler: createLoginHandler(auth, 1024),
  })
  onTestFinished(unregister)
  const url = ctx.webServer.getOrigin() + '/auth/login'

  return {
    auth,
    db,
    url,
    login() {
      return fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: randomBytes(24).toString('base64url') }),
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
        .toEqual({ failed_attempts: 1 })
      fixture.db.close()
    })
    const [accepted, rejected] = await Promise.all([pending, fixture.login(), drain])

    expect(accepted.status).toBe(401)
    expect(await accepted.json()).toEqual({
      error: { code: 'invalid_credentials', message: '用户名或密码错误' },
    })
    expect(rejected.status).toBe(503)
    expect(rejected.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(rejected.headers.get('cache-control')).toBe('no-store')
    expect(await rejected.json()).toEqual({
      error: { code: 'service_unavailable', message: '服务暂时不可用' },
    })
  })
})
