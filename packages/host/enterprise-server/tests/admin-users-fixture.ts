/** Boot the enterprise management routes against an isolated SQLite database. */
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inspect } from 'node:util'
import { Context, LoggerLevel } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, expect, onTestFinished } from 'vitest'
import { hashPassword } from '../src/crypto/password.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer from '../src/index.ts'

export const START = 1_763_600_000_000
export const MEMBER_ID = 'usr_0123456789abcdef0123456789abcdef'
export function credential(): string {
  return randomBytes(24).toString('base64url')
}

export async function tokenBody(response: Response) {
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  assert(typeof body === 'object' && body !== null && 'accessToken' in body && typeof body.accessToken === 'string')
  return { ...body, accessToken: body.accessToken }
}

export async function expectApiError(response: Response, status: number, code: string, field?: string): Promise<void> {
  expect(response.status).toBe(status)
  const expected = field === undefined ? { code } : { code, field }
  expect(await response.json()).toMatchObject({ error: expected })
}

export async function userAdminFixture(maxCsvBodyBytes = 10_485_760) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-admin-users-'))
  const ctx = new Context()
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  const logs: string[] = []
  ctx.logger.exporter({
    levels: { default: LoggerLevel.DEBUG },
    export(message) { logs.push(inspect(message.args, { depth: null })) },
  })

  const bootstrapAdminPassword = credential()
  const memberPassword = credential()
  const clientKey = 'dsh_ck_' + randomBytes(32).toString('base64url')
  const dbConfig = { dbPath: join(root, 'enterprise.sqlite'), bootstrapAdminUsername: 'admin', bootstrapAdminPassword }
  {
    using db = await openEnterpriseDb(dbConfig)
    db.exec("UPDATE users SET must_change_password = 0 WHERE username = 'admin'")
    db.prepare(
      'INSERT INTO users (id, username, display_name, company, department, password_hash, role, status, '
      + "must_change_password, created_at, updated_at) VALUES (?, 'u1001', '原账户名', 'C2', 'D2', ?, 'user', 'active', 0, ?, ?)",
    ).run(MEMBER_ID, hashPassword(memberPassword), START, START)
    db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
      VALUES ('ck_0000000000000001', 'Fixture', ?, ?, 'active', ?)
    `).run(createHash('sha256').update(clientKey).digest('hex'), clientKey.slice(-4), START)
    db.prepare(`
      INSERT INTO models (
        id, display_name, upstream_base_url, upstream_api_key, upstream_model, context_length, max_output_tokens,
        supports_tools, supports_image, supports_reasoning, status, visibility, updated_at
      ) VALUES ('B', '模型 B', 'https://upstream.invalid/v1', 'sk-upstream-B-fixture', 'fixture-b', 32000, 4096, 0, 1, 0, 'online', 'departments', ?)
    `).run(START)
    db.exec("INSERT INTO model_grants (model_id, kind, value) VALUES ('B', 'department', 'D1')")
  }

  let now = START
  await ctx.plugin(Timer)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(EnterpriseServer, EnterpriseServer.Config({
    ...dbConfig, upstreamTimeoutMs: 30_000, maxJsonBodyBytes: 2_097_152, maxCsvBodyBytes,
    cleanupIntervalMs: 3_600_000, clock: () => now,
  }))
  const origin = ctx.webServer.getOrigin()

  function json(path: string, method: string, data?: object, token?: string): Promise<Response> {
    const headers = new Headers()
    if (data !== undefined) headers.set('content-type', 'application/json')
    if (token !== undefined) headers.set('authorization', 'Bearer ' + token)
    return fetch(origin + path, { method, headers, body: data === undefined ? null : JSON.stringify(data) })
  }

  async function adminLogin(): Promise<string> {
    return (await tokenBody(await json('/admin/api/login', 'POST', {
      username: 'admin', password: bootstrapAdminPassword,
    }))).accessToken
  }

  const adminToken = await adminLogin()
  return {
    origin, dbPath: dbConfig.dbPath, adminToken, adminLogin, memberPassword, logs, json,
    advance(ms: number) { now += ms },
    user(method: string, suffix = '', data?: object, token = adminToken) {
      return json('/admin/api/users' + suffix, method, data, token)
    },
    login(username = 'u1001', password = memberPassword) {
      return json('/auth/login', 'POST', { username, password })
    },
    change(token: string, oldPassword: string, newPassword: string) {
      return json('/auth/change-password', 'POST', { oldPassword, newPassword }, token)
    },
    refresh(refreshToken: string) { return json('/auth/refresh', 'POST', { refreshToken }) },
    models(accessToken: string) {
      return fetch(origin + '/v1/models', {
        headers: { authorization: 'Bearer ' + accessToken, 'x-dsh-client-key': clientKey },
      })
    },
    chat(accessToken: string, model = 'B') {
      return fetch(origin + '/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          authorization: 'Bearer ' + accessToken,
          'x-dsh-client-key': clientKey,
        },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
      })
    },
    rows(sql: string) {
      using db = new DatabaseSync(dbConfig.dbPath, { readOnly: true })
      return db.prepare(sql).all()
    },
  }
}
