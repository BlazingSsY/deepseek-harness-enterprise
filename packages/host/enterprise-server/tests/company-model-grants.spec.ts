/** Company-scoped model grants and their real-time effect on the gateway. */
import { once } from 'node:events'
import { createServer } from 'node:http'
import { assert, expect, onTestFinished, test } from 'vitest'
import { COMPANY_C1_ID, COMPANY_C2_ID, credential, expectApiError, MEMBER_ID, tokenBody, userAdminFixture } from './admin-users-fixture.ts'

const XLSX_FREE_JSON = 'application/json'

async function grantsFixture() {
  const fixture = await userAdminFixture()
  const upstreamCalls: string[] = []
  const upstream = createServer((req, res) => {
    req.resume()
    upstreamCalls.push(req.url ?? '')
    res.writeHead(200, { 'content-type': XLSX_FREE_JSON })
    res.end(JSON.stringify({
      id: 'chatcmpl-fixture', object: 'chat.completion', created: 1, model: 'fixture-b',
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

  // A second companies-scoped model plus an all-visibility model for grant mixing.
  const baseUrl = 'http://127.0.0.1:' + String(address.port) + '/v1'
  const modelBody = {
    displayName: 'Fixture model', upstreamBaseUrl: baseUrl, upstreamApiKey: credential(),
    contextLength: 64_000, capabilities: { tools: false, image: true, reasoning: false },
  }
  const created = await fixture.json('/admin/api/models', 'POST', {
    ...modelBody, id: 'R', visibility: 'companies', grants: [COMPANY_C1_ID],
  }, fixture.adminToken)
  expect(created.status).toBe(201)
  const open = await fixture.json('/admin/api/models', 'POST', {
    ...modelBody, id: 'A', visibility: 'all',
  }, fixture.adminToken)
  expect(open.status).toBe(201)

  async function catalog(token: string): Promise<Array<Record<string, unknown>>> {
    const response = await fixture.models(token)
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    assert(typeof body === 'object' && body !== null && 'data' in body && Array.isArray((body as Record<string, unknown>)['data']))
    return (body as Record<string, unknown>)['data'] as Array<Record<string, unknown>>
  }
  async function chat(token: string, model: string): Promise<Response> {
    return fixture.chat(token, model)
  }
  async function putCompanyModels(companyId: string, modelIds: string[]): Promise<Response> {
    return fixture.json('/admin/api/companies/' + companyId + '/models', 'PUT', { modelIds }, fixture.adminToken)
  }
  async function tree(): Promise<Array<Record<string, unknown>>> {
    const response = await fixture.json('/admin/api/org/tree', 'GET', undefined, fixture.adminToken)
    const body = await response.json() as Record<string, unknown>
    return body['companies'] as Array<Record<string, unknown>>
  }
  return { fixture, upstreamCalls, catalog, chat, putCompanyModels, tree }
}

test('grants and revokes a companies-scoped model per company in one transaction', async () => {
  const { fixture, putCompanyModels } = await grantsFixture()
  // The fixture seeds B granted to C1 only.
  const initial = await putCompanyModels(COMPANY_C2_ID, [])
  expect(initial.status).toBe(200)
  expect(await initial.json()).toEqual({ companyId: COMPANY_C2_ID, grantedModelIds: [] })

  const granted = await putCompanyModels(COMPANY_C2_ID, ['B', 'R'])
  expect(granted.status).toBe(200)
  expect(await granted.json()).toEqual({ companyId: COMPANY_C2_ID, grantedModelIds: ['B', 'R'] })
  expect(fixture.rows('SELECT model_id FROM model_grants WHERE company_id = ? ORDER BY model_id', COMPANY_C2_ID))
    .toEqual([{ model_id: 'B' }, { model_id: 'R' }])
  // The model view shows both granted companies for B.
  const modelResponse = await fixture.json('/admin/api/models/B', 'GET', undefined, fixture.adminToken)
  expect(await modelResponse.json()).toMatchObject({
    visibility: 'companies', grants: [COMPANY_C1_ID, COMPANY_C2_ID],
    grantedCompanies: [{ id: COMPANY_C1_ID, name: 'C1' }, { id: COMPANY_C2_ID, name: 'C2' }],
  })

  const revoked = await putCompanyModels(COMPANY_C2_ID, ['R'])
  expect(await revoked.json()).toEqual({ companyId: COMPANY_C2_ID, grantedModelIds: ['R'] })

  // Unknown model IDs are rejected without touching the stored grants.
  await expectApiError(await putCompanyModels(COMPANY_C2_ID, ['missing']), 400, 'invalid_request', 'modelIds')
  expect(fixture.rows('SELECT model_id FROM model_grants WHERE company_id = ? ORDER BY model_id', COMPANY_C2_ID))
    .toEqual([{ model_id: 'R' }])
  await expectApiError(await fixture.json('/admin/api/companies/cmp_missing/models', 'PUT', { modelIds: [] }, fixture.adminToken),
    404, 'not_found')
})

test('accepts all-visibility model IDs without mutating their visibility or grants', async () => {
  const { fixture, putCompanyModels, tree } = await grantsFixture()
  const response = await putCompanyModels(COMPANY_C2_ID, ['A', 'B'])
  expect(response.status).toBe(200)
  // The all-visibility model is accepted but produces no grant row.
  expect(await response.json()).toEqual({ companyId: COMPANY_C2_ID, grantedModelIds: ['B'] })
  const models = await (await fixture.json('/admin/api/models', 'GET', undefined, fixture.adminToken)).json() as Array<Record<string, unknown>>
  expect(models.find(model => model['id'] === 'A')).toMatchObject({ visibility: 'all', grants: [], grantedCompanies: [] })
  // The tree lists only companies-scoped grants for the company.
  const companies = await tree()
  expect(companies.find(company => company['id'] === COMPANY_C2_ID)?.['grantedModelIds']).toEqual(['B'])
  expect(fixture.rows("SELECT COUNT(*) AS count FROM model_grants WHERE model_id = 'A'")).toEqual([{ count: 0 }])
})

test('the gateway enforces company grants in real time on models and inference', async () => {
  const { fixture, catalog, chat, putCompanyModels, upstreamCalls } = await grantsFixture()
  const member = (await tokenBody(await fixture.login())).accessToken

  // C2 starts without grants: only the all-visibility model is visible and B is refused.
  expect((await catalog(member)).map(model => model['id'])).toEqual(['A'])
  await expectApiError(await chat(member, 'B'), 403, 'model_not_allowed')
  expect(upstreamCalls).toHaveLength(0)

  // Granting B and R to C2 makes both visible and R usable without a new login.
  await putCompanyModels(COMPANY_C2_ID, ['B', 'R'])
  expect((await catalog(member)).map(model => model['id'])).toEqual(['A', 'B', 'R'])
  const admitted = await chat(member, 'R')
  expect(admitted.status).toBe(200)
  await admitted.json()
  expect(upstreamCalls).toHaveLength(1)

  // Revoking the grant takes effect on the very next request.
  await putCompanyModels(COMPANY_C2_ID, [])
  expect((await catalog(member)).map(model => model['id'])).toEqual(['A'])
  await expectApiError(await chat(member, 'B'), 403, 'model_not_allowed')
  expect(upstreamCalls).toHaveLength(1)
  // The other company's grant is untouched.
  expect(fixture.rows('SELECT model_id FROM model_grants WHERE company_id = ? ORDER BY model_id', COMPANY_C1_ID))
    .toEqual([{ model_id: 'B' }, { model_id: 'R' }])
})

test('moving a user to another company switches the visible model set immediately', async () => {
  const { fixture, catalog, chat, upstreamCalls } = await grantsFixture()
  const member = (await tokenBody(await fixture.login())).accessToken
  expect((await catalog(member)).map(model => model['id'])).toEqual(['A'])

  // Transfer the member to C1, which holds B and R grants.
  const moved = await fixture.user('PATCH', '/' + MEMBER_ID, { companyId: COMPANY_C1_ID, departmentName: 'D1' })
  expect(moved.status).toBe(200)
  expect((await catalog(member)).map(model => model['id'])).toEqual(['A', 'B', 'R'])
  const admitted = await chat(member, 'R')
  expect(admitted.status).toBe(200)
  expect(upstreamCalls).toHaveLength(1)

  // Move the member back: the access token is unchanged but the models disappear.
  const restored = await fixture.user('PATCH', '/' + MEMBER_ID, { companyId: COMPANY_C2_ID, departmentName: 'D2' })
  expect(restored.status).toBe(200)
  expect((await catalog(member)).map(model => model['id'])).toEqual(['A'])
  await expectApiError(await chat(member, 'R'), 403, 'model_not_allowed')
})

test('the org tree and audit log record company model updates', async () => {
  const { fixture, putCompanyModels, tree } = await grantsFixture()
  await putCompanyModels(COMPANY_C2_ID, ['B', 'R'])
  const companies = await tree()
  expect(companies.find(company => company['id'] === COMPANY_C2_ID)?.['grantedModelIds']).toEqual(['B', 'R'])
  const logs = await (await fixture.json('/admin/api/audit-logs?action=company.models.update', 'GET', undefined, fixture.adminToken)).json() as Record<string, unknown>
  const items = logs['items'] as Array<Record<string, unknown>>
  expect(items).not.toHaveLength(0)
  expect(items[0]).toMatchObject({ action: 'company.models.update', targetId: COMPANY_C2_ID, result: 'ok' })
})
