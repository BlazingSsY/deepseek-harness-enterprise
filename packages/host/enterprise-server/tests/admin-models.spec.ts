/** Exercise administrator model writes through HTTP and the gateway's public reads. */
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { assert, expect, onTestFinished, test } from 'vitest'
import { hashPassword } from '../src/crypto/password.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import { ModelAdminService } from '../src/services/model-admin-service.ts'
import {
  COMPANY_C1_ID, COMPANY_C2_ID, credential, DEPARTMENT_D1_ID, DEPARTMENT_D2_ID, expectApiError, START, tokenBody,
  userAdminFixture,
} from './admin-users-fixture.ts'

const MODELS = '/admin/api/models'

async function modelsFixture() {
  const fixture = await userAdminFixture()
  const clientKey = credential()
  const secondPassword = credential()
  {
    using db = new DatabaseSync(fixture.dbPath)
    db.exec('DELETE FROM model_grants; DELETE FROM models; DELETE FROM client_keys')
    db.prepare("UPDATE users SET company_id = ?, company = 'C1', department_id = ?, department = 'D1' WHERE username = 'u1001'")
      .run(COMPANY_C1_ID, DEPARTMENT_D1_ID)
    db.prepare(`
      INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash, role, status,
        must_change_password, created_at, updated_at)
      VALUES ('usr_22222222222222222222222222222222', 'u2001', 'Fixture C2', '2001', ?, 'C2', ?, 'D2', ?, 'user', 'active', 0, ?, ?)
    `).run(COMPANY_C2_ID, DEPARTMENT_D2_ID, hashPassword(secondPassword), START, START)
    db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
      VALUES ('ck_0000000000000001', 'Fixture', ?, ?, 'active', ?)
    `).run(createHash('sha256').update(clientKey).digest('hex'), clientKey.slice(-4), START)
  }
  const upstreamCalls: (string | undefined)[] = []
  const upstream = createServer((req, res) => {
    req.resume()
    upstreamCalls.push(req.headers.authorization)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-fixture', object: 'chat.completion', created: 1, model: 'fixture-upstream',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Fixture reply' }, finish_reason: 'stop' }],
    }))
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
  const upstreamBaseUrl = 'http://127.0.0.1:' + String(address.port) + '/v1'

  function model(id: string, upstreamApiKey = credential()) {
    return {
      id, displayName: 'Fixture ' + id, upstreamBaseUrl, upstreamApiKey,
      contextLength: 128_000, maxOutputTokens: 8192, capabilities: { tools: true, image: false, reasoning: true },
      visibility: 'all',
    }
  }
  function manage(method: string, suffix = '', data?: object, token = fixture.adminToken) {
    return fixture.json(MODELS + suffix, method, data, token)
  }
  async function catalog(token: string) {
    const response = await fetch(fixture.origin + '/v1/models', {
      headers: { authorization: 'Bearer ' + token, 'x-dsh-client-key': clientKey },
    })
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    assert(typeof body === 'object' && body !== null && 'data' in body && Array.isArray(body.data))
    return body.data as unknown[]
  }
  async function ask(token: string, id: string) {
    const response = await fetch(fixture.origin + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'x-dsh-client-key': clientKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: id, messages: [{ role: 'user', content: 'Fixture question' }] }),
      signal: AbortSignal.timeout(5_000),
    })
    expect(response.status).toBe(200)
    await response.json()
  }
  return {
    origin: fixture.origin,
    adminToken: fixture.adminToken,
    logs: fixture.logs,
    advance: (ms: number) => { fixture.advance(ms) },
    model,
    manage,
    catalog,
    ask,
    upstreamCalls,
    rows: (sql: string) => fixture.rows(sql),
    async secondAdmin() {
      fixture.advance(1_000)
      const accessToken = await fixture.adminLogin()
      expect(accessToken).not.toBe(fixture.adminToken)
      return accessToken
    },
    async member(otherCompany = false) {
      const response = otherCompany ? await fixture.login('u2001', secondPassword) : await fixture.login()
      return (await tokenBody(response)).accessToken
    },
  }
}

async function json(response: Response, status: number): Promise<unknown> {
  expect(response.status).toBe(status)
  return response.json()
}

test('T68 creates a model with company visibility and lists its capabilities', async () => {
  const fixture = await modelsFixture()
  const model = fixture.model('M')
  const created = await fixture.manage('POST', '', { ...model, visibility: 'companies', grants: [COMPANY_C1_ID] })
  expect(await json(created, 201)).toMatchObject({
    id: 'M', status: 'online', upstreamModel: 'M', visibility: 'companies', grants: [COMPANY_C1_ID],
    grantedCompanies: [{ id: COMPANY_C1_ID, name: 'C1' }],
  })
  const expected = {
    id: 'M', contextLength: 128_000, maxOutputTokens: 8192,
    capabilities: { tools: true, image: false, reasoning: true },
  }
  expect(await fixture.catalog(await fixture.member())).toMatchObject([expected])
  expect(await fixture.catalog(await fixture.member(true))).toEqual([])
})

test('T68b clears an existing maxOutputTokens limit back to null on edit', async () => {
  const fixture = await modelsFixture()
  await json(await fixture.manage('POST', '', fixture.model('M')), 201)
  expect(await json(await fixture.manage('GET', '/M'), 200)).toMatchObject({ id: 'M', maxOutputTokens: 8192 })

  // An explicit null clears the stored limit instead of keeping the prior value.
  const cleared = await json(await fixture.manage('PATCH', '/M', { maxOutputTokens: null }), 200)
  expect(cleared).toMatchObject({ id: 'M', maxOutputTokens: null })
  expect(fixture.rows("SELECT max_output_tokens FROM models WHERE id = 'M'")).toEqual([{ max_output_tokens: null }])
  // The public catalog omits the field entirely when the limit is cleared.
  const catalog = await fixture.catalog(await fixture.member()) as Array<Record<string, unknown>>
  expect(catalog).toMatchObject([{ id: 'M' }])
  expect(catalog[0]).not.toHaveProperty('maxOutputTokens')

  // The cleared state round-trips: a later edit can set a numeric limit again.
  expect(await json(await fixture.manage('PATCH', '/M', { maxOutputTokens: 4096 }), 200))
    .toMatchObject({ id: 'M', maxOutputTokens: 4096 })
  // Non-null invalid values are still rejected.
  await expectApiError(await fixture.manage('PATCH', '/M', { maxOutputTokens: 0 }), 400, 'invalid_request', 'maxOutputTokens')
})

test('T69 lists and reads models with only masked key metadata', async () => {
  const fixture = await modelsFixture()
  const key = credential()
  await json(await fixture.manage('POST', '', fixture.model('M', key)), 201)
  const expected = { id: 'M', hasUpstreamApiKey: true, upstreamKeyLast4: key.slice(-4) }
  const list = await json(await fixture.manage('GET'), 200)
  expect(list).toMatchObject([expected])
  const detail = await json(await fixture.manage('GET', '/M'), 200)
  expect(detail).toMatchObject(expected)
  expect(detail).not.toHaveProperty('upstreamApiKey')
  expect(JSON.stringify({ list, detail })).not.toContain(key)
  const short = credential().slice(0, 3)
  expect(await json(await fixture.manage('POST', '', fixture.model('S', short)), 201))
    .toMatchObject({ hasUpstreamApiKey: true, upstreamKeyLast4: null })
  const logDump = fixture.logs.join('\n')
  expect(logDump).toContain('enterprise.admin.audit')
  expect(logDump).not.toContain(key)
  expect(logDump).not.toContain(short)
})

test('T70 a context-only edit keeps the upstream key used by inference', async () => {
  const fixture = await modelsFixture()
  const initial = credential()
  await json(await fixture.manage('POST', '', fixture.model('M', initial)), 201)
  expect(await json(await fixture.manage('PATCH', '/M', { contextLength: 64_000 }), 200))
    .toMatchObject({ contextLength: 64_000 })
  await fixture.ask(await fixture.member(), 'M')
  expect(fixture.upstreamCalls).toEqual(['Bearer ' + initial])
})

test('guards cross-origin upstream changes and clears credentials explicitly', async () => {
  const fixture = await modelsFixture()
  const initial = credential()
  const original = fixture.model('M', initial)
  await json(await fixture.manage('POST', '', original), 201)
  const base = original.upstreamBaseUrl
  const sameOriginPath = base.replace(/\/v1$/u, '/v2')

  await expectApiError(await fixture.manage('PATCH', '/M', { clearUpstreamApiKey: 'yes' }),
    400, 'invalid_request', 'clearUpstreamApiKey')
  await expectApiError(await fixture.manage('PATCH', '/M', {
    upstreamBaseUrl: 'https://other.test/v1', clearUpstreamApiKey: true, upstreamApiKey: credential(),
  }), 400, 'invalid_request', 'upstreamApiKey')
  await expectApiError(await fixture.manage('PATCH', '/M', { upstreamBaseUrl: 'https://other.test/v1' }),
    400, 'cross_origin_api_key_required')
  expect(await json(await fixture.manage('PATCH', '/M', { upstreamBaseUrl: sameOriginPath }), 200))
    .toMatchObject({ hasUpstreamApiKey: true, upstreamKeyLast4: initial.slice(-4) })
  expect(fixture.rows("SELECT upstream_base_url AS url, upstream_api_key AS key, upstream_key_last4 AS last4 FROM models WHERE id = 'M'"))
    .toEqual([{ url: sameOriginPath, key: initial, last4: initial.slice(-4) }])

  const replacement = credential()
  expect(await json(await fixture.manage('PATCH', '/M', {
    upstreamBaseUrl: 'https://second.test/v1', upstreamApiKey: replacement,
  }), 200)).toMatchObject({ hasUpstreamApiKey: true, upstreamKeyLast4: replacement.slice(-4) })
  expect(await json(await fixture.manage('PATCH', '/M', {
    upstreamBaseUrl: 'https://third.test/v1', clearUpstreamApiKey: true,
  }), 200)).toMatchObject({ hasUpstreamApiKey: false, upstreamKeyLast4: null })
  expect(fixture.rows("SELECT upstream_base_url AS url, upstream_api_key AS key, upstream_key_last4 AS last4 FROM models WHERE id = 'M'"))
    .toEqual([{ url: 'https://third.test/v1', key: '', last4: null }])
  expect(await json(await fixture.manage('PATCH', '/M', { upstreamBaseUrl: 'https://fourth.test/v1' }), 200))
    .toMatchObject({ hasUpstreamApiKey: false, upstreamKeyLast4: null })

  const secondKey = credential()
  await json(await fixture.manage('POST', '', fixture.model('N', secondKey)), 201)
  expect(await json(await fixture.manage('PATCH', '/N', { clearUpstreamApiKey: true }), 200))
    .toMatchObject({ hasUpstreamApiKey: false, upstreamKeyLast4: null })
  expect(fixture.rows("SELECT upstream_api_key AS key, upstream_key_last4 AS last4 FROM models WHERE id = 'N'"))
    .toEqual([{ key: '', last4: null }])
})

test('covers model rotation validation and probe capability sync edge cases', async () => {
  const db = await openEnterpriseDb({
    dbPath: ':memory:', bootstrapAdminUsername: 'admin', bootstrapAdminPassword: credential(),
  })
  onTestFinished(() => { if (db.isOpen) db.close() })
  const service = new ModelAdminService(db, () => START)
  const modelInput = {
    id: 'M', displayName: 'M', upstreamBaseUrl: 'https://upstream.test/v1', upstreamApiKey: credential(),
    contextLength: 1000, capabilities: { tools: false, image: false, reasoning: false }, visibility: 'all', status: 'online',
  }
  expect(service.create(modelInput).kind).toBe('success')
  expect(service.syncProbeCapabilities('missing', true)).toBeUndefined()
  expect(await service.rotateUpstreamKey({ modelIds: ['M'], upstreamApiKey: '   ' }))
    .toEqual({ kind: 'invalid_request', field: 'upstreamApiKey' })
  expect(await service.rotateUpstreamKey({
    modelIds: ['M'], upstreamBaseUrl: 'https://upstream.test/v1', upstreamApiKey: 'key',
  })).toEqual({ kind: 'invalid_request', field: 'upstreamBaseUrl' })
  expect(await service.rotateUpstreamKey({ upstreamApiKey: 'key' }))
    .toEqual({ kind: 'invalid_request', field: 'modelIds' })
  expect(await service.rotateUpstreamKey({ modelIds: ['', 'M'], upstreamApiKey: 'key' }))
    .toEqual({ kind: 'invalid_request', field: 'modelIds' })
  expect(await service.rotateUpstreamKey({ upstreamBaseUrl: 'not-a-url', upstreamApiKey: 'key' }))
    .toEqual({ kind: 'invalid_request', field: 'upstreamBaseUrl' })
  expect(await service.rotateUpstreamKey({ upstreamBaseUrl: 'https://other.test/v1', upstreamApiKey: 'key' }))
    .toEqual({ kind: 'not_found' })
  expect(await service.rotateUpstreamKey({ upstreamBaseUrl: 'https://upstream.test/v1', upstreamApiKey: 'key' }))
    .toMatchObject({ kind: 'success', updated: 1 })
  expect(await service.rotateUpstreamKey({ modelIds: ['missing'], upstreamApiKey: 'key' }))
    .toEqual({ kind: 'not_found' })
  expect(await service.rotateUpstreamKey({ modelIds: ['M'], upstreamApiKey: 'key', probeFirst: true }))
    .toEqual({ kind: 'invalid_request', field: 'probeFirst' })
  const deletingProbe = new ModelAdminService(db, () => START, {
    async probe() {
      db.exec('DELETE FROM models')
      return { ok: true }
    },
  })
  expect(await deletingProbe.rotateUpstreamKey({ modelIds: ['M'], upstreamApiKey: 'key', probeFirst: true }))
    .toEqual({ kind: 'not_found' })
  expect(service.create(modelInput).kind).toBe('success')
  expect(await service.rotateUpstreamKey({ modelIds: ['M'], upstreamApiKey: 'rotated-key' })).toMatchObject({
    kind: 'success', updated: 1,
  })
  const failingProbe = new ModelAdminService(db, () => START, {
    async probe() { return { ok: false } },
  })
  expect(await failingProbe.rotateUpstreamKey({ modelIds: ['M'], upstreamApiKey: 'key', probeFirst: true }))
    .toEqual({ kind: 'probe_failed' })
  db.exec('CREATE TRIGGER vanish_on_update AFTER UPDATE ON models BEGIN DELETE FROM models WHERE id = NEW.id; END')
  expect(await service.rotateUpstreamKey({ modelIds: ['M'], upstreamApiKey: 'latest-key' })).toMatchObject({
    kind: 'success', updated: 1, models: [],
  })
  db.exec('DROP TRIGGER vanish_on_update')
  db.exec('CREATE TRIGGER vanish_model AFTER INSERT ON models BEGIN DELETE FROM models WHERE id = NEW.id; END')
  expect(() => service.create(modelInput)).toThrow(/disappeared/u)
  db.exec('DROP TRIGGER vanish_model')
})

test('T71 rejects empty or unknown company grants and invalid URLs without writing rows', async () => {
  const fixture = await modelsFixture()
  const model = fixture.model('M')
  await expectApiError(await fixture.manage('POST', '', { ...model, visibility: 'companies', grants: [] }),
    400, 'invalid_request', 'grants')
  await expectApiError(await fixture.manage('POST', '', { ...model, visibility: 'companies', grants: ['cmp_missing'] }),
    400, 'invalid_request', 'grants')
  await expectApiError(await fixture.manage('POST', '', { ...model, visibility: 'departments' }),
    400, 'invalid_request', 'visibility')
  await expectApiError(await fixture.manage('POST', '', { ...model, visibility: 'users', grants: [COMPANY_C1_ID] }),
    400, 'invalid_request', 'visibility')
  for (const upstreamBaseUrl of [
    'not-a-url', '', 'ftp://upstream.test/v1', 'https://user:pass@upstream.test/v1',
    'https://upstream.test/v1?x=1', 'https://upstream.test/v1#frag',
  ]) {
    await expectApiError(await fixture.manage('POST', '', { ...model, upstreamBaseUrl }),
      400, 'invalid_request', 'upstreamBaseUrl')
  }
  expect(fixture.rows('SELECT id FROM models')).toEqual([])
  expect(fixture.rows('SELECT model_id FROM model_grants')).toEqual([])
})

test('T72 duplicate creation preserves the existing model and key', async () => {
  const fixture = await modelsFixture()
  await json(await fixture.manage('POST', '', fixture.model('A')), 201)
  const sql = "SELECT context_length, upstream_api_key FROM models WHERE id = 'A'"
  const original = fixture.rows(sql)
  const duplicate = await fixture.manage('POST', '', { ...fixture.model('A'), contextLength: 32_000 })
  await expectApiError(duplicate, 409, 'model_exists')
  expect(fixture.rows(sql)).toEqual(original)
})

test('T73 rejects a default-model field and keeps both catalog entries free of it', async () => {
  const fixture = await modelsFixture()
  for (const id of ['A', 'B']) await json(await fixture.manage('POST', '', fixture.model(id)), 201)
  await expectApiError(await fixture.manage('POST', '', { ...fixture.model('C'), default: true }),
    400, 'invalid_request', 'default')
  await expectApiError(await fixture.manage('PATCH', '/B', { default: true, contextLength: 32_000 }),
    400, 'invalid_request', 'default')
  expect(fixture.rows("SELECT context_length FROM models WHERE id = 'B'")).toEqual([{ context_length: 128_000 }])
  const listed = await fixture.catalog(await fixture.member())
  expect(listed).toHaveLength(2)
  for (const model of listed) expect(model).not.toHaveProperty('default')
})

test('T74 concurrent changes commit one complete key and subsequent inference uses it consistently', async () => {
  const fixture = await modelsFixture()
  await json(await fixture.manage('POST', '', fixture.model('A')), 201)
  const second = await fixture.secondAdmin()
  const one = credential()
  const two = credential()
  const other = await fixture.manage('GET', '/A', undefined, second)
  await json(other, 200)
  const firstEdit = fixture.manage('PATCH', '/A', { upstreamApiKey: one })
  const secondEdit = fixture.manage('PATCH', '/A', { upstreamApiKey: two }, second)
  const results = await Promise.all([firstEdit, secondEdit])
  expect([[200, 200], [200, 409]]).toContainEqual(results.map(response => response.status).sort((a, b) => a - b))
  await Promise.all(results.map(response => response.json()))
  const member = await fixture.member()
  await fixture.ask(member, 'A')
  await fixture.ask(member, 'A')
  expect(fixture.upstreamCalls).toHaveLength(2)
  expect(['Bearer ' + one, 'Bearer ' + two]).toContain(fixture.upstreamCalls[0])
  expect(fixture.upstreamCalls[1]).toBe(fixture.upstreamCalls[0])
})

test('updates company grants, switches visibility, and deletes the model and its grants', async () => {
  const fixture = await modelsFixture()
  await json(await fixture.manage('POST', '', { ...fixture.model('A'), visibility: 'companies', grants: [COMPANY_C1_ID] }), 201)
  expect(await json(await fixture.manage('PATCH', '/A', { grants: [COMPANY_C2_ID] }), 200)).toMatchObject({ grants: [COMPANY_C2_ID] })
  expect(await fixture.catalog(await fixture.member())).toEqual([])
  expect(await fixture.catalog(await fixture.member(true))).toMatchObject([{ id: 'A' }])

  // Legacy department and user scopes are gone: only company grants validate.
  await expectApiError(await fixture.manage('PATCH', '/A', { visibility: 'departments' }), 400, 'invalid_request', 'visibility')
  await expectApiError(await fixture.manage('PATCH', '/A', { visibility: 'users', grants: [COMPANY_C1_ID] }),
    400, 'invalid_request', 'visibility')
  await expectApiError(await fixture.manage('PATCH', '/A', { visibility: 'companies', grants: ['cmp_missing'] }),
    400, 'invalid_request', 'grants')
  expect(await json(await fixture.manage('PATCH', '/A', { visibility: 'companies', grants: [COMPANY_C1_ID] }), 200))
    .toMatchObject({ visibility: 'companies', grants: [COMPANY_C1_ID] })
  expect(await fixture.catalog(await fixture.member())).toMatchObject([{ id: 'A' }])
  expect(await fixture.catalog(await fixture.member(true))).toEqual([])

  expect(await json(await fixture.manage('PATCH', '/A', { visibility: 'all', status: 'offline', displayName: '' }), 200))
    .toMatchObject({ visibility: 'all', grants: [], status: 'offline', displayName: null })
  expect(fixture.rows('SELECT model_id FROM model_grants')).toEqual([])

  expect((await fixture.manage('DELETE', '/A')).status).toBe(204)
  await expectApiError(await fixture.manage('GET', '/A'), 404, 'not_found')
  await expectApiError(await fixture.manage('DELETE', '/A'), 404, 'not_found')
  expect(fixture.rows('SELECT model_id FROM model_grants')).toEqual([])
})

test('validates fields, rejects malformed requests and wrong methods, and serves the model shell asset', async () => {
  const fixture = await modelsFixture()
  const base = {
    id: 'M',
    upstreamBaseUrl: 'https://upstream.test/v1',
    upstreamApiKey: credential(),
    contextLength: 64_000,
    capabilities: { tools: false, image: true, reasoning: false },
    visibility: 'all',
  }

  for (const [patch, field] of [
    [{ id: '' }, 'id'],
    [{ id: '.' }, 'id'],
    [{ id: '..' }, 'id'],
    [{ upstreamApiKey: '   ' }, 'upstreamApiKey'],
    [{ upstreamModel: '' }, 'upstreamModel'],
    [{ contextLength: 0 }, 'contextLength'],
    [{ maxOutputTokens: 0 }, 'maxOutputTokens'],
    [{ displayName: 123 }, 'displayName'],
    [{ capabilities: null }, 'capabilities'],
    [{ capabilities: { tools: true } }, 'capabilities'],
    [{ capabilities: { tools: 'yes', image: false, reasoning: true } }, 'capabilities'],
    [{ status: 'archived' }, 'status'],
    [{ visibility: 'team' }, 'visibility'],
    [{ grants: COMPANY_C1_ID }, 'grants'],
    [{ grants: [''] }, 'grants'],
    [{ extra: true }, 'body'],
  ] as const) {
    await expectApiError(await fixture.manage('POST', '', { ...base, ...patch }), 400, 'invalid_request', field)
  }

  expect(await json(await fixture.manage('POST', '', base), 201)).toMatchObject({
    id: 'M', displayName: null, maxOutputTokens: null, status: 'online', grants: [],
  })
  await expectApiError(await fixture.manage('PATCH', '/missing', { contextLength: 32_000 }), 404, 'not_found')
  await expectApiError(await fixture.manage('PATCH', '/M', { id: 'Other' }), 400, 'invalid_request', 'id')
  await expectApiError(await fixture.manage('PATCH', '/M', { upstreamApiKey: '  ' }), 400, 'invalid_request', 'upstreamApiKey')
  const rotateGet = await fetch(fixture.origin + MODELS + '/rotate-upstream-key', {
    headers: { authorization: 'Bearer ' + fixture.adminToken },
  })
  expect(rotateGet.status).toBe(405)
  const rotateMalformed = await fetch(fixture.origin + MODELS + '/rotate-upstream-key', {
    method: 'POST', headers: { authorization: 'Bearer ' + fixture.adminToken, 'content-type': 'application/json' }, body: '{',
  })
  expect(rotateMalformed.status).toBe(400)
  for (const [body, field] of [
    [{}, 'upstreamApiKey'],
    [{ upstreamApiKey: 'key', modelIds: 'bad' }, 'modelIds'],
    [{ upstreamApiKey: 'key', upstreamBaseUrl: 1 }, 'upstreamBaseUrl'],
    [{ upstreamApiKey: 'key', probeFirst: 'yes' }, 'probeFirst'],
  ] as const) {
    await expectApiError(await fixture.manage('POST', '/rotate-upstream-key', body), 400, 'invalid_request', field)
  }

  const invalidJsonHeaders = { authorization: 'Bearer ' + fixture.adminToken, 'content-type': 'application/json' }
  await expectApiError(await fetch(fixture.origin + MODELS, { method: 'POST', headers: invalidJsonHeaders, body: '{' }),
    400, 'invalid_request')
  await expectApiError(await fetch(fixture.origin + MODELS + '/M', { method: 'PATCH', headers: invalidJsonHeaders, body: '{' }),
    400, 'invalid_request')

  for (const suffix of ['/', '/a/b', '/%zz']) {
    await expectApiError(await fixture.manage('GET', suffix), 404, 'not_found')
  }
  const listMethod = await fixture.manage('PUT')
  expect(listMethod.status).toBe(405)
  expect(listMethod.headers.get('allow')).toBe('GET, POST')
  const itemMethod = await fixture.manage('POST', '/M', {})
  expect(itemMethod.status).toBe(405)
  expect(itemMethod.headers.get('allow')).toBe('GET, PATCH, DELETE')

  const memberToken = await fixture.member()
  await expectApiError(await fixture.manage('GET', '', undefined, ''), 401, 'unauthorized')
  await expectApiError(await fixture.manage('GET', '', undefined, memberToken), 401, 'unauthorized')
  fixture.advance(900_000)
  await expectApiError(await fixture.manage('GET'), 401, 'token_expired')

  const page = await fetch(fixture.origin + '/admin/models')
  expect(page.status).toBe(200)
  expect(await page.text()).toContain('src="/admin/assets/index.js"')
  const view = await fetch(fixture.origin + '/admin/assets/index.js')
  expect(view.status).toBe(200)
  expect(view.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
  expect(await view.text()).toContain('/models')
})
