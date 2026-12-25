/** Exercise token usage capture, migration-backed storage, reporting, filters, CSV export, and admin guards. */
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, describe, expect, it, onTestFinished } from 'vitest'
import { hashPassword } from '../src/crypto/password.ts'
import { readGatewayUsageIdentity, recordTokenUsage } from '../src/db/token-usage-repository.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer from '../src/index.ts'
import {
  estimatePromptTokens, estimateResponseCompletionTokens, estimateTokensFromText,
} from '../src/services/token-usage-estimator.ts'

const START = Date.UTC(2025, 0, 10, 4, 0, 0)

const C1 = 'cmp_usage_c1'
const C2 = 'cmp_usage_c2'
const D1 = 'dept_usage_c1_d1'
const D2 = 'dept_usage_c1_d2'
const D3 = 'dept_usage_c2_d3'
const U1 = 'usr_10000000000000000000000000000001'
const U2 = 'usr_10000000000000000000000000000002'

interface UpstreamCall {
  headers: IncomingHttpHeaders
  body: unknown
}

type Reply = (response: ServerResponse, call: UpstreamCall) => void | Promise<void>

interface TokenUsageRow {
  dayKey: string
  companyId: string
  departmentId: string
  userId: string
  modelId: string
  modelDisplayName: string
  companyNameSnapshot: string
  departmentNameSnapshot: string
  requestCount: number
  exactRequestCount: number
  estimatedRequestCount: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  firstRequestAt: number
  lastRequestAt: number
}

interface UsageReportBody {
  summary: {
    totalTokens: number
    promptTokens: number
    completionTokens: number
    requestCount: number
    exactRequestCount: number
    estimatedRequestCount: number
    activeCompanyCount: number
    activeDepartmentCount: number
    activeUserCount: number
  }
  companies: Array<{
    companyId: string
    companyName: string
    promptTokens: number
    completionTokens: number
    totalTokens: number
    requestCount: number
    sharePercent: number
    activeUserCount: number
    departments: Array<{
      departmentId: string
      departmentName: string
      promptTokens: number
      completionTokens: number
      totalTokens: number
      requestCount: number
      sharePercentWithinCompany: number
      activeUserCount: number
    }>
  }>
  models: Array<{
    modelId: string
    displayName: string
    promptTokens: number
    completionTokens: number
    totalTokens: number
    requestCount: number
    exactRequestCount: number
    estimatedRequestCount: number
    sharePercent: number
  }>
  dailyTrend: Array<{
    dayKey: string
    promptTokens: number
    completionTokens: number
    totalTokens: number
    requestCount: number
  }>
  availableModels: Array<{ modelId: string; displayName: string }>
}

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

function streamChunk(content: string, usage: object | null = null): object {
  return {
    id: 'chatcmpl-usage-fixture',
    object: 'chat.completion.chunk',
    created: 1_763_600_000,
    model: 'upstream-a',
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
    usage,
  }
}

function completion(content = '公开答复', usage: object | null = { prompt_tokens: 9, completion_tokens: 3 }): object {
  const body: Record<string, unknown> = {
    id: 'chatcmpl-usage-fixture',
    object: 'chat.completion',
    created: 1_763_600_000,
    model: 'upstream-a',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  }
  if (usage !== null) body['usage'] = usage
  return body
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-token-usage-'))
  const ctx = new Context()
  const calls: UpstreamCall[] = []
  const upstreamKey = randomBytes(32).toString('base64url')
  let reply: Reply = (response) => { replyJson(response, 200, completion()) }
  const upstream = createServer((request, response) => {
    const receive = async (): Promise<void> => {
      const chunks: Buffer[] = []
      for await (const part of request as AsyncIterable<Buffer>) chunks.push(part)
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const call: UpstreamCall = { headers: request.headers, body }
      calls.push(call)
      await reply(response, call)
    }
    void receive().catch(() => {
      if (response.headersSent) response.destroy()
      else replyJson(response, 500, { error: { code: 'fixture_rejected' } })
    })
  })
  onTestFinished(async () => {
    try {
      if (upstream.listening) {
        await new Promise<void>((resolve, reject) => {
          upstream.close((error) => {
            if (error === undefined) resolve()
            else reject(error)
          })
          upstream.closeAllConnections()
        })
      }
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

  const adminPassword = randomBytes(24).toString('base64url')
  const memberPassword = randomBytes(24).toString('base64url')
  const memberHash = hashPassword(memberPassword)
  const clientKey = randomBytes(32).toString('base64url')
  const dbPath = join(root, 'enterprise.sqlite')
  const dbConfig = { dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: adminPassword }
  {
    using db = await openEnterpriseDb(dbConfig)
    db.exec("UPDATE users SET must_change_password = 0 WHERE username = 'admin'")
    db.exec(`
      INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at) VALUES
        ('${C1}', '甲单位', NULL, 0, ${START}, ${START}),
        ('${C2}', '乙单位', NULL, 0, ${START}, ${START})
    `)
    db.exec(`
      INSERT INTO departments (id, company_id, name, sort_order, created_at, updated_at) VALUES
        ('${D1}', '${C1}', '甲部门一', 0, ${START}, ${START}),
        ('${D2}', '${C1}', '甲部门二', 0, ${START}, ${START}),
        ('${D3}', '${C2}', '乙部门一', 0, ${START}, ${START})
    `)
    const insertUser = db.prepare(`
      INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash,
        role, status, must_change_password, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'user', 'active', 0, ?, ?)
    `)
    insertUser.run(U1, 'u1001', '张三', 'u1001', C1, '甲单位', D1, '甲部门一', memberHash, START, START)
    insertUser.run(U2, 'u2001', '李四', 'u2001', C2, '乙单位', D3, '乙部门一', memberHash, START, START)
    db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
      VALUES ('ck_usage_0000000001', 'Fixture', ?, ?, 'active', ?)
    `).run(createHash('sha256').update(clientKey).digest('hex'), clientKey.slice(-4), START)
    const insertModel = db.prepare(`
      INSERT INTO models (
        id, display_name, upstream_base_url, upstream_api_key, upstream_model, context_length,
        supports_tools, supports_image, supports_reasoning, status, visibility, updated_at
      ) VALUES (?, ?, ?, ?, ?, 64000, 1, 1, 0, 'online', 'all', ?)
    `)
    insertModel.run('A', '模型 A', upstreamOrigin + '/v1', upstreamKey, 'upstream-a', START)
    insertModel.run('B', '模型 B', upstreamOrigin + '/v1', upstreamKey, 'upstream-b', START)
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

  function request(path: string, method = 'GET', token?: string, body?: object): Promise<Response> {
    const headers = new Headers()
    if (token !== undefined) headers.set('authorization', 'Bearer ' + token)
    if (body !== undefined) headers.set('content-type', 'application/json')
    return fetch(origin + path, { method, headers, body: body === undefined ? null : JSON.stringify(body) })
  }

  async function loginAdmin(): Promise<string> {
    const response = await request('/admin/api/login', 'POST', undefined, { username: 'admin', password: adminPassword })
    expect(response.status).toBe(200)
    const body = await response.json() as { accessToken?: unknown }
    assert(typeof body.accessToken === 'string')
    return body.accessToken
  }

  async function loginClient(username: 'u1001' | 'u2001' = 'u1001'): Promise<string> {
    const response = await request('/auth/login', 'POST', undefined, {
      username,
      password: memberPassword,
      companyId: username === 'u1001' ? C1 : C2,
    })
    expect(response.status).toBe(200)
    const body = await response.json() as { accessToken?: unknown }
    assert(typeof body.accessToken === 'string')
    return body.accessToken
  }

  function chat(token: string, body: object): Promise<Response> {
    return fetch(origin + '/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        accept: 'stream' in body && body.stream === true ? 'text/event-stream' : 'application/json',
        authorization: 'Bearer ' + token,
        'x-dsh-client-key': clientKey,
      },
      body: JSON.stringify(body),
    })
  }

  function useDb<Result>(run: (db: DatabaseSync) => Result): Result {
    using db = new DatabaseSync(dbPath, { timeout: 5_000 })
    return run(db)
  }

  function readRows<Row>(sql: string, ...params: Array<string | number | null>): Row[] {
    using db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 })
    return db.prepare(sql).all(...params) as Row[]
  }

  return {
    origin, dbPath, calls, upstreamOrigin, clientKey,
    request, loginAdmin, loginClient, chat, useDb, readRows,
    setReply(next: Reply) { reply = next },
    advance(ms: number) { now += ms },
    currentTime() { return now },
  }
}

const ROW_COLUMNS = `
  day_key AS dayKey, company_id AS companyId, department_id AS departmentId, user_id AS userId,
  model_id AS modelId, model_display_name AS modelDisplayName,
  company_name_snapshot AS companyNameSnapshot, department_name_snapshot AS departmentNameSnapshot,
  request_count AS requestCount, exact_request_count AS exactRequestCount, estimated_request_count AS estimatedRequestCount,
  prompt_tokens AS promptTokens, completion_tokens AS completionTokens, total_tokens AS totalTokens,
  first_request_at AS firstRequestAt, last_request_at AS lastRequestAt
`

function usageRows(server: Awaited<ReturnType<typeof fixture>>, where = '1 = 1'): TokenUsageRow[] {
  return server.readRows<TokenUsageRow>('SELECT ' + ROW_COLUMNS + ' FROM token_usage_daily WHERE ' + where + ' ORDER BY day_key, company_id, department_id, user_id, model_id')
}

async function expectError(response: Response, status: number, code: string, field?: string): Promise<void> {
  expect(response.status).toBe(status)
  expect(await response.json()).toEqual({
    error: { code, message: expect.any(String) as string, ...(field === undefined ? {} : { field }) },
  })
}

describe('gateway token usage capture', () => {
  it('records non-streaming exact usage, computes missing total_tokens, and accumulates atomically', async () => {
    const server = await fixture()
    const token = await server.loginClient()
    const response = await server.chat(token, { model: 'A', messages: [{ role: 'user', content: '你好' }] })
    expect(response.status).toBe(200)
    await response.json()

    expect(usageRows(server)).toEqual([{
      dayKey: '2025-01-10',
      companyId: C1,
      departmentId: D1,
      userId: U1,
      modelId: 'A',
      modelDisplayName: '模型 A',
      companyNameSnapshot: '甲单位',
      departmentNameSnapshot: '甲部门一',
      requestCount: 1,
      exactRequestCount: 1,
      estimatedRequestCount: 0,
      promptTokens: 9,
      completionTokens: 3,
      totalTokens: 12,
      firstRequestAt: START,
      lastRequestAt: START,
    }])

    server.advance(1_000)
    const second = await server.chat(token, { model: 'A', messages: [{ role: 'user', content: '再问一次' }] })
    expect(second.status).toBe(200)
    await second.json()
    expect(usageRows(server)).toEqual([{
      dayKey: '2025-01-10',
      companyId: C1,
      departmentId: D1,
      userId: U1,
      modelId: 'A',
      modelDisplayName: '模型 A',
      companyNameSnapshot: '甲单位',
      departmentNameSnapshot: '甲部门一',
      requestCount: 2,
      exactRequestCount: 2,
      estimatedRequestCount: 0,
      promptTokens: 18,
      completionTokens: 6,
      totalTokens: 24,
      firstRequestAt: START,
      lastRequestAt: START + 1_000,
    }])
  })

  it('injects stream_options.include_usage and records the last valid streaming usage frame', async () => {
    const server = await fixture()
    server.setReply((response) => {
      startSse(response)
      response.write(sse(streamChunk('流式', null)))
      response.write(sse(streamChunk('答复')))
      response.write(sse({
        id: 'chatcmpl-usage-fixture', object: 'chat.completion.chunk', created: 1_763_600_000,
        model: 'upstream-a', choices: [],
        usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
      }))
      response.end(sse('[DONE]'))
    })
    const token = await server.loginClient()
    const response = await server.chat(token, {
      model: 'A', stream: true, messages: [{ role: 'user', content: '流式测试' }],
    })
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toContain('"content":"流式"')
    expect(text).toContain('"content":"答复"')
    expect(text).toContain('[DONE]')
    expect(server.calls).toHaveLength(1)
    expect(server.calls[0]?.body).toMatchObject({
      model: 'upstream-a',
      stream: true,
      stream_options: { include_usage: true },
    })
    expect(usageRows(server)).toMatchObject([{
      modelId: 'A', requestCount: 1, exactRequestCount: 1, estimatedRequestCount: 0,
      promptTokens: 20, completionTokens: 8, totalTokens: 28,
    }])
  })

  it('strips stream_options after an HTTP 400, retries transparently, and remembers the upstream', async () => {
    const server = await fixture()
    server.setReply((response, call) => {
      const body = call.body as Record<string, unknown>
      if ('stream_options' in body) {
        replyJson(response, 400, { error: { message: 'unknown field stream_options' } })
        return
      }
      startSse(response)
      response.write(sse(streamChunk('重试成功')))
      response.end(sse('[DONE]'))
    })
    const token = await server.loginClient()
    const body = { model: 'A', stream: true, messages: [{ role: 'user', content: '兼容测试' }] }
    const first = await server.chat(token, body)
    expect(first.status).toBe(200)
    const firstText = await first.text()
    expect(firstText).toContain('重试成功')
    expect(firstText).not.toContain('upstream_error')
    expect(server.calls).toHaveLength(2)
    expect(server.calls[0]?.body).toMatchObject({ stream_options: { include_usage: true } })
    expect('stream_options' in (server.calls[1]?.body as Record<string, unknown>)).toBe(false)

    server.advance(1_000)
    const second = await server.chat(token, body)
    expect(second.status).toBe(200)
    await second.text()
    expect(server.calls).toHaveLength(3)
    expect('stream_options' in (server.calls[2]?.body as Record<string, unknown>)).toBe(false)
    expect(usageRows(server)).toMatchObject([{
      modelId: 'A', requestCount: 2, exactRequestCount: 0, estimatedRequestCount: 2,
      firstRequestAt: START, lastRequestAt: START + 1_000,
    }])
  })

  it('re-probes after the one hour unsupported stream_options cache TTL expires', async () => {
    const server = await fixture()
    server.setReply((response, call) => {
      const body = call.body as Record<string, unknown>
      if ('stream_options' in body) {
        replyJson(response, 400, { error: { message: 'unknown field stream_options' } })
        return
      }
      startSse(response)
      response.write(sse(streamChunk('重试成功')))
      response.end(sse('[DONE]'))
    })
    const token = await server.loginClient()
    const body = { model: 'A', stream: true, messages: [{ role: 'user', content: 'TTL 测试' }] }
    const first = await server.chat(token, body)
    expect(first.status).toBe(200)
    await first.text()
    expect(server.calls).toHaveLength(2)
    expect(server.calls[0]?.body).toMatchObject({ stream_options: { include_usage: true } })
    expect('stream_options' in (server.calls[1]?.body as Record<string, unknown>)).toBe(false)

    server.advance(3_600_000)
    const refreshedToken = await server.loginClient()
    const second = await server.chat(refreshedToken, body)
    expect(second.status).toBe(200)
    await second.text()
    expect(server.calls).toHaveLength(4)
    expect(server.calls[2]?.body).toMatchObject({ stream_options: { include_usage: true } })
    expect('stream_options' in (server.calls[3]?.body as Record<string, unknown>)).toBe(false)
  })

  it('does not remember a downgrade caused by a client-supplied stream_options field', async () => {
    const server = await fixture()
    server.setReply((response, call) => {
      const body = call.body as Record<string, unknown>
      if ('stream_options' in body) {
        replyJson(response, 400, { error: { message: 'unknown field stream_options' } })
        return
      }
      startSse(response)
      response.write(sse(streamChunk('客户端参数回退')))
      response.end(sse('[DONE]'))
    })
    const token = await server.loginClient()
    const explicit = await server.chat(token, {
      model: 'A', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: '显式参数' }],
    })
    expect(explicit.status).toBe(502)
    await explicit.text()

    const injected = await server.chat(token, {
      model: 'A', stream: true, messages: [{ role: 'user', content: '自动注入' }],
    })
    expect(injected.status).toBe(200)
    await injected.text()
    expect(server.calls).toHaveLength(3)
    expect(server.calls[0]?.body).toMatchObject({ stream_options: { include_usage: true } })
    expect(server.calls[1]?.body).toMatchObject({ stream_options: { include_usage: true } })
    expect('stream_options' in (server.calls[2]?.body as Record<string, unknown>)).toBe(false)
  })

  it('returns 502 without retrying when an HTTP 400 does not mention stream_options', async () => {
    const server = await fixture()
    server.setReply((response) => {
      replyJson(response, 400, { error: { message: 'context length exceeded' } })
    })
    const token = await server.loginClient()
    const response = await server.chat(token, {
      model: 'A', stream: true, messages: [{ role: 'user', content: '过长输入' }],
    })
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: { code: 'upstream_error', message: '上游模型服务异常' } })
    expect(server.calls).toHaveLength(1)
  })

  it('falls back to heuristic estimation when a non-streaming upstream omits usage', async () => {
    const server = await fixture()
    const replyBody = completion('这是模型给出的中文回答', null)
    server.setReply((response) => { replyJson(response, 200, replyBody) })
    const token = await server.loginClient()
    const requestBody = {
      model: 'A',
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: '请总结下面的中文内容' }],
      }],
      tools: [{
        type: 'function',
        function: {
          name: 'lookup',
          description: '查询知识库',
          parameters: { type: 'object', properties: { query: { type: 'string' } } },
        },
      }],
    }
    const response = await server.chat(token, requestBody)
    expect(response.status).toBe(200)
    await response.json()
    const promptTokens = estimatePromptTokens(requestBody)
    const completionTokens = estimateResponseCompletionTokens(replyBody as Record<string, unknown>)
    expect(promptTokens).toBeGreaterThan(0)
    expect(completionTokens).toBeGreaterThan(0)
    expect(usageRows(server)).toMatchObject([{
      modelId: 'A', requestCount: 1, exactRequestCount: 0, estimatedRequestCount: 1,
      promptTokens, completionTokens, totalTokens: promptTokens + completionTokens,
    }])
  })

  it('falls back to heuristic estimation when a streaming upstream omits usage', async () => {
    const server = await fixture()
    server.setReply((response) => {
      startSse(response)
      response.write(sse(streamChunk('你好', null)))
      response.write(sse(streamChunk('世界', null)))
      response.end(sse('[DONE]'))
    })
    const token = await server.loginClient()
    const requestBody = { model: 'A', stream: true, messages: [{ role: 'user', content: '中文输入' }] }
    const response = await server.chat(token, requestBody)
    expect(response.status).toBe(200)
    await response.text()
    const promptTokens = estimatePromptTokens(requestBody)
    const completionTokens = estimateTokensFromText('你好世界')
    expect(completionTokens).toBe(3)
    expect(usageRows(server)).toMatchObject([{
      modelId: 'A', requestCount: 1, exactRequestCount: 0, estimatedRequestCount: 1,
      promptTokens, completionTokens, totalTokens: promptTokens + completionTokens,
    }])
  })

  it('stores an empty department_id for a null users.department_id and accumulates without duplicate rows', async () => {
    const server = await fixture()
    server.useDb((db) => {
      db.exec('PRAGMA foreign_keys = OFF')
      db.exec('DROP TABLE users')
      db.exec('CREATE TABLE users (id TEXT PRIMARY KEY, company_id TEXT, company TEXT, department_id TEXT, department TEXT)')
      db.prepare("INSERT INTO users (id, company_id, company, department_id, department) VALUES ('usr_null_dept', ?, '甲单位', NULL, '')")
        .run(C1)
      const identity = readGatewayUsageIdentity(db, 'usr_null_dept')
      expect(identity).toEqual({ departmentId: '', companyName: '甲单位', departmentName: '' })
      const input = {
        dayKey: '2025-01-10',
        companyId: C1,
        departmentId: identity.departmentId,
        userId: 'usr_null_dept',
        modelId: 'A',
        modelDisplayName: '模型 A',
        companyNameSnapshot: identity.companyName,
        departmentNameSnapshot: identity.departmentName,
        requestCount: 1,
        exactRequestCount: 1,
        estimatedRequestCount: 0,
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        firstRequestAt: START,
        lastRequestAt: START,
      }
      recordTokenUsage(db, input)
      recordTokenUsage(db, { ...input, firstRequestAt: START + 1_000, lastRequestAt: START + 1_000 })
      const rows = db.prepare(`
        SELECT department_id AS departmentId, request_count AS requestCount, prompt_tokens AS promptTokens,
          total_tokens AS totalTokens, first_request_at AS firstRequestAt, last_request_at AS lastRequestAt
        FROM token_usage_daily WHERE user_id = 'usr_null_dept'
      `).all()
      expect(rows).toEqual([{
        departmentId: '', requestCount: 2, promptTokens: 20, totalTokens: 30,
        firstRequestAt: START, lastRequestAt: START + 1_000,
      }])
    })
  })
})

function seedUsageReport(db: DatabaseSync): void {
  const input = {
    modelDisplayName: '模型 A',
    companyNameSnapshot: '甲单位',
    departmentNameSnapshot: '甲部门一',
    requestCount: 1,
    exactRequestCount: 1,
    estimatedRequestCount: 0,
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
    firstRequestAt: START - 1_000,
    lastRequestAt: START - 1_000,
  }
  recordTokenUsage(db, {
    ...input, dayKey: '2025-01-10', companyId: C1, departmentId: D1, userId: 'usr_r1', modelId: 'A',
    requestCount: 2, exactRequestCount: 2, promptTokens: 100, completionTokens: 50, totalTokens: 150,
  })
  recordTokenUsage(db, {
    ...input, dayKey: '2025-01-10', companyId: C1, departmentId: D1, userId: 'usr_r1', modelId: 'B',
    modelDisplayName: '模型 B', requestCount: 1, exactRequestCount: 0, estimatedRequestCount: 1,
    promptTokens: 40, completionTokens: 10, totalTokens: 50,
  })
  recordTokenUsage(db, {
    ...input, dayKey: '2025-01-09', companyId: C1, departmentId: D2, userId: 'usr_r2', modelId: 'A',
    departmentNameSnapshot: '甲部门二', requestCount: 3, exactRequestCount: 3,
    promptTokens: 200, completionTokens: 100, totalTokens: 300,
  })
  recordTokenUsage(db, {
    ...input, dayKey: '2025-01-10', companyId: C2, departmentId: '', userId: 'usr_r3', modelId: 'A',
    companyNameSnapshot: '乙单位', departmentNameSnapshot: '', requestCount: 4, exactRequestCount: 4,
    promptTokens: 500, completionTokens: 200, totalTokens: 700,
  })
  recordTokenUsage(db, {
    ...input, dayKey: '2024-12-01', companyId: C2, departmentId: D3, userId: 'usr_r4', modelId: 'B',
    modelDisplayName: '模型 B', companyNameSnapshot: '乙单位', departmentNameSnapshot: '乙部门一',
    requestCount: 5, exactRequestCount: 5, promptTokens: 1000, completionTokens: 500, totalTokens: 1500,
  })
  recordTokenUsage(db, {
    ...input, dayKey: '2025-01-08', companyId: 'cmp_gone', departmentId: 'dept_gone', userId: 'usr_r5', modelId: '=M',
    modelDisplayName: '+模型', companyNameSnapshot: '=SUM(1,1)', departmentNameSnapshot: '@危险,部门',
    requestCount: 1, exactRequestCount: 0, estimatedRequestCount: 1, promptTokens: 10, completionTokens: 5, totalTokens: 15,
  })
}

describe('admin token usage report and CSV export', () => {
  it('guards both endpoints and rejects malformed query parameters', async () => {
    const server = await fixture()
    const adminToken = await server.loginAdmin()
    const memberToken = await server.loginClient()

    await expectError(await server.request('/admin/api/token-usage'), 401, 'unauthorized')
    await expectError(await server.request('/admin/api/token-usage', 'GET', 'not-a-token'), 401, 'unauthorized')
    await expectError(await server.request('/admin/api/token-usage', 'GET', memberToken), 401, 'unauthorized')
    await expectError(await server.request('/admin/api/token-usage/export.csv'), 401, 'unauthorized')
    await expectError(await server.request('/admin/api/token-usage/export.csv', 'GET', memberToken), 401, 'unauthorized')

    const method = await server.request('/admin/api/token-usage', 'POST', adminToken)
    expect(method.status).toBe(405)
    expect(method.headers.get('allow')).toBe('GET')
    expect((await server.request('/admin/api/token-usage', 'GET', adminToken)).status).toBe(200)
    const exportMethod = await server.request('/admin/api/token-usage/export.csv', 'POST', adminToken)
    expect(exportMethod.status).toBe(405)
    expect(exportMethod.headers.get('allow')).toBe('GET')

    await expectError(await server.request('/admin/api/token-usage?range=bogus', 'GET', adminToken), 400, 'invalid_request', 'range')
    await expectError(await server.request('/admin/api/token-usage?range=custom&endDate=2025-01-10', 'GET', adminToken), 400, 'invalid_request', 'startDate')
    await expectError(await server.request('/admin/api/token-usage?range=custom&startDate=2025-02-30&endDate=2025-03-01', 'GET', adminToken), 400, 'invalid_request', 'startDate')
    await expectError(await server.request('/admin/api/token-usage?range=custom&startDate=2025-01-10&endDate=2025-01-01', 'GET', adminToken), 400, 'invalid_request', 'endDate')
    await expectError(await server.request('/admin/api/token-usage/export.csv?range=custom', 'GET', adminToken), 400, 'invalid_request', 'startDate')
  })

  it('aggregates company and department drill-downs, model shares, daily trend, and filters', async () => {
    const server = await fixture()
    server.useDb(seedUsageReport)
    const adminToken = await server.loginAdmin()

    const response = await server.request(
      '/admin/api/token-usage?range=custom&startDate=2025-01-09&endDate=2025-01-10', 'GET', adminToken,
    )
    expect(response.status).toBe(200)
    const report = await response.json() as UsageReportBody
    expect(report.summary).toEqual({
      totalTokens: 1200, promptTokens: 840, completionTokens: 360,
      requestCount: 10, exactRequestCount: 9, estimatedRequestCount: 1,
      activeCompanyCount: 2, activeDepartmentCount: 3, activeUserCount: 3,
    })
    expect(report.companies.map(company => company.companyId)).toEqual([C2, C1])
    const c2 = report.companies[0]
    assert(c2 !== undefined)
    expect(c2).toMatchObject({
      companyId: C2, companyName: '乙单位', promptTokens: 500, completionTokens: 200,
      totalTokens: 700, requestCount: 4, sharePercent: 58.33, activeUserCount: 1,
    })
    expect(c2.departments).toEqual([{
      departmentId: '', departmentName: '直属 / 未分配部门', promptTokens: 500, completionTokens: 200,
      totalTokens: 700, requestCount: 4, sharePercentWithinCompany: 100, activeUserCount: 1,
    }])
    const c1 = report.companies[1]
    assert(c1 !== undefined)
    expect(c1).toMatchObject({
      companyId: C1, companyName: '甲单位', promptTokens: 340, completionTokens: 160,
      totalTokens: 500, requestCount: 6, sharePercent: 41.67, activeUserCount: 2,
    })
    expect(c1.departments.map(department => department.departmentId)).toEqual([D2, D1])
    expect(c1.departments).toEqual([
      {
        departmentId: D2, departmentName: '甲部门二', promptTokens: 200, completionTokens: 100,
        totalTokens: 300, requestCount: 3, sharePercentWithinCompany: 60, activeUserCount: 1,
      },
      {
        departmentId: D1, departmentName: '甲部门一', promptTokens: 140, completionTokens: 60,
        totalTokens: 200, requestCount: 3, sharePercentWithinCompany: 40, activeUserCount: 1,
      },
    ])
    expect(report.models).toEqual([
      {
        modelId: 'A', displayName: '模型 A', promptTokens: 800, completionTokens: 350, totalTokens: 1150,
        requestCount: 9, exactRequestCount: 9, estimatedRequestCount: 0, sharePercent: 95.83,
      },
      {
        modelId: 'B', displayName: '模型 B', promptTokens: 40, completionTokens: 10, totalTokens: 50,
        requestCount: 1, exactRequestCount: 0, estimatedRequestCount: 1, sharePercent: 4.17,
      },
    ])
    expect(report.dailyTrend).toEqual([
      { dayKey: '2025-01-09', promptTokens: 200, completionTokens: 100, totalTokens: 300, requestCount: 3 },
      { dayKey: '2025-01-10', promptTokens: 640, completionTokens: 260, totalTokens: 900, requestCount: 7 },
    ])
    expect(report.availableModels).toEqual([
      { modelId: 'A', displayName: '模型 A' },
      { modelId: 'B', displayName: '模型 B' },
    ])

    const today = await server.request('/admin/api/token-usage?range=today', 'GET', adminToken)
    expect((await today.json() as UsageReportBody).summary.totalTokens).toBe(900)

    const last30 = await server.request('/admin/api/token-usage?range=30d', 'GET', adminToken)
    expect((await last30.json() as UsageReportBody).summary.totalTokens).toBe(1215)

    const all = await server.request('/admin/api/token-usage?range=all', 'GET', adminToken)
    const allBody = await all.json() as UsageReportBody
    expect(allBody.summary.totalTokens).toBe(2715)
    expect(allBody.companies.map(company => company.companyId)).toContain('cmp_gone')

    const byModel = await server.request(
      '/admin/api/token-usage?range=custom&startDate=2025-01-09&endDate=2025-01-10&modelId=B', 'GET', adminToken,
    )
    const byModelBody = await byModel.json() as UsageReportBody
    expect(byModelBody.summary).toMatchObject({ totalTokens: 50, requestCount: 1, estimatedRequestCount: 1, activeCompanyCount: 1 })
    expect(byModelBody.models.map(model => model.modelId)).toEqual(['B'])
    expect(byModelBody.companies.map(company => company.companyId)).toEqual([C1])

    const byCompany = await server.request(
      '/admin/api/token-usage?range=custom&startDate=2025-01-09&endDate=2025-01-10&companyId=' + C2, 'GET', adminToken,
    )
    const byCompanyBody = await byCompany.json() as UsageReportBody
    expect(byCompanyBody.summary.totalTokens).toBe(700)
    expect(byCompanyBody.companies.map(company => company.companyId)).toEqual([C2])
    expect(byCompanyBody.models.map(model => model.modelId)).toEqual(['A'])
  })

  it('exports a UTF-8 BOM CSV with formula injection protection and the same filters', async () => {
    const server = await fixture()
    server.useDb(seedUsageReport)
    const adminToken = await server.loginAdmin()

    const response = await server.request(
      '/admin/api/token-usage/export.csv?range=custom&startDate=2025-01-08&endDate=2025-01-10', 'GET', adminToken,
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="token-usage-2025-01-10.csv"')
    const bytes = new Uint8Array(await response.arrayBuffer())
    expect([...bytes.slice(0, 3)]).toEqual([0xEF, 0xBB, 0xBF])
    const csv = new TextDecoder('utf-8').decode(bytes)
    const lines = csv.split('\r\n').filter(line => line.length > 0)
    expect(lines[0]).toBe('统计区间,单位名称,部门名称,模型名称（模型 ID）,调用次数,精确统计次数,估算统计次数,输入 Token,输出 Token,总 Token')
    const formulaRow = lines.find(line => line.includes("'=SUM(1,1)"))
    expect(formulaRow).toBe("2025-01-08 ~ 2025-01-10,\"'=SUM(1,1)\",\"'@危险,部门\",'+模型 (=M),1,0,1,10,5,15")
    const normalRow = lines.find(line => line.includes('模型 A (A)') && line.includes('甲部门二'))
    expect(normalRow).toBe('2025-01-08 ~ 2025-01-10,甲单位,甲部门二,模型 A (A),3,3,0,200,100,300')

    const filtered = await server.request(
      '/admin/api/token-usage/export.csv?range=custom&startDate=2025-01-10&endDate=2025-01-10&modelId=B', 'GET', adminToken,
    )
    expect(filtered.status).toBe(200)
    const filteredCsv = await filtered.text()
    expect(filteredCsv).toContain('模型 B (B)')
    expect(filteredCsv).not.toContain('模型 A (A)')
  })
})
