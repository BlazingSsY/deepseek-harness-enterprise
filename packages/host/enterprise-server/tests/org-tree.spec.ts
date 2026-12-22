/** Exercise the organization tree, departments, and company model grants through the admin API. */
import { describe, expect, it } from 'vitest'
import { COMPANY_C1_ID, COMPANY_C2_ID, DEPARTMENT_D1_ID, expectApiError, MEMBER_ID, tokenBody, userAdminFixture } from './admin-users-fixture.ts'

async function orgFixture() {
  const fixture = await userAdminFixture()
  async function tree(): Promise<Array<Record<string, unknown>>> {
    const response = await fixture.json('/admin/api/org/tree', 'GET', undefined, fixture.adminToken)
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    expect(typeof body === 'object' && body !== null && 'companies' in body).toBe(true)
    return (body as Record<string, unknown>)['companies'] as Array<Record<string, unknown>>
  }
  async function createCompany(body: Record<string, unknown>): Promise<Response> {
    return fixture.json('/admin/api/companies', 'POST', body, fixture.adminToken)
  }
  async function company(id: string): Promise<Record<string, unknown> | undefined> {
    return (await tree()).find(row => row['id'] === id)
  }
  return { fixture, tree, createCompany, company }
}

describe('organization tree', () => {
  it('GET /admin/api/org/tree returns companies with departments, counts, and grants', async () => {
    const { tree } = await orgFixture()
    const companies = await tree()
    const c1 = companies.find(row => row['name'] === 'C1')
    const c2 = companies.find(row => row['name'] === 'C2')
    expect(c1).toMatchObject({
      name: 'C1', parentId: null, sortOrder: 0, userCount: 0,
      departments: [{ name: 'D1', companyId: COMPANY_C1_ID, userCount: 0 }],
      grantedModelIds: ['B'],
    })
    expect(c2).toMatchObject({ name: 'C2', userCount: 1, grantedModelIds: [] })
    expect(c2?.['departments']).toMatchObject([{ name: 'D2', userCount: 1 }])
    // The bootstrap default company is a normal root node.
    const bootstrap = companies.find(row => row['name'] === '默认单位')
    expect(bootstrap).toMatchObject({ parentId: null, userCount: 1 })
    // Ordering follows sort_order then name, with no tier labels anywhere.
    const names = companies.map(row => row['name'])
    expect(names.indexOf('C1')).toBeLessThan(names.indexOf('默认单位'))
    expect(JSON.stringify(companies)).not.toMatch(/一级|二级|三级/u)
  })

  it('creates root and child companies, rejects duplicates and unknown parents', async () => {
    const { fixture, createCompany, tree } = await orgFixture()
    const root = await createCompany({ name: '华宇集团' })
    expect(root.status).toBe(201)
    const rootBody = await root.json() as Record<string, unknown>
    expect(rootBody).toMatchObject({ name: '华宇集团', parentId: null, sortOrder: 0 })

    const child = await createCompany({ name: '华宇制造', parentId: rootBody['id'], sortOrder: 3 })
    expect(child.status).toBe(201)
    expect(await child.json()).toMatchObject({ name: '华宇制造', parentId: rootBody['id'], sortOrder: 3 })

    await expectApiError(await createCompany({ name: 'C1' }), 409, 'company_exists')
    await expectApiError(await createCompany({ name: '华宇制造' }), 409, 'company_exists')
    await expectApiError(await createCompany({ name: '华宇研究', parentId: 'cmp_missing' }), 404, 'not_found')
    await expectApiError(await createCompany({ name: '' }), 400, 'invalid_request', 'name')
    await expectApiError(await fixture.company('POST', '', { name: 'x', sortOrder: 1.5 }), 400, 'invalid_request', 'sortOrder')
    expect((await tree()).filter(row => row['name'] === '华宇制造')).toHaveLength(1)
  })

  it('patches names, sort orders, and parents; renames propagate to linked users', async () => {
    const { fixture, createCompany, company } = await orgFixture()
    const created = await (await createCompany({ name: '华宇集团' })).json() as Record<string, unknown>
    const child = await (await createCompany({ name: '华宇制造', parentId: created['id'] })).json() as Record<string, unknown>

    const renamed = await fixture.company('PATCH', '/' + String(created['id']), { name: '华宇控股', sortOrder: 5 })
    expect(renamed.status).toBe(200)
    expect(await renamed.json()).toMatchObject({ name: '华宇控股', sortOrder: 5 })
    expect(await company(String(child['id']))).toMatchObject({ parentId: created['id'] })

    // Renaming a company that holds users syncs their stored company name.
    expect((await fixture.company('PATCH', '/' + COMPANY_C2_ID, { name: 'C2 renamed' })).status).toBe(200)
    expect(fixture.rows("SELECT company FROM users WHERE id = '" + MEMBER_ID + "'")).toEqual([{ company: 'C2 renamed' }])
    const login = await tokenBody(await fixture.login())
    expect(login).toMatchObject({ company: 'C2 renamed', department: 'D2' })
    // The grant still resolves by company ID after the rename.
    expect((await company(COMPANY_C1_ID))?.['grantedModelIds']).toEqual(['B'])
    await expectApiError(await fixture.company('PATCH', '/' + COMPANY_C1_ID, { name: 'C2 renamed' }), 409, 'company_exists')
  })

  it('rejects moving a company under itself or any descendant with a cycle error', async () => {
    const { fixture, createCompany } = await orgFixture()
    const root = await (await createCompany({ name: '华宇集团' })).json() as Record<string, unknown>
    const child = await (await createCompany({ name: '华宇制造', parentId: root['id'] })).json() as Record<string, unknown>
    const grandchild = await (await createCompany({ name: '华宇精密', parentId: child['id'] })).json() as Record<string, unknown>

    await expectApiError(await fixture.company('PATCH', '/' + String(root['id']), { parentId: root['id'] }), 409, 'company_cycle')
    await expectApiError(await fixture.company('PATCH', '/' + String(root['id']), { parentId: grandchild['id'] }), 409, 'company_cycle')
    await expectApiError(await fixture.company('PATCH', '/' + String(child['id']), { parentId: child['id'] }), 409, 'company_cycle')
    // Moving within the allowed shape still works, including detaching to root.
    expect((await fixture.company('PATCH', '/' + String(grandchild['id']), { parentId: root['id'] })).status).toBe(200)
    expect((await fixture.company('PATCH', '/' + String(grandchild['id']), { parentId: null })).status).toBe(200)
  })

  it('protects companies with children or users and deletes empty ones with their departments and grants', async () => {
    const { fixture, createCompany, tree } = await orgFixture()
    const root = await (await createCompany({ name: '华宇集团' })).json() as Record<string, unknown>
    const child = await (await createCompany({ name: '华宇制造', parentId: root['id'] })).json() as Record<string, unknown>

    await expectApiError(await fixture.company('DELETE', '/' + String(root['id'])), 409, 'company_in_use')
    await expectApiError(await fixture.company('DELETE', '/' + COMPANY_C2_ID), 409, 'company_in_use')

    // An empty company with an empty department and a model grant is removed atomically.
    const empty = await (await createCompany({ name: '空单位' })).json() as Record<string, unknown>
    expect((await fixture.companyDepartment(String(empty['id']), 'POST', '', { name: '空部门' })).status).toBe(201)
    expect((await fixture.json('/admin/api/companies/' + String(empty['id']) + '/models', 'PUT',
      { modelIds: ['B'] }, fixture.adminToken)).status).toBe(200)

    expect((await fixture.company('DELETE', '/' + String(empty['id']))).status).toBe(204)
    await expectApiError(await fixture.company('DELETE', '/' + String(empty['id'])), 404, 'not_found')
    expect(fixture.rows("SELECT COUNT(*) AS count FROM departments WHERE company_id = '" + String(empty['id']) + "'"))
      .toEqual([{ count: 0 }])
    expect(fixture.rows("SELECT COUNT(*) AS count FROM model_grants WHERE company_id = '" + String(empty['id']) + "'"))
      .toEqual([{ count: 0 }])
    // The other child was never touched.
    expect((await tree()).find(row => row['id'] === child['id'])).toMatchObject({ name: '华宇制造' })
  })

  it('manages departments with duplicate protection, rename propagation, and delete guards', async () => {
    const { fixture } = await orgFixture()
    const create = (name: string, sortOrder?: number) =>
      fixture.companyDepartment(COMPANY_C1_ID, 'POST', '', { name, ...(sortOrder === undefined ? {} : { sortOrder }) })

    const created = await create('综合部', 2)
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ name: '综合部', companyId: COMPANY_C1_ID, sortOrder: 2 })

    await expectApiError(await create('D1'), 409, 'department_exists')
    await expectApiError(await create(''), 400, 'invalid_request', 'name')
    await expectApiError(await fixture.companyDepartment('cmp_missing', 'POST', '', { name: 'x' }), 404, 'not_found')

    // Move the member into D1, rename it, and check the stored name snapshot syncs.
    const move = await fixture.user('PATCH', '/' + MEMBER_ID, { companyId: COMPANY_C1_ID, departmentName: 'D1' })
    expect(move.status).toBe(200)
    const [d1] = fixture.rows("SELECT id FROM departments WHERE id = '" + DEPARTMENT_D1_ID + "'")
    expect((await fixture.department('PATCH', '/' + String(d1?.['id']), { name: 'D1 renamed', sortOrder: 7 })).status).toBe(200)
    expect(fixture.rows("SELECT department, department_id FROM users WHERE id = '" + MEMBER_ID + "'"))
      .toEqual([{ department: 'D1 renamed', department_id: DEPARTMENT_D1_ID }])

    // The member's department is in use; a free one deletes cleanly.
    const free = await (await create('临时部门')).json() as Record<string, unknown>
    await expectApiError(await fixture.department('DELETE', '/' + String(d1?.['id'])), 409, 'department_in_use')
    expect((await fixture.department('DELETE', '/' + String(free['id']))).status).toBe(204)
    await expectApiError(await fixture.department('DELETE', '/' + String(free['id'])), 404, 'not_found')
  })

  it('requires an administrator and rejects wrong methods on the org routes', async () => {
    const { fixture } = await orgFixture()
    const memberToken = (await tokenBody(await fixture.login())).accessToken
    await expectApiError(await fixture.json('/admin/api/org/tree', 'GET', undefined, ''), 401, 'unauthorized')
    await expectApiError(await fixture.json('/admin/api/org/tree', 'GET', undefined, memberToken), 401, 'unauthorized')
    await expectApiError(await fixture.json('/admin/api/org/tree', 'POST', {}, fixture.adminToken), 405, 'method_not_allowed')
    await expectApiError(await fixture.json('/admin/api/departments', 'GET', undefined, fixture.adminToken), 404, 'not_found')
  })

  it('validates organization bodies, malformed ids, and method branches', async () => {
    const { fixture, createCompany } = await orgFixture()
    expect((await fixture.company('GET', '')).status).toBe(405)
    const malformedCreate = await fetch(fixture.origin + '/admin/api/companies', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + fixture.adminToken, 'content-type': 'application/json' },
      body: '{',
    })
    await expectApiError(malformedCreate, 400, 'invalid_request')
    await expectApiError(await createCompany({ name: 'x', parentId: 1 }), 400, 'invalid_request', 'parentId')
    expect((await fixture.company('GET', '/' + COMPANY_C1_ID + '/models')).status).toBe(405)
    await expectApiError(await fixture.company('PUT', '/%E0%A4%A/models', { modelIds: [] }), 404, 'not_found')
    const malformedModels = await fetch(fixture.origin + '/admin/api/companies/' + COMPANY_C1_ID + '/models', {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + fixture.adminToken, 'content-type': 'application/json' },
      body: '{',
    })
    await expectApiError(malformedModels, 400, 'invalid_request')
    await expectApiError(await fixture.company('PUT', '/' + COMPANY_C1_ID + '/models', { modelIds: [''] }),
      400, 'invalid_request', 'modelIds')
    await expectApiError(await fixture.company('PUT', '/' + COMPANY_C1_ID + '/models', { modelIds: ['missing-model'] }),
      400, 'invalid_request', 'modelIds')
    await expectApiError(await fixture.company('PUT', '/cmp_missing/models', { modelIds: [] }), 404, 'not_found')
    expect((await fixture.companyDepartment(COMPANY_C1_ID, 'GET')).status).toBe(405)
    await expectApiError(await fixture.companyDepartment('%E0%A4%A', 'POST', '', { name: 'x' }), 404, 'not_found')
    const malformedDept = await fetch(fixture.origin + '/admin/api/companies/' + COMPANY_C1_ID + '/departments', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + fixture.adminToken, 'content-type': 'application/json' },
      body: '{',
    })
    await expectApiError(malformedDept, 400, 'invalid_request')
    await expectApiError(await fixture.companyDepartment(COMPANY_C1_ID, 'POST', '', { name: 123 }),
      400, 'invalid_request', 'name')
    await expectApiError(await fixture.companyDepartment(COMPANY_C1_ID, 'POST', '', { name: 'x', sortOrder: 1.5 }),
      400, 'invalid_request', 'sortOrder')
    await expectApiError(await fixture.companyDepartment('cmp_missing', 'POST', '', { name: 'x' }), 404, 'not_found')
    await expectApiError(await fixture.company('PATCH', '/%E0%A4%A', {}), 404, 'not_found')
    expect((await fixture.company('PUT', '/' + COMPANY_C1_ID, {})).status).toBe(405)
    await expectApiError(await fixture.company('PATCH', '/a/b/c', {}), 404, 'not_found')
    const malformedCompany = await fetch(fixture.origin + '/admin/api/companies/' + COMPANY_C1_ID, {
      method: 'PATCH',
      headers: { authorization: 'Bearer ' + fixture.adminToken, 'content-type': 'application/json' },
      body: '{',
    })
    await expectApiError(malformedCompany, 400, 'invalid_request')
    await expectApiError(await fixture.company('PATCH', '/' + COMPANY_C1_ID, { name: 123 }),
      400, 'invalid_request', 'name')
    await expectApiError(await fixture.company('PATCH', '/' + COMPANY_C1_ID, { parentId: 1 }),
      400, 'invalid_request', 'parentId')
    await expectApiError(await fixture.company('PATCH', '/' + COMPANY_C1_ID, { sortOrder: 1.5 }),
      400, 'invalid_request', 'sortOrder')
    await expectApiError(await fixture.company('PATCH', '/cmp_missing', { name: 'x' }), 404, 'not_found')
    await expectApiError(await fixture.department('PATCH', '/%E0%A4%A', {}), 404, 'not_found')
    const malformedDepartment = await fetch(fixture.origin + '/admin/api/departments/' + DEPARTMENT_D1_ID, {
      method: 'PATCH',
      headers: { authorization: 'Bearer ' + fixture.adminToken, 'content-type': 'application/json' },
      body: '{',
    })
    await expectApiError(malformedDepartment, 400, 'invalid_request')
    await expectApiError(await fixture.department('PATCH', '/' + DEPARTMENT_D1_ID, { name: 123 }),
      400, 'invalid_request', 'name')
    await expectApiError(await fixture.department('PATCH', '/' + DEPARTMENT_D1_ID, { sortOrder: 1.5 }),
      400, 'invalid_request', 'sortOrder')
    await expectApiError(await fixture.department('PATCH', '/dept_missing', { name: 'x' }), 404, 'not_found')
    await expectApiError(await fixture.department('PATCH', '/a/b', { name: 'x' }), 404, 'not_found')
    const departmentMethod = await fixture.department('POST', '/' + DEPARTMENT_D1_ID, {})
    expect(departmentMethod.status).toBe(405)
    expect(departmentMethod.headers.get('allow')).toBe('PATCH, DELETE')
  })
})
