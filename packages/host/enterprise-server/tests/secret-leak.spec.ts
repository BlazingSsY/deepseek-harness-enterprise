/** Inspect what the S8 authentication and model discovery routes expose to clients. */
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { Context, LoggerLevel } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, expect, it, onTestFinished } from 'vitest'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer from '../src/index.ts'

it('T35 keeps upstream credentials and routing fields out of the S8 responses', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-gateway-leak-'))
  const ctx = new Context()
  let upstreamRequests = 0
  const upstream = createServer((request, response) => {
    upstreamRequests += 1
    request.resume()
    response.writeHead(502).end()
  })
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      try {
        if (upstream.listening) await new Promise<void>((resolve, reject) => {
          upstream.close((error) => {
            if (error === undefined) resolve()
            else reject(error)
          })
          upstream.closeAllConnections()
        })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  })
  const listening = once(upstream, 'listening')
  upstream.listen(0, '127.0.0.1')
  await listening
  const upstreamAddress = upstream.address()
  assert(upstreamAddress !== null && typeof upstreamAddress !== 'string')
  const upstreamOrigin = 'http://127.0.0.1:' + String(upstreamAddress.port)
  const upstreamModel = 'fixture-private-upstream-model'
  const upstreamKey = randomBytes(32).toString('base64url')
  const clientKey = randomBytes(32).toString('base64url')
  const passphrase = randomBytes(24).toString('base64url')
  const dbConfig = { dbPath: join(root, 'enterprise.sqlite'), bootstrapAdminUsername: 'u1001', bootstrapAdminPassword: passphrase }
  const now = 1_763_600_000_000
  let companyId: string | undefined
  {
    using db = await openEnterpriseDb(dbConfig)
    db.exec("UPDATE users SET role = 'user', department = 'D1', must_change_password = 0 WHERE username = 'u1001'")
    const rawCompanyId = db.prepare("SELECT company_id FROM users WHERE username = 'u1001'").get()?.company_id
    companyId = typeof rawCompanyId === 'string' ? rawCompanyId : undefined
    assert(companyId !== undefined)
    db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
      VALUES ('ck_0000000000000001', 'Fixture', ?, ?, 'active', ?)
    `).run(createHash('sha256').update(clientKey).digest('hex'), clientKey.slice(-4), now)
    db.prepare(`
      INSERT INTO models (
        id, display_name, upstream_base_url, upstream_api_key, upstream_model, context_length, max_output_tokens,
        supports_tools, supports_image, supports_reasoning, status, visibility, updated_at
      ) VALUES ('A', '模型 A', ?, ?, ?, 64000, 8192, 1, 0, 1, 'online', 'all', ?)
    `).run(upstreamOrigin + '/v1', upstreamKey, upstreamModel, now)
  }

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

  function post(path: '/auth/login' | '/auth/refresh', body: object) {
    return fetch(origin + path, {
      method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body),
    })
  }

  async function readSafeResponse(
    response: Response, endpoint: string, status: number, localCredentials: readonly string[] = [],
  ): Promise<unknown> {
    expect(response.status, endpoint).toBe(status)
    const body = await response.text()
    const wire = [...response.headers].flat().join('\n') + '\n' + body
    expect(wire.includes(upstreamKey), endpoint + ' upstream key').toBe(false)
    expect(wire.includes(upstreamOrigin), endpoint + ' upstream address').toBe(false)
    expect(wire.includes(upstreamModel), endpoint + ' upstream model name').toBe(false)
    expect(wire.includes(passphrase), endpoint + ' submitted credential').toBe(false)
    expect(wire.includes(clientKey), endpoint + ' client key').toBe(false)
    const privateField = new RegExp('(?:password|password_hash|token_hash|jwt_secret|upstream_base_url|upstream_api_key|upstream_model'
      + '|upstreamBaseUrl|upstreamApiKey|upstreamModel)\\s*:', 'u')
    expect(privateField.test(body), endpoint + ' private response field').toBe(false)
    expect(localCredentials.some(credential => wire.includes(credential)), endpoint + ' account tokens').toBe(false)
    return JSON.parse(body)
  }

  const login = await readSafeResponse(await post('/auth/login', { username: 'u1001', password: passphrase, companyId }), 'login', 200)
  assert(typeof login === 'object' && login !== null && 'refreshToken' in login && typeof login.refreshToken === 'string')
  assert('accessToken' in login && typeof login.accessToken === 'string')
  const refreshed = await readSafeResponse(
    await post('/auth/refresh', { refreshToken: login.refreshToken }), 'refresh', 200,
  )
  assert(typeof refreshed === 'object' && refreshed !== null && 'accessToken' in refreshed && typeof refreshed.accessToken === 'string')
  assert('refreshToken' in refreshed && typeof refreshed.refreshToken === 'string')

  const accountTokens = [login.accessToken, login.refreshToken, refreshed.accessToken, refreshed.refreshToken]
  const rejected = await fetch(origin + '/v1/models', { headers: { authorization: 'Bearer ' + refreshed.accessToken } })
  expect(await readSafeResponse(rejected, 'model list with missing client key', 401, accountTokens)).toEqual({
    error: { code: 'client_key_invalid', message: expect.any(String) as string },
  })
  const models = await fetch(origin + '/v1/models', {
    headers: { authorization: 'Bearer ' + refreshed.accessToken, 'x-dsh-client-key': clientKey },
  })
  expect(await readSafeResponse(models, 'model list', 200, accountTokens)).toEqual({
    object: 'list',
    providerDisplayName: '机载',
    data: [{
      id: 'A', object: 'model', displayName: '模型 A', display_name: '模型 A', description: '',
      contextLength: 64000, maxOutputTokens: 8192,
      capabilities: { tools: true, image: false, reasoning: true },
      input_modalities: ['text'],
    }],
  })
  expect(upstreamRequests).toBe(0)
})

it('T35 excludes upstream credentials and prompt payloads from streaming, nonstreaming, error responses, and debug logs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-gateway-chat-leak-'))
  const ctx = new Context()
  const promptMarker = 'private-user-prompt-' + randomBytes(12).toString('hex')
  const upstreamKey = 'sk-upstream-' + randomBytes(16).toString('base64url')
  const upstreamModel = 'fixture-private-upstream-model'
  let upstreamOrigin = ''
  let scenario: 'nonstream' | 'stream' | 'http-error' | 'stream-error' = 'nonstream'

  const upstream = createServer((request, response) => {
    request.resume()
    response.setHeader('x-upstream-secret-header', upstreamKey)
    if (scenario === 'nonstream') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({
        id: 'chatcmpl-leak',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: `Reply ${upstreamKey} ${upstreamOrigin}` }, finish_reason: 'stop' }],
      }))
      return
    }
    if (scenario === 'http-error') {
      response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({ error: { message: `Denied ${upstreamKey} at ${upstreamOrigin}/v1` } }))
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    response.flushHeaders()
    if (scenario === 'stream') {
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `Chunk ${upstreamKey} ${upstreamOrigin}` } }] })}\n\n`)
      response.end('data: [DONE]\n\n')
      return
    }
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'First' } }] })}\n\n`)
    response.end(`data: ${JSON.stringify({ error: { message: `Stream fault ${upstreamKey} ${upstreamOrigin}` } })}\n\n`)
  })
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      try {
        if (upstream.listening) await new Promise<void>((resolve, reject) => {
          upstream.close((error) => {
            if (error === undefined) resolve()
            else reject(error)
          })
          upstream.closeAllConnections()
        })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  })
  const listening = once(upstream, 'listening')
  upstream.listen(0, '127.0.0.1')
  await listening
  const address = upstream.address()
  assert(address !== null && typeof address !== 'string')
  upstreamOrigin = 'http://127.0.0.1:' + String(address.port)

  const clientKey = randomBytes(32).toString('base64url')
  const passphrase = randomBytes(24).toString('base64url')
  const dbConfig = { dbPath: join(root, 'enterprise.sqlite'), bootstrapAdminUsername: 'u1001', bootstrapAdminPassword: passphrase }
  const now = 1_763_600_000_000
  let companyId: string | undefined
  {
    using db = await openEnterpriseDb(dbConfig)
    db.exec("UPDATE users SET role = 'user', department = 'D1', must_change_password = 0 WHERE username = 'u1001'")
    const rawCompanyId = db.prepare("SELECT company_id FROM users WHERE username = 'u1001'").get()?.company_id
    companyId = typeof rawCompanyId === 'string' ? rawCompanyId : undefined
    assert(companyId !== undefined)
    db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
      VALUES ('ck_0000000000000001', 'Fixture', ?, ?, 'active', ?)
    `).run(createHash('sha256').update(clientKey).digest('hex'), clientKey.slice(-4), now)
    db.prepare(`
      INSERT INTO models (
        id, display_name, upstream_base_url, upstream_api_key, upstream_model, context_length, max_output_tokens,
        supports_tools, supports_image, supports_reasoning, status, visibility, updated_at
      ) VALUES ('A', '模型 A', ?, ?, ?, 64000, 8192, 1, 0, 1, 'online', 'all', ?)
    `).run(upstreamOrigin + '/v1', upstreamKey, upstreamModel, now)
  }

  const logs: string[] = []
  ctx.logger.exporter({
    levels: { default: LoggerLevel.DEBUG },
    export(message) { logs.push(inspect(message.args, { depth: null })) },
  })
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

  const loginResponse = await fetch(origin + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ username: 'u1001', password: passphrase, companyId }),
  })
  expect(loginResponse.status).toBe(200)
  const loginBody: unknown = await loginResponse.json()
  assert(typeof loginBody === 'object' && loginBody !== null && 'accessToken' in loginBody && typeof loginBody.accessToken === 'string')
  assert('refreshToken' in loginBody && typeof loginBody.refreshToken === 'string')
  const login = loginBody as { accessToken: string; refreshToken: string }
  const tokens = [login.accessToken, login.refreshToken]

  const callChat = (stream: boolean) => fetch(origin + '/v1/chat/completions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      authorization: 'Bearer ' + login.accessToken,
      'x-dsh-client-key': clientKey,
    },
    body: JSON.stringify({ model: 'A', stream, messages: [{ role: 'user', content: promptMarker }] }),
  })

  for (const [mode, stream, expectedStatus] of [
    ['nonstream', false, 200],
    ['stream', true, 200],
    ['http-error', false, 502],
    ['stream-error', true, 200],
  ] as const) {
    scenario = mode
    const response = await callChat(stream)
    expect(response.status).toBe(expectedStatus)
    const body = await response.text()
    const wire = [...response.headers].flat().join('\n') + '\n' + body
    for (const secret of [upstreamKey, upstreamOrigin, passphrase, clientKey, ...tokens]) {
      expect(wire.includes(secret), `${mode} leaked secret`).toBe(false)
    }
    if (mode === 'http-error' || mode === 'stream-error') {
      expect(wire).toContain('upstream_error')
    }
  }

  const logDump = logs.join('\n')
  expect(logDump).toContain('enterprise.gateway.request')
  for (const secret of [upstreamKey, upstreamOrigin, upstreamModel, passphrase, clientKey, promptMarker, ...tokens]) {
    expect(logDump.includes(secret), 'debug log leaked secret or prompt').toBe(false)
  }
})
