/** Verify the five-field user-management API through the same HTTP listener as authentication. */
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, describe, expect, it, onTestFinished } from 'vitest'
import { openEnterpriseDb } from '../src/db/schema.ts'
import { adminRoutes, usersRoute } from '../src/http/admin-routes.ts'
import { AuthService } from '../src/services/auth-service.ts'
import { UserAdminService } from '../src/services/user-admin-service.ts'
import {
  COMPANY_C1_ID, COMPANY_C2_ID, credential, DEPARTMENT_D1_ID, DEPARTMENT_D2_ID, expectApiError, MEMBER_ID, START,
  tokenBody, userAdminFixture,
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
    await expectApiError(await fixture.user('POST', MEMBER + '/reset-password', { password: 'short' }),
      400, 'invalid_request', 'password')
    expect(fixture.rows("SELECT token_version FROM users WHERE username = 'u1001'")).toEqual([{ token_version: 0 }])
    await expectApiError(await fixture.user('POST', MEMBER + '/reset-password', { password: '        ' }),
      400, 'invalid_request', 'password')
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
    expect(await beforeModels.json()).toEqual({ object: 'list', providerDisplayName: '机载', data: [] })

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

  it('rejects over-limit usernames, company identifiers, and credentials', async () => {
    const fixture = await userAdminFixture()
    await expectApiError(await fixture.user('POST', '', { ...createInput('u4201'), username: 'u'.repeat(129) }),
      400, 'invalid_request', 'username')
    await expectApiError(await fixture.user('POST', '', { ...createInput('u4202'), companyId: 'c'.repeat(129) }),
      400, 'invalid_request', 'companyId')
    await expectApiError(await fixture.user('POST', '', { ...createInput('u4203'), password: 'p'.repeat(1025) }),
      400, 'invalid_request', 'password')
    await expectApiError(await fixture.user('POST', MEMBER + '/reset-password', { password: 'p'.repeat(1025) }),
      400, 'invalid_request', 'password')
    expect(fixture.rows("SELECT count(*) AS count FROM users WHERE username LIKE 'u420%'")).toEqual([{ count: 0 }])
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
    await expectApiError(await fixture.user('GET', '', undefined, member.accessToken), 401, 'unauthorized')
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

  it('validates optional create fields and edit, status, unlock, and missing-user branches', async () => {
    const fixture = await userAdminFixture()
    const base = createInput('u9101')
    for (const [patch, field] of [
      [{ departmentId: '' }, 'departmentId'],
      [{ departmentName: '   ' }, 'departmentName'],
      [{ role: 'owner' }, 'role'],
      [{ mustChangePassword: 'yes' }, 'mustChangePassword'],
    ] as const) {
      await expectApiError(await fixture.user('POST', '', { ...base, ...patch }), 400, 'invalid_request', field)
    }
    const created = await fixture.user('POST', '', base)
    expect(created.status).toBe(201)
    const createdBody = await created.json() as { id: string }
    const target = '/' + createdBody.id
    expect((await fixture.user('PATCH', target, { employeeNo: 'emp-new-9101' })).status).toBe(200)
    await expectApiError(await fixture.user('PATCH', target, { companyId: 'cmp_missing' }), 400, 'invalid_request', 'companyId')
    await expectApiError(await fixture.user('PATCH', target, { companyId: COMPANY_C2_ID }), 400, 'invalid_request', 'departmentId')
    expect((await fixture.user('PATCH', target, { status: 'active' })).status).toBe(200)
    expect((await fixture.user('PATCH', target, { status: 'disabled' })).status).toBe(200)
    const mustChange = await fixture.user('PATCH', target, { mustChangePassword: true })
    expect(mustChange.status).toBe(200)
    expect(await mustChange.json()).toMatchObject({ mustChangePassword: true })
    const missingId = 'usr_' + '0'.repeat(32)
    await expectApiError(await fixture.user('POST', '/' + missingId + '/status', { status: 'disabled' }), 404, 'not_found')
    await expectApiError(await fixture.user('POST', '/' + missingId + '/unlock'), 404, 'not_found')
  })

  it('covers malformed user routes, import validation, and edit payload branches', async () => {
    const fixture = await userAdminFixture()
    const malformedCreate = await fetch(fixture.origin + '/admin/api/users', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + fixture.adminToken, 'content-type': 'application/json' },
      body: '{',
    })
    await expectApiError(malformedCreate, 400, 'invalid_request')
    await expectApiError(await fixture.user('PATCH', '/a/b/c', {}), 404, 'not_found')
    await expectApiError(await fixture.user('PATCH', '/%E0%A4%A', {}), 404, 'not_found')
    await expectApiError(await fixture.user('PATCH', '/export/status', { status: 'active' }), 404, 'not_found')
    expect((await fixture.user('GET', MEMBER + '/unlock')).status).toBe(405)
    await expectApiError(await fixture.user('PATCH', MEMBER + '/unknown', {}), 404, 'not_found')
    expect((await fixture.user('GET', MEMBER)).status).toBe(405)
    expect((await fixture.user('GET', MEMBER + '/status')).status).toBe(405)
    const malformedEdit = await fetch(fixture.origin + '/admin/api/users' + MEMBER, {
      method: 'PATCH',
      headers: { authorization: 'Bearer ' + fixture.adminToken, 'content-type': 'application/json' },
      body: '{',
    })
    await expectApiError(malformedEdit, 400, 'invalid_request')
    await expectApiError(await fixture.user('POST', MEMBER + '/status', { status: 'bogus' }), 400, 'invalid_request', 'status')
    await expectApiError(await fixture.user('POST', MEMBER + '/reset-password', {
      password: credential(), mustChangePassword: 'yes',
    }), 400, 'invalid_request', 'mustChangePassword')
    await expectApiError(await fixture.user('PATCH', MEMBER, { displayName: 123 }), 400, 'invalid_request', 'displayName')
    await expectApiError(await fixture.user('PATCH', MEMBER, { role: 'owner' }), 400, 'invalid_request', 'role')
    await expectApiError(await fixture.user('PATCH', MEMBER, { status: 'bogus' }), 400, 'invalid_request', 'status')
    await expectApiError(await fixture.user('PATCH', MEMBER, { mustChangePassword: 'yes' }), 400, 'invalid_request', 'mustChangePassword')

    expect((await fixture.user('GET', '/import')).status).toBe(405)
    await expectApiError(await fixture.user('POST', '/import', {}), 400, 'invalid_request', 'csv')
    await expectApiError(await fixture.user('POST', '/import', { csv: 'a,"unterminated' }), 400, 'invalid_request', 'csv')
    expect((await fixture.user('GET', '/import/preview')).status).toBe(405)
    const malformedPreview = await fetch(fixture.origin + '/admin/api/users/import/preview', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + fixture.adminToken, 'content-type': 'text/csv' },
      body: 'a,"unterminated',
    })
    await expectApiError(malformedPreview, 400, 'invalid_request', 'csv')
    expect((await fixture.user('POST', '/import-template')).status).toBe(405)
    expect((await fixture.user('POST', '/export')).status).toBe(405)

    const blankCsv = 'username,displayName,employeeNo,company,department,password\n\nu9201,Name,emp-u9201,C1,D1,short\nu9202,Name\n'
    const blankImport = await fetch(fixture.origin + '/admin/api/users/import', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + fixture.adminToken, 'content-type': 'text/csv' },
      body: blankCsv,
    })
    expect(blankImport.status).toBe(200)
    await blankImport.json()
    expect((await fixture.user('PUT', '')).status).toBe(405)
    expect((await fixture.json('/admin/api/users?companyId=&departmentId=', 'GET', undefined, fixture.adminToken)).status).toBe(200)
    expect((await fixture.json('/admin/api/users?departmentId=' + DEPARTMENT_D2_ID, 'GET', undefined, fixture.adminToken)).status).toBe(200)
    const emptyExport = await fetch(fixture.origin + '/admin/api/users/export?search=&companyId=&departmentId=', {
      headers: { authorization: 'Bearer ' + fixture.adminToken },
    })
    expect(emptyExport.status).toBe(200)
    const filteredExport = await fetch(fixture.origin + '/admin/api/users/export?departmentId=' + DEPARTMENT_D2_ID, {
      headers: { authorization: 'Bearer ' + fixture.adminToken },
    })
    expect(filteredExport.status).toBe(200)
  })

  it('covers admin route guard, import/preview closing states, and failed request bodies', async () => {
    const ctx = new Context()
    const adminPassword = credential()
    const db = await openEnterpriseDb({
      dbPath: ':memory:', bootstrapAdminUsername: 'admin', bootstrapAdminPassword: adminPassword,
    })
    db.exec('UPDATE users SET must_change_password = 0')
    const auth = new AuthService(db, () => START)
    const users = new UserAdminService(db, () => START)
    onTestFinished(async () => {
      try {
        await ctx.fiber.dispose()
      } finally {
        await auth.close()
        await users.close()
        if (db.isOpen) db.close()
      }
    })
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    const route = usersRoute(auth, users, 4096, 4096)
    const unregisterUsers = ctx.webServer.register({ ...route, auth: 'anonymous' })
    const adminLoginRoutes = adminRoutes(auth, 4096)
    const unregisterAdmin = adminLoginRoutes.map(item => ctx.webServer.register({ ...item, auth: 'anonymous' }))
    onTestFinished(() => {
      unregisterUsers()
      for (const unregister of unregisterAdmin) unregister()
    })
    const origin = ctx.webServer.getOrigin()
    const login = await auth.login('admin', adminPassword, 'admin')
    assert(login.kind === 'success')
    assert('accessToken' in login.body)
    const token = login.body.accessToken
    const adminId = db.prepare("SELECT id FROM users WHERE username = 'admin'").get()?.['id']
    assert(typeof adminId === 'string')
    users.resetPassword = async () => ({ kind: 'invalid_request', field: 'password' })
    const resetInvalid = await fetch(origin + '/admin/api/users/' + adminId + '/reset-password', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ password: credential() }),
    })
    expect(resetInvalid.status).toBe(400)
    expect(await resetInvalid.json()).toMatchObject({ error: { field: 'password' } })

    db.exec('PRAGMA foreign_keys = OFF; DELETE FROM departments; DELETE FROM companies')
    const template = await fetch(origin + '/admin/api/users/import-template', {
      headers: { authorization: 'Bearer ' + token },
    })
    expect(template.status).toBe(200)
    await template.arrayBuffer()

    const fakeRes = (): { res: ServerResponse; state: { status: number; body: string } } => {
      const res = new ServerResponse(new IncomingMessage(new Socket()))
      const state = { status: 0, body: '' }
      Object.assign(res, {
        writeHead(status: number) { state.status = status; return res },
        end(chunk?: string | Buffer) { state.body = chunk === undefined ? '' : String(chunk); return res },
      })
      return { res, state }
    }
    for (const contentType of ['text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']) {
      const fakeReq = new IncomingMessage(new Socket())
      Object.assign(fakeReq, {
        method: 'POST',
        url: '/admin/api/users/import',
        headers: { authorization: 'Bearer ' + token, 'content-type': contentType },
        iterator() {
          return (async function* () { throw new Error('stream failure') })()
        },
        resume() {},
      })
      const fake = fakeRes()
      await route.handler(fakeReq, fake.res)
      expect(fake.state.status).toBe(400)
    }

    await users.close()
    const closedImport = await fetch(origin + '/admin/api/users/import', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ csv: 'username,displayName,employeeNo,company,department,password\n' }),
    })
    expect(closedImport.status).toBe(503)
    const closedPreview = await fetch(origin + '/admin/api/users/import/preview', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'text/csv' },
      body: 'username,displayName,employeeNo,company,department,password\n',
    })
    expect(closedPreview.status).toBe(503)

    await auth.close()
    const guarded = await fetch(origin + '/admin/api/users', { headers: { authorization: 'Bearer ' + token } })
    expect(guarded.status).toBe(503)
    const fallback = await fetch(origin + '/admin/api/unknown', { headers: { authorization: 'Bearer ' + token } })
    expect(fallback.status).toBe(503)
  })
})
