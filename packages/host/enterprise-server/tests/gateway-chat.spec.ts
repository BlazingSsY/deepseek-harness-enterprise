/** Exercise the enterprise chat route over HTTP with real account issuance, SQLite, and a loopback upstream. */
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, IncomingMessage, ServerResponse, type IncomingHttpHeaders } from 'node:http'
import { Socket } from 'node:net'
import { brandString } from '@deepseek-ai/dsh-brand'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, describe, expect, it, onTestFinished, vi } from 'vitest'
import { hashPassword } from '../src/crypto/password.ts'
import { readUpstreamTimeoutMs } from '../src/db/repository.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import { createLoginHandler } from '../src/http/auth-routes.ts'
import { DEFAULT_GATEWAY_MAX_JSON_BODY_BYTES, gatewayRoutes, resolveGatewayMaxJsonBodyBytes } from '../src/http/gateway-routes.ts'
import EnterpriseServer from '../src/index.ts'
import { AuthService } from '../src/services/auth-service.ts'
import {
  DEFAULT_MAX_NON_STREAMING_RESPONSE_BYTES, DEFAULT_MAX_SSE_LINE_BYTES, ProxyService,
} from '../src/services/proxy-service.ts'
import type { ClientKeyId, EnterpriseCompanyId, EnterpriseUserId } from '../src/types.ts'

const START = 1_763_600_000_000
const CHAT_PATH = '/v1/chat/completions'
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMwTpr4HwAEGAImGn1qMwAAAABJRU5ErkJggg=='
const COMPLETION = {
  id: 'chatcmpl-fixture',
  object: 'chat.completion',
  created: 1_763_600_000,
  model: 'fixture-provider-a',
  choices: [{ index: 0, message: { role: 'assistant', content: '公开答复' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
}
const UPSTREAM_ERROR = { error: { code: 'upstream_error', message: '上游模型服务异常' } }
const NOT_PERMITTED = { error: { code: 'model_not_allowed', message: '无法使用此模型' } }

interface UpstreamCall {
  method?: string | undefined
  path?: string | undefined
  headers: IncomingHttpHeaders
  body: unknown
}
interface UpstreamIdentity {
  key: string
  origin: string
}
type Reply = (response: ServerResponse, call: UpstreamCall, credentials: UpstreamIdentity) => void | Promise<void>

function replyJson(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

function startSse(response: ServerResponse): void {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  response.flushHeaders()
}

function sse(value: object | '[DONE]'): string {
  return 'data: ' + (value === '[DONE]' ? value : JSON.stringify(value)) + '\n\n'
}

function chunk(content: string, finishReason: 'stop' | null = null) {
  return {
    id: 'chatcmpl-fixture',
    object: 'chat.completion.chunk',
    created: 1_763_600_000,
    model: 'fixture-provider-a',
    choices: [{ index: 0, delta: { content }, finish_reason: finishReason }],
  }
}

async function chatFixture(options: { reply?: Reply; upstreamTimeoutMs?: number; maxJsonBodyBytes?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-gateway-chat-'))
  const ctx = new Context()
  const calls: UpstreamCall[] = []
  const upstreamKey = randomBytes(32).toString('base64url')
  const respond: Reply = options.reply ?? ((response) => { replyJson(response, 200, COMPLETION) })
  const upstream = createServer((request, response) => {
    const receive = async (): Promise<void> => {
      const chunks: Buffer[] = []
      for await (const part of request as AsyncIterable<Buffer>) chunks.push(part)
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const call = { method: request.method, path: request.url, headers: request.headers, body }
      calls.push(call)
      await respond(response, call, { key: upstreamKey, origin: upstreamOrigin })
    }
    void receive().catch(() => {
      if (response.headersSent) response.destroy()
      else replyJson(response, 500, { error: { code: 'fixture_rejected' } })
    })
  })
  async function stopUpstream(): Promise<void> {
    if (!upstream.listening) return
    await new Promise<void>((resolve, reject) => {
      upstream.close((error) => {
        if (error === undefined) resolve()
        else reject(error)
      })
      upstream.closeAllConnections()
    })
  }
  onTestFinished(async () => {
    try {
      await stopUpstream()
    } finally {
      try {
        await ctx.fiber.dispose()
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
  const upstreamOrigin = 'http://127.0.0.1:' + String(address.port)

  const clientKey = randomBytes(32).toString('base64url')
  const cookie = 'fixture=' + randomBytes(24).toString('base64url')
  const callerHeader = randomBytes(24).toString('base64url')
  const d1Passphrase = randomBytes(24).toString('base64url')
  const d2Passphrase = randomBytes(24).toString('base64url')
  const dbConfig = {
    dbPath: join(root, 'enterprise.sqlite'),
    bootstrapAdminUsername: 'u1001',
    bootstrapAdminPassword: d1Passphrase,
    upstreamTimeoutMs: options.upstreamTimeoutMs ?? 30_000,
  }
  {
    using db = await openEnterpriseDb(dbConfig)
    db.exec("UPDATE users SET role = 'user', must_change_password = 0 WHERE username = 'u1001'")
    db.exec(`
      INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at) VALUES
        ('cmp_chat_c1', 'C1', NULL, 0, ${START}, ${START}),
        ('cmp_chat_c2', 'C2', NULL, 0, ${START}, ${START})
    `)
    db.exec(`
      INSERT INTO departments (id, company_id, name, sort_order, created_at, updated_at) VALUES
        ('dept_chat_d1', 'cmp_chat_c1', 'D1', 0, ${START}, ${START}),
        ('dept_chat_d2', 'cmp_chat_c2', 'D2', 0, ${START}, ${START})
    `)
    db.exec("UPDATE users SET company_id = 'cmp_chat_c1', company = 'C1', department_id = 'dept_chat_d1', department = 'D1' WHERE username = 'u1001'")
    db.prepare(`
      INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash,
        role, status, must_change_password, created_at, updated_at)
      VALUES ('usr_22222222222222222222222222222222', 'u2001', 'Fixture C2', '2001', 'cmp_chat_c2', 'C2', 'dept_chat_d2', 'D2', ?, 'user', 'active', 0, ?, ?)
    `).run(hashPassword(d2Passphrase), START, START)
    db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
      VALUES ('ck_0000000000000001', 'Fixture', ?, ?, 'active', ?)
    `).run(createHash('sha256').update(clientKey).digest('hex'), clientKey.slice(-4), START)
    const insert = db.prepare(`
      INSERT INTO models (
        id, upstream_base_url, upstream_api_key, upstream_model, context_length,
        supports_tools, supports_image, supports_reasoning, status, visibility, updated_at
      ) VALUES (?, ?, ?, ?, 64000, 1, 1, 0, ?, ?, ?)
    `)
    insert.run('A', upstreamOrigin + '/v1/', upstreamKey, 'fixture-provider-a', 'online', 'all', START)
    insert.run('B', upstreamOrigin + '/v1/', upstreamKey, 'fixture-provider-b', 'online', 'companies', START)
    insert.run('C', upstreamOrigin + '/v1/', upstreamKey, 'fixture-provider-c', 'offline', 'all', START)
    insert.run('D', upstreamOrigin + '/v1/', upstreamKey, 'fixture-provider-d', 'online', 'companies', START)
    db.exec("INSERT INTO model_grants (model_id, company_id) VALUES ('B', 'cmp_chat_c1')")
    db.exec("INSERT INTO model_grants (model_id, company_id) VALUES ('D', 'cmp_chat_c2')")
  }

  await ctx.plugin(Timer)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(EnterpriseServer, EnterpriseServer.Config({
    ...dbConfig,
    upstreamTimeoutMs: options.upstreamTimeoutMs ?? 30_000,
    maxJsonBodyBytes: options.maxJsonBodyBytes ?? 2_097_152,
    maxCsvBodyBytes: 10_485_760,
    cleanupIntervalMs: 3_600_000,
    clock: () => START,
  }))
  const origin = ctx.webServer.getOrigin()

  return {
    calls, upstreamKey, upstreamOrigin, clientKey, cookie, callerHeader, stopUpstream, dbPath: dbConfig.dbPath,
    async login(username: 'u1001' | 'u2001' = 'u1001') {
      const response = await fetch(origin + '/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          username,
          password: username === 'u1001' ? d1Passphrase : d2Passphrase,
          companyId: username === 'u1001' ? 'cmp_chat_c1' : 'cmp_chat_c2',
        }),
      })
      expect(response.status).toBe(200)
      const body: unknown = await response.json()
      assert(typeof body === 'object' && body !== null && 'accessToken' in body && typeof body.accessToken === 'string')
      return body.accessToken
    },
    chat(token: string, body: object, signal = AbortSignal.timeout(5_000)) {
      return fetch(origin + CHAT_PATH, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          accept: 'stream' in body && body.stream === true ? 'text/event-stream' : 'application/json',
          authorization: 'Bearer ' + token,
          'x-dsh-client-key': clientKey,
          cookie,
          'x-fixture-caller': callerHeader,
        },
        body: JSON.stringify(body),
        signal,
      })
    },
    rawChat(token: string, contentType: string, rawBody: string) {
      return fetch(origin + CHAT_PATH, {
        method: 'POST',
        headers: {
          'content-type': contentType,
          authorization: 'Bearer ' + token,
          'x-dsh-client-key': clientKey,
        },
        body: rawBody,
      })
    },
    replaceUpstreamKey(key: string) {
      using db = new DatabaseSync(dbConfig.dbPath, { timeout: 5_000 })
      db.prepare("UPDATE models SET upstream_api_key = ? WHERE id = 'A'").run(key)
    },
    writeModel(sql: string, ...params: string[]) {
      using db = new DatabaseSync(dbConfig.dbPath, { timeout: 5_000 })
      db.prepare(sql).run(...params)
    },
  }
}

function expectedCall(fixture: Awaited<ReturnType<typeof chatFixture>>, body: object, token: string): void {
  expect(fixture.calls).toHaveLength(1)
  const call = fixture.calls[0]!
  expect(call.method).toBe('POST')
  expect(call.path).toBe(CHAT_PATH)
  expect(call.headers.authorization === 'Bearer ' + fixture.upstreamKey).toBe(true)
  expect(call.headers['content-type']).toMatch(/^application\/json\b/iu)
  expect(call.headers.accept).toBe('stream' in body && body.stream === true ? 'text/event-stream' : 'application/json')
  for (const field of ['x-dsh-client-key', 'cookie', 'x-fixture-caller']) expect(field in call.headers, field).toBe(false)
  const wire = JSON.stringify([call.headers, call.body])
  expect([token, fixture.clientKey, fixture.cookie, fixture.callerHeader].some(value => wire.includes(value))).toBe(false)
  expect(call.body).toEqual({ ...body, model: 'fixture-provider-a' })
}

function expectSafeWire(
  fixture: Awaited<ReturnType<typeof chatFixture>>, response: Response, body: string,
): void {
  const wire = [...response.headers].flat().join('\n') + '\n' + body
  expect(wire.includes(fixture.upstreamKey), 'upstream credential reached client').toBe(false)
  expect(wire.includes(fixture.upstreamOrigin), 'upstream address reached client').toBe(false)
}

function expectSse(response: Response): void {
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toMatch(/^text\/event-stream\b/iu)
  expect(response.headers.get('cache-control')).toContain('no-cache')
  expect(response.headers.get('x-accel-buffering')).toBe('no')
}

async function* readSse(response: Response): AsyncGenerator<string, void> {
  assert(response.body !== null)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      pending = (pending + decoder.decode(part.value, { stream: true })).replaceAll('\r\n', '\n')
      for (let end = pending.indexOf('\n\n'); end !== -1; end = pending.indexOf('\n\n')) {
        const event = pending.slice(0, end)
        pending = pending.slice(end + 2)
        const lines = event.split('\n').filter(line => line.startsWith('data:'))
        if (lines.length > 0) yield lines.map(line => line.slice(5).trimStart()).join('\n')
      }
    }
    expect((pending + decoder.decode()).trim()).toBe('')
  } finally {
    try {
      await reader.cancel()
    } finally {
      reader.releaseLock()
    }
  }
}

async function remainingFrames(frames: AsyncGenerator<string, void>): Promise<string[]> {
  const data: string[] = []
  for await (const frame of frames) data.push(frame)
  return data
}

function parseFrame(frame: string): unknown {
  return frame === '[DONE]' ? frame : JSON.parse(frame)
}

const TEXT_REQUEST = {
  model: 'A',
  messages: [{ role: 'user', content: '测试提示' }],
  temperature: 0.4,
  max_tokens: 24,
}
const IMAGE_REQUEST = {
  model: 'A',
  messages: [{
    role: 'user',
    content: [
      { type: 'text', text: 'Describe the fixture pixel.' },
      { type: 'image_url', image_url: { url: PNG, detail: 'low' } },
    ],
  }],
}

describe('POST /v1/chat/completions proxy', () => {
  it('T40 delivers the first SSE event before the upstream can write its second event', async () => {
    const release = Promise.withResolvers<undefined>()
    const first = chunk('一段')
    const second = chunk('二段')
    const third = chunk('三段', 'stop')
    let sentRest = false
    const fixture = await chatFixture({
      async reply(response) {
        startSse(response)
        const head = Buffer.from(sse(first))
        const split = head.indexOf(Buffer.from('一段')) + 1
        response.write(head.subarray(0, split))
        response.write(head.subarray(split))
        await release.promise
        if (response.destroyed) return
        sentRest = true
        response.end(sse(second) + sse(third) + sse('[DONE]'))
      },
    })
    const token = await fixture.login()
    const body = { ...TEXT_REQUEST, stream: true, stream_options: { include_usage: true } }
    try {
      const response = await fixture.chat(token, body)
      expectSse(response)
      const frames = readSse(response)
      try {
        const head = await frames.next()
        assert(!head.done)
        expect(parseFrame(head.value)).toEqual(first)
        expect(sentRest).toBe(false)
        release.resolve(undefined)
        const rest = await remainingFrames(frames)
        expect(rest.map(parseFrame)).toEqual([second, third, '[DONE]'])
        expectSafeWire(fixture, response, [head.value, ...rest].join('\n'))
        expectedCall(fixture, body, token)
      } finally {
        await frames.return(undefined)
      }
    } finally {
      release.resolve(undefined)
    }
  }, 10_000)

  it.each([
    ['ordinary', { ...TEXT_REQUEST, stream: false }],
    ['multimodal', IMAGE_REQUEST],
  ] as const)('T41 passes %s OpenAI requests and completions through with server-side credentials', async (_scenario, body) => {
    const fixture = await chatFixture()
    const token = await fixture.login()
    const response = await fixture.chat(token, body)
    expect(response.status).toBe(200)
    const text = await response.text()
    expectSafeWire(fixture, response, text)
    expect(JSON.parse(text)).toEqual(COMPLETION)
    expectedCall(fixture, body, token)
  })

  it('T42 forwards company-granted models only for matching accounts', async () => {
    const fixture = await chatFixture()
    const d2 = await fixture.login('u2001')
    const d1 = await fixture.login('u1001')

    const c1Body = { ...TEXT_REQUEST, model: 'B' }
    const rejectedC1 = await fixture.chat(d2, c1Body)
    expect(rejectedC1.status).toBe(403)
    expect(await rejectedC1.json()).toEqual(NOT_PERMITTED)
    expect(fixture.calls).toHaveLength(0)

    const admittedC1 = await fixture.chat(d1, c1Body)
    expect(admittedC1.status).toBe(200)
    expect(await admittedC1.json()).toEqual(COMPLETION)
    expect(fixture.calls[0]?.body).toEqual({ ...c1Body, model: 'fixture-provider-b' })

    const c2Body = { ...TEXT_REQUEST, model: 'D' }
    const rejectedC2 = await fixture.chat(d1, c2Body)
    expect(rejectedC2.status).toBe(403)
    expect(await rejectedC2.json()).toEqual(NOT_PERMITTED)

    const admittedC2 = await fixture.chat(d2, c2Body)
    expect(admittedC2.status).toBe(200)
    expect(fixture.calls[1]?.body).toEqual({ ...c2Body, model: 'fixture-provider-d' })
  })

  it.each([500, 200])('T44 maps an upstream error body at status %s to a safe 502', async (status) => {
    const fixture = await chatFixture({
      reply(response, _call, upstream) {
        response.setHeader('x-upstream-diagnostic', upstream.key)
        replyJson(response, status, { error: { message: 'Raw error ' + upstream.key + ' at ' + upstream.origin } })
      },
    })
    const response = await fixture.chat(await fixture.login(), TEXT_REQUEST)
    expect(response.status).toBe(502)
    expect(fixture.calls).toHaveLength(1)
    const text = await response.text()
    expectSafeWire(fixture, response, text)
    expect(JSON.parse(text)).toEqual(UPSTREAM_ERROR)
  })

  it('T44 maps non-JSON, non-object, empty-body, and mid-body interrupted upstream non-streaming responses to 502', async () => {
    let mode: 'invalid-json' | 'null-json' | 'empty-304' | 'mid-drop' = 'invalid-json'
    const fixture = await chatFixture({
      reply(response, _call, upstream) {
        if (mode === 'invalid-json') {
          response.writeHead(200, { 'content-type': 'text/plain' })
          response.end('raw fault ' + upstream.key)
          return
        }
        if (mode === 'null-json') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end('null')
          return
        }
        if (mode === 'empty-304') {
          response.writeHead(304).end()
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.write('{"id":"partial"')
        response.destroy()
      },
    })
    const token = await fixture.login()

    for (const current of ['invalid-json', 'null-json', 'empty-304', 'mid-drop'] as const) {
      mode = current
      const response = await fixture.chat(token, TEXT_REQUEST)
      expect(response.status, current).toBe(502)
      const text = await response.text()
      expectSafeWire(fixture, response, text)
      expect(JSON.parse(text)).toEqual(UPSTREAM_ERROR)
    }
  })

  it('T44 rejects a non-2xx redirect without replaying the request to its target', async () => {
    const fixture = await chatFixture({
      reply(response, call, upstream) {
        if (call.path !== CHAT_PATH) {
          replyJson(response, 200, COMPLETION)
          return
        }
        response.writeHead(307, { location: upstream.origin + '/redirected' })
        response.end()
      },
    })
    const response = await fixture.chat(await fixture.login(), TEXT_REQUEST)
    expect(response.status).toBe(502)
    const text = await response.text()
    expectSafeWire(fixture, response, text)
    expect(JSON.parse(text)).toEqual(UPSTREAM_ERROR)
    expect(fixture.calls.map(call => call.path)).toEqual([CHAT_PATH])
  })

  it('T44 maps an upstream connection refusal and invalid upstream URL to a safe 502', async () => {
    const fixture = await chatFixture()
    const token = await fixture.login()

    fixture.writeModel("UPDATE models SET upstream_base_url = 'not-a-valid-url' WHERE id = 'A'")
    const badUrl = await fixture.chat(token, TEXT_REQUEST)
    expect(badUrl.status).toBe(502)
    expect(await badUrl.json()).toEqual(UPSTREAM_ERROR)

    fixture.writeModel("UPDATE models SET upstream_base_url = ? WHERE id = 'A'", fixture.upstreamOrigin + '/v1/')
    await fixture.stopUpstream()
    const response = await fixture.chat(token, TEXT_REQUEST)
    expect(response.status).toBe(502)
    const text = await response.text()
    expectSafeWire(fixture, response, text)
    expect(JSON.parse(text)).toEqual(UPSTREAM_ERROR)
  })

  it('T44 maps an upstream timeout before response headers to a safe 502', async () => {
    const fixture = await chatFixture({ upstreamTimeoutMs: 250, reply() {} })
    const response = await fixture.chat(await fixture.login(), TEXT_REQUEST)
    expect(response.status).toBe(502)
    const text = await response.text()
    expectSafeWire(fixture, response, text)
    expect(JSON.parse(text)).toEqual(UPSTREAM_ERROR)
  })

  it('T44 maps an upstream timeout mid-stream to a safe error frame and closes with DONE', async () => {
    const first = chunk('超时前的首段')
    const fixture = await chatFixture({
      upstreamTimeoutMs: 250,
      reply(response) {
        startSse(response)
        response.write(sse(first))
      },
    })
    const response = await fixture.chat(await fixture.login(), { ...TEXT_REQUEST, stream: true })
    expectSse(response)
    const data = await remainingFrames(readSse(response))
    expectSafeWire(fixture, response, data.join('\n'))
    expect(data.map(parseFrame)).toEqual([first, UPSTREAM_ERROR, '[DONE]'])
  })

  it('T44 re-arms the streaming timeout on every chunk so slow but steady streams complete', async () => {
    const parts = [chunk('第一段'), chunk('第二段'), chunk('第三段'), chunk('完成', 'stop')]
    const fixture = await chatFixture({
      upstreamTimeoutMs: 100,
      async reply(response) {
        startSse(response)
        for (const part of parts) {
          response.write(sse(part))
          // Each gap stays under the 100ms idle timeout while the total exceeds it.
          await delay(45)
        }
        response.end(sse('[DONE]'))
      },
    })
    const response = await fixture.chat(await fixture.login(), { ...TEXT_REQUEST, stream: true })
    expectSse(response)
    const data = await remainingFrames(readSse(response))
    expectSafeWire(fixture, response, data.join('\n'))
    expect(data.map(parseFrame)).toEqual([...parts, '[DONE]'])
  })

  it('T44 aborts a stream whose upstream falls silent past the idle timeout', async () => {
    const first = chunk('静默前的首段')
    const fixture = await chatFixture({
      upstreamTimeoutMs: 100,
      async reply(response) {
        startSse(response)
        response.write(sse(first))
        await delay(300)
        response.write(sse(chunk('迟到的段落')))
        response.end(sse('[DONE]'))
      },
    })
    const response = await fixture.chat(await fixture.login(), { ...TEXT_REQUEST, stream: true })
    expectSse(response)
    const data = await remainingFrames(readSse(response))
    expectSafeWire(fixture, response, data.join('\n'))
    expect(data.map(parseFrame)).toEqual([first, UPSTREAM_ERROR, '[DONE]'])
  })

  it('T44 rejects JSON error bodies and empty 204 bodies returned to streaming requests with 502', async () => {
    let mode: 'json-error' | 'empty-204' = 'json-error'
    const fixture = await chatFixture({
      reply(response, _call, upstream) {
        if (mode === 'json-error') {
          replyJson(response, 200, { error: { message: 'Stream rejected ' + upstream.key } })
          return
        }
        response.writeHead(204).end()
      },
    })
    const token = await fixture.login()

    for (const current of ['json-error', 'empty-204'] as const) {
      mode = current
      const response = await fixture.chat(token, { ...TEXT_REQUEST, stream: true })
      expect(response.status, current).toBe(502)
      const text = await response.text()
      expectSafeWire(fixture, response, text)
      expect(JSON.parse(text)).toEqual(UPSTREAM_ERROR)
    }
  })

  it('T44 replaces an in-stream error and closes the stream with DONE', async () => {
    const first = chunk('公开片段')
    const fixture = await chatFixture({
      reply(response, _call, upstream) {
        response.setHeader('x-upstream-diagnostic', upstream.origin)
        startSse(response)
        response.write(sse(first))
        const failure = sse({ error: { message: 'Rejected ' + upstream.key + ' at ' + upstream.origin } })
        const split = failure.indexOf(upstream.key) + 4
        response.write(failure.slice(0, split))
        response.end(failure.slice(split) + sse(chunk('错误后的帧')) + sse('[DONE]'))
      },
    })
    const response = await fixture.chat(await fixture.login(), { ...TEXT_REQUEST, stream: true })
    expectSse(response)
    const data = await remainingFrames(readSse(response))
    expectSafeWire(fixture, response, data.join('\n'))
    expect(data.map(parseFrame)).toEqual([first, UPSTREAM_ERROR, '[DONE]'])
  })

  it('T44 handles CRLF framing, comments, trailing error without newline, and missing event boundaries safely', async () => {
    let scenario: 'crlf-and-trailing-done' | 'boundary-and-trailing-error' = 'crlf-and-trailing-done'
    const fixture = await chatFixture({
      reply(response, _call, upstream) {
        startSse(response)
        if (scenario === 'crlf-and-trailing-done') {
          response.write(': keepalive\r\n\r\n')
          response.write('data:\r\n\r\n')
          response.write('data: ping\r\n\r\n')
          response.write('data: 123\r\n\r\n')
          response.write('data: ' + JSON.stringify(chunk('CRLF片段')) + '\r\n\r\n')
          response.end('data: [DONE]')
          return
        }
        response.write('event: custom\n')
        response.end('data: ' + JSON.stringify({ error: { message: 'Tail error ' + upstream.key } }))
      },
    })
    const token = await fixture.login()

    const crlf = await fixture.chat(token, { ...TEXT_REQUEST, stream: true })
    expectSse(crlf)
    expect(await remainingFrames(readSse(crlf))).toEqual([
      '',
      'ping',
      '123',
      JSON.stringify(chunk('CRLF片段')),
      '[DONE]',
    ])

    scenario = 'boundary-and-trailing-error'
    const trailingError = await fixture.chat(token, { ...TEXT_REQUEST, stream: true })
    expectSse(trailingError)
    const errorFrames = await remainingFrames(readSse(trailingError))
    expectSafeWire(fixture, trailingError, errorFrames.join('\n'))
    expect(errorFrames.map(parseFrame)).toEqual([UPSTREAM_ERROR, '[DONE]'])
  })

  it('T44 finishes an interrupted upstream stream with the same safe error frame', async () => {
    const release = Promise.withResolvers<undefined>()
    const first = chunk('断流前的片段')
    const fixture = await chatFixture({
      async reply(response) {
        startSse(response)
        response.write(sse(first))
        await release.promise
        response.destroy()
      },
    })
    try {
      const response = await fixture.chat(await fixture.login(), { ...TEXT_REQUEST, stream: true })
      expectSse(response)
      const frames = readSse(response)
      try {
        const head = await frames.next()
        assert(!head.done)
        expect(parseFrame(head.value)).toEqual(first)
        release.resolve(undefined)
        const rest = await remainingFrames(frames)
        expectSafeWire(fixture, response, rest.join('\n'))
        expect(rest.map(parseFrame)).toEqual([UPSTREAM_ERROR, '[DONE]'])
      } finally {
        await frames.return(undefined)
      }
    } finally {
      release.resolve(undefined)
    }
  }, 10_000)

  it('T35 strips echoed upstream credentials from successful ordinary and streaming replies', async () => {
    const fixture = await chatFixture({
      reply(response, call, upstream) {
        response.setHeader('x-upstream-diagnostic', upstream.key)
        const echo = '公开内容 ' + upstream.key + ' ' + upstream.origin
        assert(typeof call.body === 'object' && call.body !== null)
        if ('stream' in call.body && call.body.stream === true) {
          startSse(response)
          response.end(sse(chunk(echo)) + sse('[DONE]'))
        } else {
          replyJson(response, 200, {
            ...COMPLETION,
            choices: [{ index: 0, message: { role: 'assistant', content: echo }, finish_reason: 'stop' }],
          })
        }
      },
    })
    const token = await fixture.login()
    const ordinary = await fixture.chat(token, TEXT_REQUEST)
    expect(ordinary.status).toBe(200)
    const text = await ordinary.text()
    expectSafeWire(fixture, ordinary, text)
    expect(JSON.parse(text)).toMatchObject({
      choices: [{ message: { content: expect.stringContaining('公开内容') as string } }],
    })

    const streamed = await fixture.chat(token, { ...TEXT_REQUEST, stream: true })
    expectSse(streamed)
    const data = await remainingFrames(readSse(streamed))
    expectSafeWire(fixture, streamed, data.join('\n'))
    expect(data.map(parseFrame)).toEqual([
      expect.objectContaining({ choices: [expect.objectContaining({ delta: { content: expect.stringContaining('公开内容') as string } })] }),
      '[DONE]',
    ])

    fixture.replaceUpstreamKey('')
    const emptyKey = await fixture.chat(token, TEXT_REQUEST)
    expect(emptyKey.status).toBe(200)
    expect(JSON.parse(await emptyKey.text())).toMatchObject({
      choices: [{ message: { content: expect.stringContaining('公开内容') as string } }],
    })
    expect(fixture.calls.at(-1)?.headers.authorization).toBeUndefined()
  })

  it('T45 uses a changed upstream key on the next request with the same access token', async () => {
    const fixture = await chatFixture()
    const token = await fixture.login()
    for (const key of [fixture.upstreamKey, randomBytes(32).toString('base64url')]) {
      if (key !== fixture.upstreamKey) fixture.replaceUpstreamKey(key)
      const response = await fixture.chat(token, TEXT_REQUEST)
      expect(response.status).toBe(200)
      const text = await response.text()
      expectSafeWire(fixture, response, text)
      expect(text.includes(key), 'current upstream key reached client').toBe(false)
      expect(fixture.calls.at(-1)?.headers.authorization === 'Bearer ' + key).toBe(true)
    }
    expect(fixture.calls).toHaveLength(2)
  })

  it('T46 reports unknown and offline models identically without opening an upstream request', async () => {
    const fixture = await chatFixture()
    const token = await fixture.login()
    for (const model of ['Z', 'C']) {
      const response = await fixture.chat(token, { ...TEXT_REQUEST, model })
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual(NOT_PERMITTED)
    }
    expect(fixture.calls).toHaveLength(0)
  })

  it('rejects missing, empty, or non-string model fields and malformed payloads before forwarding', async () => {
    const fixture = await chatFixture()
    const token = await fixture.login()
    for (const body of [{}, { model: 7 }, { model: '' }]) {
      const response = await fixture.chat(token, body)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: { code: 'invalid_request', message: '请求参数无效', field: 'model' },
      })
    }
    for (const [contentType, raw] of [
      ['text/plain', JSON.stringify(TEXT_REQUEST)],
      ['application/json', '{bad'],
      ['application/json', '[]'],
      ['application/json', 'null'],
    ] as const) {
      const response = await fixture.rawChat(token, contentType, raw)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: { code: 'invalid_request', message: '请求参数无效' },
      })
    }
    expect(fixture.calls).toHaveLength(0)
  })

  it('validates n and token bounds and clamps explicit limits to the model cap', async () => {
    const fixture = await chatFixture()
    const token = await fixture.login()
    const invalid: Array<[Record<string, unknown>, string]> = [
      [{ n: 0 }, 'n'],
      [{ n: 5 }, 'n'],
      [{ n: 1.5 }, 'n'],
      [{ n: '1' }, 'n'],
      [{ max_tokens: 0 }, 'max_tokens'],
      [{ max_tokens: -1 }, 'max_tokens'],
      [{ max_tokens: '24' }, 'max_tokens'],
      [{ max_completion_tokens: 0 }, 'max_completion_tokens'],
      [{ max_completion_tokens: -1 }, 'max_completion_tokens'],
      [{ max_completion_tokens: 2.5 }, 'max_completion_tokens'],
    ]
    for (const [patch, field] of invalid) {
      const response = await fixture.chat(token, { ...TEXT_REQUEST, ...patch })
      expect(response.status, field).toBe(400)
      expect(await response.json()).toEqual({
        error: { code: 'invalid_request', message: '请求参数无效', field },
      })
    }
    expect(fixture.calls).toHaveLength(0)

    const clampedMaxTokens = await fixture.chat(token, {
      model: 'A', messages: TEXT_REQUEST.messages, max_tokens: 64001,
    })
    expect(clampedMaxTokens.status).toBe(200)
    await clampedMaxTokens.json()
    expect(fixture.calls[0]?.body).toEqual({
      model: 'fixture-provider-a', messages: TEXT_REQUEST.messages, max_tokens: 64000,
    })
    expect(fixture.calls[0]?.body).not.toHaveProperty('max_completion_tokens')

    const clampedCompletion = await fixture.chat(token, {
      model: 'A', messages: TEXT_REQUEST.messages, max_completion_tokens: 64001,
    })
    expect(clampedCompletion.status).toBe(200)
    await clampedCompletion.json()
    expect(fixture.calls[1]?.body).toEqual({
      model: 'fixture-provider-a', messages: TEXT_REQUEST.messages, max_completion_tokens: 64000,
    })
    expect(fixture.calls[1]?.body).not.toHaveProperty('max_tokens')

    fixture.writeModel('UPDATE models SET max_output_tokens = ? WHERE id = ?', '100', 'A')
    const overOutputLimit = await fixture.chat(token, { ...TEXT_REQUEST, max_tokens: 101 })
    expect(overOutputLimit.status).toBe(200)
    await overOutputLimit.json()
    expect(fixture.calls[2]?.body).toEqual({
      model: 'fixture-provider-a', messages: TEXT_REQUEST.messages, temperature: 0.4, max_tokens: 100,
    })
    expect(fixture.calls[2]?.body).not.toHaveProperty('max_completion_tokens')

    const valid = await fixture.chat(token, { ...TEXT_REQUEST, n: 4, max_tokens: 100, max_completion_tokens: 100 })
    expect(valid.status).toBe(200)
    await valid.json()
    expect(fixture.calls[3]?.body).toEqual({
      model: 'fixture-provider-a', messages: TEXT_REQUEST.messages, temperature: 0.4,
      n: 4, max_tokens: 100, max_completion_tokens: 100,
    })
    const validNull = await fixture.chat(token, {
      model: 'A', messages: TEXT_REQUEST.messages, n: 1, max_tokens: null, max_completion_tokens: null,
    })
    expect(validNull.status).toBe(200)
    await validNull.json()
    expect(fixture.calls[4]?.body).toEqual({
      model: 'fixture-provider-a', messages: TEXT_REQUEST.messages, n: 1,
    })
    const nullN = await fixture.chat(token, {
      model: 'A', messages: TEXT_REQUEST.messages, n: null,
    })
    expect(nullN.status).toBe(200)
    await nullN.json()
    expect(fixture.calls[5]?.body).toEqual({
      model: 'fixture-provider-a', messages: TEXT_REQUEST.messages,
    })
    expect(fixture.calls).toHaveLength(6)
  })

  it('rejects JSON larger than the configured limit before forwarding', async () => {
    const fixture = await chatFixture({ maxJsonBodyBytes: 128 })
    const token = await fixture.login()
    const response = await fixture.chat(token, { model: 'A', messages: [{ role: 'user', content: 'x'.repeat(256) }] })
    expect([400, 413]).toContain(response.status)
    await response.arrayBuffer()
    expect(fixture.calls).toHaveLength(0)
  })

  it('cancels the upstream connection when the downstream client disconnects mid-stream or before headers', async () => {
    const closed = Promise.withResolvers<boolean>()
    let holdBeforeHeaders = false
    const beforeHeadersReached = Promise.withResolvers<undefined>()
    const beforeHeadersClosed = Promise.withResolvers<boolean>()
    const first = chunk('等待客户端断开')
    const fixture = await chatFixture({
      reply(response) {
        if (holdBeforeHeaders) {
          response.once('close', () => { beforeHeadersClosed.resolve(!response.writableFinished) })
          beforeHeadersReached.resolve(undefined)
          return
        }
        response.once('close', () => { closed.resolve(!response.writableFinished) })
        startSse(response)
        response.write(sse(first))
      },
    })
    const token = await fixture.login()
    const abort = new AbortController()
    try {
      const response = await fixture.chat(token, { ...TEXT_REQUEST, stream: true }, abort.signal)
      expectSse(response)
      const frames = readSse(response)
      try {
        const head = await frames.next()
        assert(!head.done)
        expect(parseFrame(head.value)).toEqual(first)
        abort.abort()
        expect(await Promise.race([closed.promise, delay(4_000, false, { ref: false })])).toBe(true)
      } finally {
        await frames.return(undefined).catch((error: unknown) => {
          if (!(error instanceof Error) || error.name !== 'AbortError') throw error
        })
      }
    } finally {
      abort.abort()
    }

    holdBeforeHeaders = true
    const preHeaderAbort = new AbortController()
    const pending = fixture.chat(token, TEXT_REQUEST, preHeaderAbort.signal)
    await beforeHeadersReached.promise
    preHeaderAbort.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(await Promise.race([beforeHeadersClosed.promise, delay(4_000, false, { ref: false })])).toBe(true)
  }, 10_000)

  it('T48 keeps simultaneous streams for the same account isolated until DONE', async () => {
    const bothStarted = Promise.withResolvers<undefined>()
    let started = 0
    const fixture = await chatFixture({
      async reply(response, call) {
        assert(typeof call.body === 'object' && call.body !== null && 'messages' in call.body && Array.isArray(call.body.messages))
        const prompt: unknown = call.body.messages[0]
        assert(typeof prompt === 'object' && prompt !== null && 'content' in prompt && typeof prompt.content === 'string')
        startSse(response)
        response.write(sse(chunk(prompt.content + '-1')))
        started += 1
        if (started === 2) bothStarted.resolve(undefined)
        await bothStarted.promise
        if (!response.destroyed) {
          response.end(sse(chunk(prompt.content + '-2')) + sse(chunk(prompt.content + '-3', 'stop')) + sse('[DONE]'))
        }
      },
    })

    const token = await fixture.login()
    try {
      const results = await Promise.allSettled(['q1', 'q2'].map(async (content) => {
        const response = await fixture.chat(token, { model: 'A', stream: true, messages: [{ role: 'user', content }] })
        expectSse(response)
        const data = await remainingFrames(readSse(response))
        expectSafeWire(fixture, response, data.join('\n'))
        return data.map(parseFrame)
      }))
      for (const result of results) if (result.status === 'rejected') throw result.reason
      expect(results).toEqual([
        { status: 'fulfilled', value: [chunk('q1-1'), chunk('q1-2'), chunk('q1-3', 'stop'), '[DONE]'] },
        { status: 'fulfilled', value: [chunk('q2-1'), chunk('q2-2'), chunk('q2-3', 'stop'), '[DONE]'] },
      ])
      expect(fixture.calls).toHaveLength(2)
    } finally {
      bothStarted.resolve(undefined)
    }
  }, 10_000)

  it('applies streaming backpressure, resumes on drain, and aborts on close or idle timeout', async () => {
    const firstChunk = chunk('背压首段')
    const secondChunk = chunk('背压次段', 'stop')
    const upstream = createServer((request, response) => {
      const bytes: Buffer[] = []
      request.on('data', (part: Buffer) => { bytes.push(part) })
      request.on('end', () => {
        const payload = JSON.parse(Buffer.concat(bytes).toString('utf8')) as {
          messages?: Array<{ content?: string }>
        }
        const mode = payload.messages?.[0]?.content
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.flushHeaders()
        if (mode === 'hold-error') {
          response.write(sse({ error: { message: 'stream failure' } }))
          return
        }
        if (mode === 'tail-close') {
          response.end('data: ' + JSON.stringify(chunk('尾段')))
          return
        }
        if (mode === 'trailing-close') {
          response.end('data: ' + JSON.stringify(chunk('尾段')) + '\n')
          return
        }
        response.write(sse(firstChunk))
        if (mode === 'drain') response.end(sse(secondChunk) + sse('[DONE]'))
      })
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

    const db = await openEnterpriseDb({
      dbPath: ':memory:',
      bootstrapAdminUsername: 'u1001',
      bootstrapAdminPassword: randomBytes(24).toString('base64url'),
    })
    onTestFinished(() => { if (db.isOpen) db.close() })
    db.exec("UPDATE users SET role = 'user', department = 'D1', must_change_password = 0 WHERE username = 'u1001'")
    const user = db.prepare("SELECT id, company_id AS companyId FROM users WHERE username = 'u1001'").get() as {
      id: string
      companyId: string
    }
    db.prepare(`
      INSERT INTO models (
        id, upstream_base_url, upstream_api_key, upstream_model, context_length,
        supports_tools, supports_image, supports_reasoning, status, visibility, updated_at
      ) VALUES ('A', ?, 'sk-backpressure', 'fixture-a', 64000, 1, 0, 0, 'online', 'all', ?)
    `).run('http://127.0.0.1:' + String(address.port) + '/v1', START)
    const logs: Array<Record<string, unknown>> = []
    const proxy = new ProxyService(db, () => 100, {
      info: (_format, details) => { logs.push(details as Record<string, unknown>) },
    }, () => START)
    onTestFinished(() => proxy.close())
    const caller = {
      userId: brandString<EnterpriseUserId>(user.id),
      companyId: brandString<EnterpriseCompanyId>(user.companyId),
      clientKeyId: brandString<ClientKeyId>('ck_backpressure_0001'),
    }

    const makeResponse = (mode: 'drain' | 'close' | 'timeout' | 'close-error' | 'tail-close' | 'trailing-close') => {
      const res = new ServerResponse(new IncomingMessage(new Socket()))
      const state = { status: 0, writes: [] as string[], ended: false, stalled: false }
      Object.assign(res, {
        writeHead(status: number) { state.status = status; return res },
        flushHeaders() {},
        write(chunk: string | Uint8Array) {
          state.writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
          if (mode === 'trailing-close') {
            if (state.writes.length === 2) {
              res.emit('close')
              return false
            }
            return true
          }
          if (!state.stalled) {
            state.stalled = true
            if (mode === 'drain') setTimeout(() => { res.emit('drain') }, 10)
            if (mode === 'close' || mode === 'close-error' || mode === 'tail-close') res.emit('close')
            return false
          }
          return true
        },
        end() { state.ended = true; return res },
      })
      return { res, state }
    }

    const drained = makeResponse('drain')
    await proxy.proxyChatCompletion(drained.res, caller, {
      model: 'A', stream: true, messages: [{ role: 'user', content: 'drain' }],
    })
    expect(drained.state.status).toBe(200)
    expect(drained.state.writes.join('')).toContain('背压首段')
    expect(drained.state.writes.join('')).toContain('背压次段')
    expect(drained.state.ended).toBe(true)
    expect(logs.at(-1)).toMatchObject({ status: 200, stream: true })

    const closed = makeResponse('close')
    await proxy.proxyChatCompletion(closed.res, caller, {
      model: 'A', stream: true, messages: [{ role: 'user', content: 'hold' }],
    })
    expect(closed.state.ended).toBe(false)
    expect(logs.at(-1)).toMatchObject({ status: 499 })

    const closedError = makeResponse('close-error')
    await proxy.proxyChatCompletion(closedError.res, caller, {
      model: 'A', stream: true, messages: [{ role: 'user', content: 'hold-error' }],
    })
    expect(closedError.state.ended).toBe(false)
    expect(logs.at(-1)).toMatchObject({ status: 499 })

    const timedOut = makeResponse('timeout')
    await proxy.proxyChatCompletion(timedOut.res, caller, {
      model: 'A', stream: true, messages: [{ role: 'user', content: 'hold' }],
    })
    expect(timedOut.state.ended).toBe(true)
    expect(logs.at(-1)).toMatchObject({ status: 502, code: 'upstream_error' })

    const tailClosed = makeResponse('tail-close')
    await proxy.proxyChatCompletion(tailClosed.res, caller, {
      model: 'A', stream: true, messages: [{ role: 'user', content: 'tail-close' }],
    })
    expect(tailClosed.state.ended).toBe(false)
    expect(logs.at(-1)).toMatchObject({ status: 499 })

    const trailingClosed = makeResponse('trailing-close')
    await proxy.proxyChatCompletion(trailingClosed.res, caller, {
      model: 'A', stream: true, messages: [{ role: 'user', content: 'trailing-close' }],
    })
    expect(trailingClosed.state.ended).toBe(false)
    expect(logs.at(-1)).toMatchObject({ status: 499 })
  }, 10_000)

  it('aborts active upstream streams on proxy close and rejects subsequent requests with 503', async () => {
    const upstreamClosed = Promise.withResolvers<boolean>()
    const first = chunk('关闭前片段')
    const upstream = createServer((request, response) => {
      request.resume()
      response.once('close', () => { upstreamClosed.resolve(!response.writableFinished) })
      startSse(response)
      response.write(sse(first))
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

    const ctx = new Context()
    const passphrase = randomBytes(24).toString('base64url')
    const clientKey = randomBytes(32).toString('base64url')
    const db = await openEnterpriseDb({
      dbPath: ':memory:',
      bootstrapAdminUsername: 'u1001',
      bootstrapAdminPassword: passphrase,
    })
    db.exec("UPDATE users SET role = 'user', department = 'D1', must_change_password = 0 WHERE username = 'u1001'")
    db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
      VALUES ('ck_0000000000000001', 'Fixture', ?, ?, 'active', ?)
    `).run(createHash('sha256').update(clientKey).digest('hex'), clientKey.slice(-4), START)
    db.prepare(`
      INSERT INTO models (
        id, upstream_base_url, upstream_api_key, upstream_model, context_length,
        supports_tools, supports_image, supports_reasoning, status, visibility, updated_at
      ) VALUES ('A', ?, 'sk-close-test', 'fixture-a', 64000, 1, 0, 0, 'online', 'all', ?)
    `).run('http://127.0.0.1:' + String(address.port) + '/v1', START)

    const auth = new AuthService(db, () => START)
    const proxy = new ProxyService(db, () => readUpstreamTimeoutMs(db, 30_000), ctx.logger)
    const disposers: Array<() => void> = []
    onTestFinished(async () => {
      for (const dispose of disposers) dispose()
      try {
        await ctx.fiber.dispose()
      } finally {
        await proxy.close()
        await auth.close()
        if (db.isOpen) db.close()
      }
    })
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    disposers.push(
      ctx.webServer.register({ kind: 'exact', path: '/auth/login', auth: 'anonymous', handler: createLoginHandler(auth, 2_097_152) }),
      ...gatewayRoutes(db, proxy, 2_097_152, () => START, ctx.logger).map(route => ctx.webServer.register({ ...route, auth: 'anonymous' })),
    )

    const origin = ctx.webServer.getOrigin()
    const companyId = db.prepare("SELECT company_id FROM users WHERE username = 'u1001'").get()?.company_id
    assert(typeof companyId === 'string')
    const loginResponse = await fetch(origin + '/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ username: 'u1001', password: passphrase, companyId }),
    })
    expect(loginResponse.status).toBe(200)
    const loginBody: unknown = await loginResponse.json()
    assert(typeof loginBody === 'object' && loginBody !== null && 'accessToken' in loginBody && typeof loginBody.accessToken === 'string')
    const accessToken = loginBody.accessToken

    const send = (stream: boolean) => fetch(origin + CHAT_PATH, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        authorization: 'Bearer ' + accessToken,
        'x-dsh-client-key': clientKey,
      },
      body: JSON.stringify({ model: 'A', stream, messages: [{ role: 'user', content: 'close test' }] }),
    })

    const inFlight = await send(true)
    expectSse(inFlight)
    const frames = readSse(inFlight)
    try {
      const head = await frames.next()
      assert(!head.done)
      expect(parseFrame(head.value)).toEqual(first)

      const closing = proxy.close()
      const rejected = await send(false)
      expect(rejected.status).toBe(503)
      expect(await rejected.json()).toEqual({ error: { code: 'service_unavailable', message: '服务暂时不可用' } })
      await closing

      expect(await Promise.race([upstreamClosed.promise, delay(4_000, false, { ref: false })])).toBe(true)
      const rest = await remainingFrames(frames)
      expect(rest.map(parseFrame)).toEqual([UPSTREAM_ERROR, '[DONE]'])
    } finally {
      await frames.return(undefined)
    }
  }, 10_000)

  it('T11 strips unknown, null, and non-allowlisted fields without injecting max_tokens', async () => {
    const fixture = await chatFixture()
    const token = await fixture.login()
    fixture.writeModel('UPDATE models SET max_output_tokens = ? WHERE id = ?', '2048', 'A')
    const messages = [{ role: 'user', content: '白名单' }]
    const stripped = await fixture.chat(token, {
      model: 'A', messages, temperature: null, unknown_field: 'drop', max_tokens: null,
      service_tier: 'auto', store: true, metadata: { tenant: 'drop' }, audio: { voice: 'alloy' },
      web_search_options: { search_context_size: 'low' },
      reasoning_effort: 'high', thinking: { type: 'enabled' }, chat_template_kwargs: { enable_thinking: true },
      thinking_token_budget: 2048, enable_thinking: true,
    })
    expect(stripped.status).toBe(200)
    await stripped.text()
    expect(fixture.calls[0]?.body).toEqual({
      model: 'fixture-provider-a', messages,
      reasoning_effort: 'high', thinking: { type: 'enabled' }, chat_template_kwargs: { enable_thinking: true },
      thinking_token_budget: 2048, enable_thinking: true,
    })
    const completionOnly = await fixture.chat(token, {
      model: 'A', messages: [{ role: 'user', content: '显式上限' }], max_completion_tokens: 8,
    })
    expect(completionOnly.status).toBe(200)
    await completionOnly.text()
    expect(fixture.calls[1]?.body).toEqual({
      model: 'fixture-provider-a', messages: [{ role: 'user', content: '显式上限' }], max_completion_tokens: 8,
    })
    const omitted = await fixture.chat(token, {
      model: 'A', messages: [{ role: 'user', content: '未传上限' }],
    })
    expect(omitted.status).toBe(200)
    await omitted.text()
    expect(fixture.calls[2]?.body).toEqual({
      model: 'fixture-provider-a', messages: [{ role: 'user', content: '未传上限' }],
    })
  })

  it('S-7 forwards assistant tool_calls content null plus stream, tools, and thinking through the allowlist', async () => {
    const fixture = await chatFixture({
      reply(response) {
        startSse(response)
        response.write(sse(chunk('工具转发')))
        response.end(sse('[DONE]'))
      },
    })
    const token = await fixture.login()
    const body = {
      model: 'A',
      stream: true,
      thinking: { type: 'enabled' },
      tools: [{
        type: 'function',
        function: {
          name: 'lookup', description: 'Lookup a record',
          parameters: { type: 'object', properties: { id: { type: 'string' } } },
        },
      }],
      messages: [
        { role: 'user', content: '查询记录' },
        {
          role: 'assistant', content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"id":"1"}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '记录内容' },
      ],
    }
    const response = await fixture.chat(token, body)
    expect(response.status).toBe(200)
    const frames = await remainingFrames(readSse(response))
    expect(frames.map(parseFrame)).toEqual([chunk('工具转发'), '[DONE]'])
    expect(fixture.calls[0]?.body).toEqual({
      ...body,
      model: 'fixture-provider-a',
      stream_options: { include_usage: true },
    })
  })

  it('T11 maps a 204 non-streaming upstream body to a safe 502', async () => {
    const fixture = await chatFixture({
      reply(response) {
        response.writeHead(204)
        response.end()
      },
    })
    const response = await fixture.chat(await fixture.login(), TEXT_REQUEST)
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual(UPSTREAM_ERROR)
  })

  it('T11 accepts a 3 MiB /v1/chat/completions body with the lifted 16 MiB default and honors env overrides', async () => {
    const fixture = await chatFixture()
    const token = await fixture.login()
    const content = 'x'.repeat(3 * 1024 * 1024)
    const large = await fixture.chat(token, { model: 'A', messages: [{ role: 'user', content }] })
    expect(large.status).toBe(200)
    await large.text()
    expect((fixture.calls[0]?.body as { messages: Array<{ content: string }> }).messages[0]?.content).toHaveLength(content.length)

    vi.stubEnv('DSH_GATEWAY_MAX_JSON_BODY_BYTES', '256')
    onTestFinished(() => { vi.unstubAllEnvs() })
    const restricted = await chatFixture()
    const restrictedToken = await restricted.login()
    const rejected = await restricted.chat(restrictedToken, {
      model: 'A', messages: [{ role: 'user', content: 'y'.repeat(512) }],
    })
    expect(rejected.status).toBe(400)
    await rejected.arrayBuffer()
    expect(restricted.calls).toHaveLength(0)
  })

  it('T12 aborts an unterminated SSE stream at the 4 MiB hard limit with a safe error frame', async () => {
    const closed = Promise.withResolvers<boolean>()
    const fixture = await chatFixture({
      async reply(response) {
        startSse(response)
        response.once('close', () => { closed.resolve(!response.writableFinished) })
        const block = 'a'.repeat(64 * 1024)
        try {
          for (let sent = 0; sent <= 5 * 1024 * 1024 && !response.destroyed; sent += block.length) {
            if (!response.write(block)) {
              await new Promise<void>((resolveDrain) => {
                const cleanup = (): void => {
                  response.off('drain', onDrain)
                  response.off('close', onClose)
                }
                const onDrain = (): void => { cleanup(); resolveDrain() }
                const onClose = (): void => { cleanup(); resolveDrain() }
                response.once('drain', onDrain)
                response.once('close', onClose)
              })
            }
          }
          if (!response.destroyed) response.end()
        } catch {
          // The proxy aborted the connection after exceeding the line cap.
        }
      },
    })
    const token = await fixture.login()
    const response = await fixture.chat(token, { ...TEXT_REQUEST, stream: true })
    expectSse(response)
    const frames = await remainingFrames(readSse(response))
    expect(frames.map(parseFrame)).toEqual([UPSTREAM_ERROR, '[DONE]'])
    expect(await closed.promise).toBe(true)
  }, 10_000)
})

describe('gateway body limits and upstream payload filtering', () => {
  it('resolves the gateway JSON body limit from env and configured defaults', () => {
    expect(DEFAULT_GATEWAY_MAX_JSON_BODY_BYTES).toBe(16_777_216)
    expect(DEFAULT_MAX_SSE_LINE_BYTES).toBe(4 * 1024 * 1024)
    expect(DEFAULT_MAX_NON_STREAMING_RESPONSE_BYTES).toBe(16 * 1024 * 1024)
    expect(resolveGatewayMaxJsonBodyBytes(2_097_152, undefined)).toBe(16_777_216)
    expect(resolveGatewayMaxJsonBodyBytes(128, undefined)).toBe(128)
    expect(resolveGatewayMaxJsonBodyBytes(2_097_152, ' 1234 ')).toBe(1234)
    expect(resolveGatewayMaxJsonBodyBytes(2_097_152, '0')).toBe(16_777_216)
    expect(resolveGatewayMaxJsonBodyBytes(128, 'abc')).toBe(128)
    expect(resolveGatewayMaxJsonBodyBytes(128, '9'.repeat(20))).toBe(128)
  })

  it('enforces non-streaming, SSE line, and unsupported stream_options cache limits', async () => {
    const nonStreamClosed = Promise.withResolvers<boolean>()
    let injectedAttempts = 0
    const upstream = createServer((request, response) => {
      const parts: Buffer[] = []
      request.on('data', (part: Buffer) => { parts.push(part) })
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(parts).toString('utf8')) as {
          messages?: Array<{ content?: string }>
          stream_options?: unknown
        }
        const mode = body.messages?.[0]?.content
        if (mode === 'nonstream-big') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.once('close', () => { nonStreamClosed.resolve(!response.writableFinished) })
          response.write('x'.repeat(64))
          return
        }
        if (mode === 'nonstream-204') {
          response.writeHead(204)
          response.end()
          return
        }
        if (mode === 'sse-line-big') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write('data: ' + 'b'.repeat(512) + '\n\n')
          return
        }
        if (mode === 'sse-pending-big') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write('c'.repeat(512))
          return
        }
        if (mode === 'sse-final-big') {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(Buffer.concat([Buffer.from('d'.repeat(254)), Buffer.from([0xc3])]))
          response.end()
          return
        }
        if (mode === 'cache') {
          if (body.stream_options !== undefined) {
            injectedAttempts += 1
            replyJson(response, 400, { error: { message: 'unknown field stream_options' } })
            return
          }
          startSse(response)
          response.write(sse(chunk('cache-ok')))
          response.end(sse('[DONE]'))
          return
        }
        replyJson(response, 200, COMPLETION)
      })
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
    const upstreamBase = 'http://127.0.0.1:' + String(address.port) + '/v1'

    const db = await openEnterpriseDb({
      dbPath: ':memory:', bootstrapAdminUsername: 'u1001',
      bootstrapAdminPassword: randomBytes(24).toString('base64url'),
    })
    onTestFinished(() => { if (db.isOpen) db.close() })
    db.exec("UPDATE users SET role = 'user', department = 'D1', must_change_password = 0 WHERE username = 'u1001'")
    const user = db.prepare("SELECT id, company_id AS companyId FROM users WHERE username = 'u1001'").get() as {
      id: string
      companyId: string
    }
    const insert = db.prepare(`
      INSERT INTO models (
        id, upstream_base_url, upstream_api_key, upstream_model, context_length,
        supports_tools, supports_image, supports_reasoning, status, visibility, updated_at
      ) VALUES (?, ?, 'sk-limits', ?, 64000, 1, 0, 0, 'online', 'all', ?)
    `)
    insert.run('A', upstreamBase, 'fixture-a', START)
    insert.run('B', upstreamBase, 'fixture-b', START)
    let now = START
    const logs: Array<Record<string, unknown>> = []
    const proxy = new ProxyService(db, () => 500, {
      info: (_format, details) => { logs.push(details as Record<string, unknown>) },
    }, () => now, {
      maxSseLineBytes: 256,
      maxNonStreamingResponseBytes: 32,
      maxUnsupportedStreamOptions: 1,
      unsupportedStreamOptionsTtlMs: 1000,
    })
    onTestFinished(() => proxy.close())
    const caller = {
      userId: brandString<EnterpriseUserId>(user.id),
      companyId: brandString<EnterpriseCompanyId>(user.companyId),
      clientKeyId: brandString<ClientKeyId>('ck_limits_0001'),
    }
    const makeResponse = () => {
      const res = new ServerResponse(new IncomingMessage(new Socket()))
      const state = { status: 0, body: '' }
      Object.assign(res, {
        writeHead(status: number) { state.status = status; return res },
        flushHeaders() {},
        write(chunk: string | Uint8Array) {
          state.body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
          return true
        },
        end(chunk?: string | Uint8Array) {
          if (chunk !== undefined) state.body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
          return res
        },
      })
      return { res, state }
    }
    const run = async (body: object) => {
      const { res, state } = makeResponse()
      await proxy.proxyChatCompletion(res, caller, body)
      return state
    }

    await run({ model: 'A', messages: [{ role: 'user', content: 'nonstream-big' }] })
    expect(logs.at(-1)).toMatchObject({ status: 502, code: 'upstream_error' })
    expect(await nonStreamClosed.promise).toBe(true)

    const empty = await run({ model: 'A', messages: [{ role: 'user', content: 'nonstream-204' }] })
    expect(empty.status).toBe(502)

    for (const mode of ['sse-line-big', 'sse-pending-big', 'sse-final-big']) {
      const state = await run({ model: 'A', stream: true, messages: [{ role: 'user', content: mode }] })
      expect(state.body, mode).toContain('upstream_error')
      expect(state.body, mode).toContain('[DONE]')
      expect(logs.at(-1), mode).toMatchObject({ status: 502, code: 'upstream_error' })
    }

    const cacheRequest = (model: string) => run({
      model, stream: true, messages: [{ role: 'user', content: 'cache' }],
    })
    // 1. First A request probes stream_options, gets 400, and caches the fallback.
    expect((await cacheRequest('A')).body).toContain('cache-ok')
    expect(injectedAttempts).toBe(1)
    // 2. Within the TTL, A hits the cache and does not inject stream_options.
    expect((await cacheRequest('A')).body).toContain('cache-ok')
    expect(injectedAttempts).toBe(1)
    // 3. Still within the TTL, B probes and evicts A from the size-1 cache.
    expect((await cacheRequest('B')).body).toContain('cache-ok')
    expect(injectedAttempts).toBe(2)
    // 4. Without advancing the clock, A is no longer cached and probes again.
    expect((await cacheRequest('A')).body).toContain('cache-ok')
    expect(injectedAttempts).toBe(3)
    // 5. Crossing the TTL expires A's entry, forcing one more probe.
    now += 1_001
    expect((await cacheRequest('A')).body).toContain('cache-ok')
    expect(injectedAttempts).toBe(4)
  }, 10_000)
})
