/** Verify the five-field user-management API through the same HTTP listener as authentication. */
import { assert, describe, expect, it } from 'vitest'
import {
  COMPANY_C1_ID, COMPANY_C2_ID, credential, DEPARTMENT_D1_ID, expectApiError, MEMBER_ID, START, tokenBody,
  userAdminFixture,
} from './admin-users-fixture.ts'

const MEMBER = '/' + MEMBER_ID
const createInput = (username: string) => ({
  username, displayName: '李四', employeeNo: 'emp-' + username, companyId: COMPANY_C1_ID,
  departmentName: 'D2', password: credential(),
})

async function fullToken(response: Response) {
  const body = await tokenBody(response)
  assert('refreshToken' in body && typeof body.refreshToken === 'string')
  return { ...body, refreshToken: body.refreshToken }
}

describe('administrator user management', () => {
  it('T54 creates all five fields and the new user can complete first change and sign in', async () => {
    const fixture = await userAdminFixture()
    const input = createInput('u4001')
    const created = await fixture.user('POST', '', input)
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({
      username: 'u4001', displayName: '李四', employeeNo: 'emp-u4001', companyId: COMPANY_C1_ID,
      company: 'C1', department: 'D2', role: 'user', mustChangePassword: true,
    })
    const limited = await tokenBody(await fixture.login('u4001', input.password))
    expect(limited).toHaveProperty('mustChangePassword', true)
    const next = credential()
    await fullToken(await fixture.change(limited.accessToken, input.password, next))
    expect(await fullToken(await fixture.login('u4001', next))).toMatchObject({
      username: 'u4001', displayName: '李四', employeeNo: 'emp-u4001', companyId: COMPANY_C1_ID,
      company: 'C1', department: 'D2', mustChangePassword: false,
    })
    const logDump = fixture.logs.join('\n')
    expect(logDump).toContain('enterprise.admin.audit')
    expect(logDump.includes(input.password)).toBe(false)
    expect(logDump.includes(next)).toBe(false)
  })

  it('T55 reports each missing required field without creating rows', async () => {
    const fixture = await userAdminFixture()
    const input = createInput('u4001')
    for (const key of Object.keys(input)) {
      const partial = Object.fromEntries(Object.entries(input).filter(([name]) => name !== key))
      await expectApiError(await fixture.user('POST', '', partial), 400, 'invalid_request', key)
    }
    expect(fixture.rows('SELECT count(*) AS count FROM users')).toEqual([{ count: 2 }])
  })

  it('T56 rejects a duplicate username and a duplicate employee number with distinct codes', async () => {
    const fixture = await userAdminFixture()
    const sameUsername = { ...createInput('u1001'), employeeNo: 'emp-other' }
    await expectApiError(await fixture.user('POST', '', sameUsername), 409, 'username_taken')
    await expectApiError(await fixture.login('u1001', sameUsername.password), 401, 'invalid_credentials')
    const sameEmployeeNo = { ...createInput('u4001'), employeeNo: '1001' }
    await expectApiError(await fixture.user('POST', '', sameEmployeeNo), 409, 'employee_no_taken')
    expect(fixture.rows("SELECT count(*) AS count FROM users WHERE username = 'u4001'")).toEqual([{ count: 0 }])
    expect(await fullToken(await fixture.login())).toMatchObject({
      displayName: '原账户名', employeeNo: '1001', company: 'C2', department: 'D2',
    })
  })

  it('T56b validates the company and department placement before creating a row', async () => {
    const fixture = await userAdminFixture()
    await expectApiError(await fixture.user('POST', '', { ...createInput('u4001'), companyId: 'cmp_missing' }),
      400, 'invalid_request', 'companyId')
    const { departmentName: _ignored, ...byDepartmentId } = createInput('u4001')
    void _ignored
    // D1 belongs to C1, so it cannot be assigned while the account stays in C2.
    await expectApiError(await fixture.user('POST', '', { ...byDepartmentId, companyId: COMPANY_C2_ID, departmentId: DEPARTMENT_D1_ID }),
      400, 'invalid_request', 'departmentId')
    expect(fixture.rows("SELECT count(*) AS count FROM users WHERE username = 'u4001'")).toEqual([{ count: 0 }])
  })

  it('T57 resets the credential, flags first change, and revokes the old session', async () => {
    const fixture = await userAdminFixture()
    const previous = await fullToken(await fixture.login())
    const replacement = credential()
    fixture.advance(1_000)
    const reset = await fixture.user('POST', MEMBER + '/reset-password', { password: replacement })
    expect(reset.status).toBe(200)
    await reset.json()
    await expectApiError(await fixture.login(), 401, 'invalid_credentials')
    await expectApiError(await fixture.refresh(previous.refreshToken), 401, 'refresh_token_invalid')
    await expectApiError(await fixture.change(previous.accessToken, replacement, credential()), 401, 'unauthorized')
    expect(await tokenBody(await fixture.login('u1001', replacement))).toHaveProperty('mustChangePassword', true)
    expect(fixture.rows("SELECT token_version FROM users WHERE username = 'u1001'")).toEqual([{ token_version: 1 }])
    expect(fixture.logs.join('\n').includes(replacement)).toBe(false)
  })

  it('T58 denies the existing refresh, model discovery, and inference credentials while disabled', async () => {
    const fixture = await userAdminFixture()
    const previous = await fullToken(await fixture.login())
    const disable = await fixture.user('POST', MEMBER + '/status', { status: 'disabled' })
    expect(disable.status).toBe(200)
    await disable.json()
    await expectApiError(await fixture.refresh(previous.refreshToken), 403, 'account_disabled')
    await expectApiError(await fixture.models(previous.accessToken), 403, 'account_disabled')
    await expectApiError(await fixture.chat(previous.accessToken), 403, 'account_disabled')
    expect(fixture.rows('SELECT revoked_at FROM refresh_tokens')).toEqual([{ revoked_at: START }])

    const enable = await fixture.user('POST', MEMBER + '/status', { status: 'active' })
    expect(enable.status).toBe(200)
    await enable.json()
    await expectApiError(await fixture.refresh(previous.refreshToken), 401, 'refresh_token_invalid')
    await fullToken(await fixture.login())
  })

  it('T63 invalidates access tokens issued before a disable and re-enable cycle', async () => {
    const fixture = await userAdminFixture()
    const previous = await fullToken(await fixture.login())
    expect((await fixture.models(previous.accessToken)).status).toBe(200)

    const disable = await fixture.user('POST', MEMBER + '/status', { status: 'disabled' })
    expect(disable.status).toBe(200)
    await disable.json()
    const enable = await fixture.user('POST', MEMBER + '/status', { status: 'active' })
    expect(enable.status).toBe(200)
    await enable.json()

    // The pre-disable access token stays rejected: disabling advanced its token version.
    await expectApiError(await fixture.models(previous.accessToken), 401, 'unauthorized')
    await expectApiError(await fixture.chat(previous.accessToken), 401, 'unauthorized')
    expect(fixture.rows("SELECT token_version FROM users WHERE username = 'u1001'")).toEqual([{ token_version: 1 }])
    const fresh = await fullToken(await fixture.login())
    expect((await fixture.models(fresh.accessToken)).status).toBe(200)
  })

  it('T59 clears the existing lock so correct credentials work immediately', async () => {
    const fixture = await userAdminFixture()
    const wrong = credential()
    for (let count = 0; count < 5; count++) await expectApiError(await fixture.login('u1001', wrong), 401, 'invalid_credentials')
    await expectApiError(await fixture.login(), 423, 'account_locked')
    const unlock = await fixture.user('POST', MEMBER + '/unlock')
    expect(unlock.status).toBe(200)
    expect(await unlock.json()).toMatchObject({ id: MEMBER_ID, lockedUntil: null })
    expect(fixture.rows("SELECT failed_attempts, locked_until FROM users WHERE username = 'u1001'"))
      .toEqual([{ failed_attempts: 0, locked_until: null }])
    await fullToken(await fixture.login())
  })

  it('T60 immediately exposes an edited profile and company grants on existing sessions and in search', async () => {
    const fixture = await userAdminFixture()
    const previous = await fullToken(await fixture.login())
    const beforeModels = await fixture.models(previous.accessToken)
    expect(beforeModels.status).toBe(200)
    expect(await beforeModels.json()).toEqual({ object: 'list', data: [] })

    const edited = { displayName: '李四（新）', companyId: COMPANY_C1_ID, departmentName: 'D1' }
    const update = await fixture.user('PATCH', MEMBER, edited)
    expect(update.status).toBe(200)
    expect(await update.json()).toMatchObject({ displayName: '李四（新）', company: 'C1', department: 'D1' })

    const afterModels = await fixture.models(previous.accessToken)
    expect(afterModels.status).toBe(200)
    expect(await afterModels.json()).toMatchObject({
      object: 'list',
      data: [{ id: 'B', object: 'model', displayName: '模型 B' }],
    })

    await expectApiError(await fixture.change(previous.accessToken, fixture.memberPassword, fixture.memberPassword),
      400, 'password_unchanged')
    expect(await fullToken(await fixture.refresh(previous.refreshToken))).toMatchObject({ company: 'C1', department: 'D1' })
    const list = await fixture.user('GET', '?q=' + encodeURIComponent('李四（新）'))
    expect(list.status).toBe(200)
    const body: unknown = await list.json()
    expect(body).toMatchObject([{ id: MEMBER_ID, displayName: '李四（新）', company: 'C1', department: 'D1', role: 'user', status: 'active' }])
    expect(JSON.stringify(body)).not.toMatch(/password_hash|"password"/iu)
  })

  it('T60b searches by employee number, company, and department and filters by organization', async () => {
    const fixture = await userAdminFixture()
    const byEmployeeNo = await fixture.user('GET', '?search=' + encodeURIComponent('1001'))
    expect(byEmployeeNo.status).toBe(200)
    expect(await byEmployeeNo.json()).toMatchObject([{ id: MEMBER_ID, employeeNo: '1001' }])
    const byCompany = await fixture.user('GET', '?search=C2')
    expect(await byCompany.json()).toMatchObject([{ id: MEMBER_ID }])
    const byCompanyId = await fixture.user('GET', '?companyId=' + COMPANY_C2_ID)
    expect(await byCompanyId.json()).toMatchObject([{ id: MEMBER_ID }])
    const byOtherCompany = await fixture.user('GET', '?companyId=' + COMPANY_C1_ID)
    expect(await byOtherCompany.json()).toEqual([])
    const byDepartment = await fixture.user('GET', '?search=D2')
    expect(await byDepartment.json()).toMatchObject([{ id: MEMBER_ID }])
  })

  it('T60c rejects employee number conflicts and cross-company department edits', async () => {
    const fixture = await userAdminFixture()
    await expectApiError(await fixture.user('PATCH', MEMBER, { employeeNo: 'admin' }), 409, 'employee_no_taken')
    // D1 belongs to C1, so it cannot be assigned while the member stays in C2.
    await expectApiError(await fixture.user('PATCH', MEMBER, { departmentId: DEPARTMENT_D1_ID }),
      400, 'invalid_request', 'departmentId')
    const moved = await fixture.user('PATCH', MEMBER, { companyId: COMPANY_C1_ID, departmentId: DEPARTMENT_D1_ID })
    expect(moved.status).toBe(200)
    expect(await moved.json()).toMatchObject({ companyId: COMPANY_C1_ID, company: 'C1', department: 'D1' })
  })

  it('T56c rejects usernames containing internal whitespace and preserves credentials verbatim', async () => {
    const fixture = await userAdminFixture()
    for (const username of ['li ming', 'li\tming', 'li\nming']) {
      await expectApiError(await fixture.user('POST', '', { ...createInput('u4101'), username }),
        400, 'invalid_request', 'username')
    }
    expect(fixture.rows("SELECT count(*) AS count FROM users WHERE username LIKE 'u410%'")).toEqual([{ count: 0 }])

    // Leading and trailing credential characters are significant: the stored
    // hash is derived from the exact submitted bytes, never a trimmed copy.
    const exact = ' Qwerty-9701 '
    const created = await fixture.user('POST', '', { ...createInput('u4102'), password: exact })
    expect(created.status).toBe(201)
    const body = await tokenBody(await fixture.login('u4102', exact))
    expect(body).toHaveProperty('mustChangePassword', true)
    await expectApiError(await fixture.login('u4102', exact.trim()), 401, 'invalid_credentials')
    // A whitespace-only or too-short credential is refused up front.
    await expectApiError(await fixture.user('POST', '', { ...createInput('u4103'), password: '   ' }),
      400, 'invalid_request', 'password')
    await expectApiError(await fixture.user('POST', '', { ...createInput('u4104'), password: 'Ab1-9zz' }),
      400, 'invalid_request', 'password')
  })

  it('T61 prevents both disabling and demoting the last active administrator', async () => {
    const fixture = await userAdminFixture()
    const [admin] = fixture.rows("SELECT id FROM users WHERE role = 'admin'")
    const id = admin?.['id']
    assert(typeof id === 'string')
    await expectApiError(await fixture.user('POST', '/' + id + '/status', { status: 'disabled' }), 409, 'last_admin')
    await expectApiError(await fixture.user('PATCH', '/' + id, { role: 'user' }), 409, 'last_admin')
    expect(fixture.rows("SELECT role, status, token_version FROM users WHERE username = 'admin'"))
      .toEqual([{ role: 'admin', status: 'active', token_version: 0 }])
  })

  it('T62 admits two admin sessions but concurrent duplicate creates commit only once', async () => {
    const fixture = await userAdminFixture()
    fixture.advance(1_000)
    const second = await fixture.adminLogin()
    for (const token of [fixture.adminToken, second]) {
      const users = await fixture.user('GET', '', undefined, token)
      expect(users.status).toBe(200)
      await users.json()
    }
    const results = await Promise.all([
      fixture.user('POST', '', createInput('u5001')),
      fixture.user('POST', '', createInput('u5001'), second),
    ])
    expect(results.map(response => response.status).sort()).toEqual([201, 409])
    for (const response of results) {
      if (response.status === 409) await expectApiError(response, 409, 'username_taken')
      else await response.json()
    }
    expect(fixture.rows("SELECT count(*) AS count FROM users WHERE username = 'u5001'")).toEqual([{ count: 1 }])
  })

  it('enforces administrator authorization, invalidates tokens on role change, and serves user shell assets', async () => {
    const fixture = await userAdminFixture()
    const member = await fullToken(await fixture.login())
    await expectApiError(await fixture.user('GET', '', undefined, ''), 401, 'unauthorized')
    await expectApiError(await fixture.user('GET', '', undefined, member.accessToken), 403, 'admin_required')
    await expectApiError(await fixture.user('PATCH', '/usr_missing', { displayName: '缺失' }), 404, 'not_found')

    const promoted = await fixture.user('PATCH', MEMBER, { role: 'admin' })
    expect(promoted.status).toBe(200)
    await promoted.json()
    await expectApiError(await fixture.user('GET', '', undefined, member.accessToken), 401, 'unauthorized')
    expect(fixture.rows("SELECT role, token_version FROM users WHERE username = 'u1001'"))
      .toEqual([{ role: 'admin', token_version: 1 }])

    const page = await fetch(fixture.origin + '/admin/users')
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('src="/admin/assets/index.js"')
    const view = await fetch(fixture.origin + '/admin/assets/index.js')
    expect(view.status).toBe(200)
    expect(view.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(await view.text()).toContain('/users')
  })
})
