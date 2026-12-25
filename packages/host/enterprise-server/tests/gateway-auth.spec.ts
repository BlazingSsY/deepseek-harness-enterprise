/** Exercise the real HTTP gateway with access tokens issued by the enterprise account routes. */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, describe, expect, it, onTestFinished } from 'vitest'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer from '../src/index.ts'

const START = 1_763_600_000_000
const USERNAME = 'u1001'

async function gatewayFixture(mustChangePassword = false, upstreamBase = 'https://upstream.invalid/v1') {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-gateway-auth-'))
  const ctx = new Context()
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  const passphrase = randomBytes(24).toString('base64url')
  const clientKey = randomBytes(32).toString('base64url')
  const alternateClientKey = randomBytes(32).toString('base64url')
  const dbPath = join(root, 'enterprise.sqlite')
  const dbConfig = { dbPath, bootstrapAdminUsername: USERNAME, bootstrapAdminPassword: passphrase }
  let userId: string
  let userCompanyId: string
  {
    using db = await openEnterpriseDb(dbConfig)
    db.prepare(`
      UPDATE users SET role = 'user', department = 'D1', token_version = 7, must_change_password = ?
      WHERE username = ?
    `).run(Number(mustChangePassword), USERNAME)
    const id = db.prepare('SELECT id FROM users WHERE username = ?').get(USERNAME)?.id
    assert(typeof id === 'string')
    userId = id
    const companyId = db.prepare('SELECT company_id FROM users WHERE username = ?').get(USERNAME)?.company_id
    assert(typeof companyId === 'string')
    userCompanyId = companyId
    const insertKey = db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at) VALUES (?, ?, ?, ?, 'active', ?)
    `)
    insertKey.run('ck_0000000000000001', 'Primary fixture', createHash('sha256').update(clientKey).digest('hex'), clientKey.slice(-4), START)
    insertKey.run('ck_0000000000000002', 'Alternate fixture', createHash('sha256').update(alternateClientKey).digest('hex'), alternateClientKey.slice(-4), START)
    db.prepare(`
      INSERT INTO models (
        id, upstream_base_url, upstream_api_key, upstream_model, context_length, supports_tools, supports_image,
        supports_reasoning, status, visibility, updated_at
      ) VALUES ('A', ?, ?, 'fixture-upstream-model', 64000, 1, 0, 1, 'online', 'all', ?)
    `).run(upstreamBase, randomBytes(24).toString('base64url'), START)
  }

  let now = START
  await ctx.plugin(Timer)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(EnterpriseServer, EnterpriseServer.Config({
    ...dbConfig,
    upstreamTimeoutMs: 30_000,
    maxJsonBodyBytes: 2_097_152,
    maxCsvBodyBytes: 10_485_760,
    cleanupIntervalMs: 3_600_000,
    clock: () => now,
  }))
  const origin = ctx.webServer.getOrigin()

  function post(path: 'login' | 'refresh' | 'change-password', body: object, bearer?: string) {
    const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' })
    if (bearer !== undefined) headers.set('authorization', 'Bearer ' + bearer)
    return fetch(origin + '/auth/' + path, { method: 'POST', headers, body: JSON.stringify(body) })
  }

  function gatewayHeaders(bearer?: string, key?: string): Headers {
    const headers = new Headers()
    if (bearer !== undefined) headers.set('authorization', 'Bearer ' + bearer)
    if (key !== undefined) headers.set('x-dsh-client-key', key)
    return headers
  }

  return {
    origin, clientKey, alternateClientKey, userId, userCompanyId,
    advance(ms: number) { now += ms },
    login(credential = passphrase, companyId: string | undefined = userCompanyId) {
      return post('login', { username: USERNAME, password: credential, ...(companyId === undefined ? {} : { companyId }) })
    },
    refresh(token: string) {
      return post('refresh', { refreshToken: token })
    },
    changePassword(token: string, newPassword: string) {
      return post('change-password', { oldPassword: passphrase, newPassword }, token)
    },
    models(bearer?: string, key?: string) {
      return fetch(origin + '/v1/models', { headers: gatewayHeaders(bearer, key) })
    },
    chat(bearer?: string, key?: string) {
      const headers = gatewayHeaders(bearer, key)
      headers.set('content-type', 'application/json; charset=utf-8')
      const body = { model: 'A', messages: [{ role: 'user', content: 'Authentication fixture prompt' }] }
      return fetch(origin + '/v1/chat/completions', { method: 'POST', headers, body: JSON.stringify(body) })
    },
    write(sql: string) {
      using db = new DatabaseSync(dbPath, { timeout: 5_000 })
      db.exec(sql)
    },
    devices() {
      using db = new DatabaseSync(dbPath, { readOnly: true })
      return db.prepare('SELECT id, user_id, token_hash, revoked_at, replaced_by FROM refresh_tokens ORDER BY created_at, id').all()
    },
    read(sql: string) {
      using db = new DatabaseSync(dbPath, { readOnly: true })
      return db.prepare(sql).all()
    },
  }
}

async function tokenBody(response: Response) {
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  assert(typeof body === 'object' && body !== null)
  assert('accessToken' in body && typeof body.accessToken === 'string')
  assert('mustChangePassword' in body && typeof body.mustChangePassword === 'boolean')
  return { body, accessToken: body.accessToken, mustChangePassword: body.mustChangePassword }
}

async function fullTokens(response: Response) {
  const { body, accessToken, mustChangePassword } = await tokenBody(response)
  expect(mustChangePassword).toBe(false)
  assert('refreshToken' in body && typeof body.refreshToken === 'string')
  return { accessToken, refreshToken: body.refreshToken }
}

function accessClaims(token: string): unknown {
  const [, claims] = token.split('.')
  assert(claims !== undefined)
  return JSON.parse(Buffer.from(claims, 'base64url').toString('utf8'))
}

function craftToken(secretHex: string, claims: object): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  const input = header + '.' + payload
  const signature = createHmac('sha256', Buffer.from(secretHex, 'hex')).update(input).digest('base64url')
  return input + '.' + signature
}

async function refreshFingerprint(token: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return Buffer.from(hash).toString('hex')
}

async function expectError(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status)
  expect(await response.json()).toEqual({ error: { code, message: expect.any(String) as string } })
}

async function expectModels(response: Response): Promise<void> {
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ object: 'list', data: [{ id: 'A' }] })
}

describe('GET /v1/models authentication', () => {
  it('T11 rejects the first-login scope and accepts the new version after the real password change', async () => {
    const fixture = await gatewayFixture(true)
    const restricted = await tokenBody(await fixture.login())
    expect(restricted.mustChangePassword).toBe(true)
    expect('refreshToken' in restricted.body).toBe(false)
    expect('refreshExpiresAt' in restricted.body).toBe(false)
    expect(accessClaims(restricted.accessToken)).toMatchObject({
      sub: fixture.userId, scope: 'password-change', tv: 7,
    })
    expect(fixture.devices()).toEqual([])
    await expectError(await fixture.models(restricted.accessToken, fixture.clientKey), 403, 'password_change_required')

    const changed = await fullTokens(await fixture.changePassword(restricted.accessToken, randomBytes(24).toString('base64url')))
    expect(accessClaims(changed.accessToken)).toMatchObject({ sub: fixture.userId, scope: 'full', tv: 8 })
    await expectError(await fixture.models(restricted.accessToken, fixture.clientKey), 401, 'unauthorized')
    await expectModels(await fixture.models(changed.accessToken, fixture.clientKey))
  })

  it('T12 accepts both logins for the same user and keeps separate active device records', async () => {
    const fixture = await gatewayFixture()
    const first = await fullTokens(await fixture.login())
    fixture.advance(1_000)
    const second = await fullTokens(await fixture.login())

    for (const { accessToken } of [first, second]) {
      expect(accessClaims(accessToken)).toMatchObject({ sub: fixture.userId, scope: 'full', tv: 7 })
      await expectModels(await fixture.models(accessToken, fixture.clientKey))
    }
    expect(first.refreshToken === second.refreshToken).toBe(false)
    const [firstDevice, secondDevice] = fixture.devices()
    assert(firstDevice !== undefined && secondDevice !== undefined)
    expect(firstDevice.id).not.toBe(secondDevice.id)
    expect(fixture.devices()).toMatchObject([
      { user_id: fixture.userId, token_hash: await refreshFingerprint(first.refreshToken), replaced_by: null, revoked_at: null },
      { user_id: fixture.userId, token_hash: await refreshFingerprint(second.refreshToken), replaced_by: null, revoked_at: null },
    ])
  })

  it('T15 rotates the first device and accepts its newly issued access token', async () => {
    const fixture = await gatewayFixture()
    const first = await fullTokens(await fixture.login())
    fixture.advance(1_000)
    const other = await fullTokens(await fixture.login())
    fixture.advance(1_000)
    const rotated = await fullTokens(await fixture.refresh(first.refreshToken))
    expect(rotated.refreshToken === first.refreshToken).toBe(false)
    expect(accessClaims(rotated.accessToken)).toMatchObject({ sub: fixture.userId, scope: 'full', tv: 7 })
    await expectModels(await fixture.models(rotated.accessToken, fixture.clientKey))
    await expectModels(await fixture.models(other.accessToken, fixture.clientKey))
    await expectError(await fixture.refresh(first.refreshToken), 401, 'refresh_token_invalid')

    const devices = fixture.devices()
    const firstFingerprint = await refreshFingerprint(first.refreshToken)
    const otherFingerprint = await refreshFingerprint(other.refreshToken)
    const rotatedFingerprint = await refreshFingerprint(rotated.refreshToken)
    const previous = devices.find(device => device['token_hash'] === firstFingerprint)
    const unaffected = devices.find(device => device['token_hash'] === otherFingerprint)
    const successor = devices.find(device => device['token_hash'] === rotatedFingerprint)
    assert(previous !== undefined && unaffected !== undefined && successor !== undefined)
    expect(previous).toMatchObject({ revoked_at: 1_763_600_002_000, replaced_by: successor['id'] })
    expect(unaffected).toMatchObject({ token_hash: otherFingerprint, revoked_at: null, replaced_by: null })
    expect(successor).toMatchObject({
      token_hash: rotatedFingerprint, revoked_at: null, replaced_by: null,
    })
  })

  it('T17 accepts a token at 14:59 and rejects it at and after the 15-minute deadline', async () => {
    const fixture = await gatewayFixture()
    const { accessToken } = await fullTokens(await fixture.login())
    expect(accessClaims(accessToken)).toMatchObject({ iat: 1_763_600_000, exp: 1_763_600_900 })

    fixture.advance(899_000)
    await expectModels(await fixture.models(accessToken, fixture.clientKey))
    fixture.advance(1_000)
    await expectError(await fixture.models(accessToken, fixture.clientKey), 401, 'token_expired')
    fixture.advance(60_000)
    await expectError(await fixture.models(accessToken, fixture.clientKey), 401, 'token_expired')
  })

  it('rejects a full token at 90 days with 403 password_change_required without recording client key usage', async () => {
    const day = 86_400_000
    const fixture = await gatewayFixture()
    fixture.write("UPDATE users SET created_at = 1763600000000, updated_at = 1763600000000, password_changed_at = 1763600000000 WHERE username = 'u1001'")
    fixture.write("UPDATE settings SET value = '7776060' WHERE key = 'access_ttl_seconds'")
    const { accessToken } = await fullTokens(await fixture.login())
    fixture.advance(90 * day)

    await expectError(await fixture.models(accessToken, fixture.clientKey), 403, 'password_change_required')
    await expectError(await fixture.chat(accessToken, fixture.clientKey), 403, 'password_change_required')
    expect(fixture.read("SELECT last_used_at AS lastUsedAt FROM client_keys WHERE id = 'ck_0000000000000001'")).toEqual([
      { lastUsedAt: null },
    ])
  })

  it('T33 requires both credentials and validates the client key first', async () => {
    const fixture = await gatewayFixture()
    const { accessToken } = await fullTokens(await fixture.login())
    const [header, claims, signature] = accessToken.split('.')
    assert(header !== undefined && claims !== undefined && signature !== undefined && signature.length > 0)
    const forged = [header, claims, (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1)].join('.')

    await expectError(await fixture.models(undefined, fixture.clientKey), 401, 'unauthorized')
    await expectError(await fixture.models(accessToken), 401, 'client_key_invalid')
    await expectError(await fixture.models(forged, fixture.clientKey), 401, 'unauthorized')
    await expectError(await fixture.models(accessToken, randomBytes(32).toString('base64url')), 401, 'client_key_invalid')
    await expectError(await fixture.models(forged), 401, 'client_key_invalid')
    await expectModels(await fixture.models(accessToken, fixture.clientKey))
    await expectModels(await fixture.models(accessToken, fixture.alternateClientKey))

    fixture.write("UPDATE client_keys SET status = 'disabled' WHERE id = 'ck_0000000000000001'")
    await expectError(await fixture.models(accessToken, fixture.clientKey), 401, 'client_key_invalid')
    await expectModels(await fixture.models(accessToken, fixture.alternateClientKey))
  })

  it('rejects already-issued access when the current account is disabled or the token version changes', async () => {
    const fixture = await gatewayFixture()
    const first = await fullTokens(await fixture.login())
    await expectModels(await fixture.models(first.accessToken, fixture.clientKey))

    fixture.write("UPDATE users SET status = 'disabled' WHERE username = 'u1001'")
    await expectError(await fixture.models(first.accessToken, fixture.clientKey), 403, 'account_disabled')
    fixture.write("UPDATE users SET status = 'active', token_version = 8 WHERE username = 'u1001'")
    await expectError(await fixture.models(first.accessToken, fixture.clientKey), 401, 'unauthorized')
    const current = await fullTokens(await fixture.login())
    expect(accessClaims(current.accessToken)).toMatchObject({ sub: fixture.userId, scope: 'full', tv: 8 })
    await expectModels(await fixture.models(current.accessToken, fixture.clientKey))
  })

  it('rejects admin-audience tokens on the client gateway routes', async () => {
    const fixture = await gatewayFixture()
    const secret = fixture.read("SELECT value FROM settings WHERE key = 'jwt_secret'")[0]?.['value']
    assert(typeof secret === 'string')
    const nowSec = Math.floor(START / 1000)
    const adminToken = craftToken(secret, {
      sub: fixture.userId, aud: 'admin', scope: 'full', tv: 7, iat: nowSec, exp: nowSec + 900,
      sid: 'adm_' + 'a'.repeat(32), ssa: nowSec,
    })
    await expectError(await fixture.models(adminToken, fixture.clientKey), 401, 'unauthorized')
    await expectError(await fixture.chat(adminToken, fixture.clientKey), 401, 'unauthorized')
  })

  it('rejects a current token whose account row no longer exists', async () => {
    const fixture = await gatewayFixture()
    const { accessToken } = await fullTokens(await fixture.login())
    fixture.write("DELETE FROM refresh_tokens; DELETE FROM users WHERE username = 'u1001'")
    await expectError(await fixture.models(accessToken, fixture.clientKey), 401, 'unauthorized')
  })

  it('rejects empty client keys, unsupported gateway methods, and unknown /v1 routes with JSON envelopes', async () => {
    const fixture = await gatewayFixture()
    const { accessToken } = await fullTokens(await fixture.login())

    await expectError(await fixture.models(accessToken, ''), 401, 'client_key_invalid')

    const modelsPost = await fetch(fixture.origin + '/v1/models', { method: 'POST' })
    expect(modelsPost.headers.get('allow')).toBe('GET')
    await expectError(modelsPost, 405, 'method_not_allowed')

    const chatGet = await fetch(fixture.origin + '/v1/chat/completions', { method: 'GET' })
    expect(chatGet.headers.get('allow')).toBe('POST')
    await expectError(chatGet, 405, 'method_not_allowed')

    await expectError(await fetch(fixture.origin + '/v1/unknown'), 404, 'not_found')
  })
})

describe('POST /v1/chat/completions authentication', () => {
  it('T43 refuses chat requests with either missing credential, restricted scope, expired token, or a disabled account before calling upstream', async () => {
    let calls = 0
    const upstream = createServer((request, response) => {
      calls += 1
      request.resume()
      response.writeHead(502).end()
    })
    onTestFinished(async () => {
      if (!upstream.listening) return
      await new Promise<void>((resolve, reject) => {
        upstream.close((error) => {
          if (error === undefined) resolve()
          else reject(error)
        })
        upstream.closeAllConnections()
      })
    })
    const listening = once(upstream, 'listening')
    upstream.listen(0, '127.0.0.1')
    await listening
    const address = upstream.address()
    assert(address !== null && typeof address !== 'string')
    const upstreamUrl = 'http://127.0.0.1:' + String(address.port) + '/v1'

    const restrictedFixture = await gatewayFixture(true, upstreamUrl)
    const restricted = await tokenBody(await restrictedFixture.login())
    await expectError(await restrictedFixture.chat(restricted.accessToken, restrictedFixture.clientKey), 403, 'password_change_required')

    const fixture = await gatewayFixture(false, upstreamUrl)
    const { accessToken } = await fullTokens(await fixture.login())

    await expectError(await fixture.chat(undefined, fixture.clientKey), 401, 'unauthorized')
    await expectError(await fixture.chat(accessToken), 401, 'client_key_invalid')
    fixture.write("UPDATE users SET status = 'disabled' WHERE username = 'u1001'")
    await expectError(await fixture.chat(accessToken, fixture.clientKey), 403, 'account_disabled')

    fixture.write("UPDATE users SET status = 'active' WHERE username = 'u1001'")
    fixture.advance(900_000)
    await expectError(await fixture.chat(accessToken, fixture.clientKey), 401, 'token_expired')
    expect(calls).toBe(0)
  })
})
