/** Exercise CSV account imports through the administrator listener and SQLite. */
import { expect, test } from 'vitest'
import { credential, expectApiError, tokenBody, userAdminFixture } from './admin-users-fixture.ts'

const HEADER = 'username,displayName,company,department,password'
const IMPORT_PATH = '/admin/api/users/import'
type Fixture = Awaited<ReturnType<typeof userAdminFixture>>

function row(username: string, secret: string, department = 'D1'): string {
  return username + ',Fixture Member,C1,' + department + ',' + secret
}

function upload(fixture: Fixture, csv: string): Promise<Response> {
  return fetch(fixture.origin + IMPORT_PATH, {
    method: 'POST', headers: { authorization: 'Bearer ' + fixture.adminToken, 'content-type': 'text/csv; charset=utf-8' }, body: csv,
  })
}

async function importResult(response: Response): Promise<unknown> {
  expect(response.status).toBe(200)
  return response.json()
}

test('T63 imports three accounts with first-change credentials from an RFC 4180 CSV', async () => {
  const fixture = await userAdminFixture()
  const first = credential()
  const second = credential()
  const third = credential()
  const csv = '\uFEFF department ,username,company,password,displayName\r\n'
    + 'D1,u6001,C1,' + first + ',"张, ""三""\r\n研发"\r\n'
    + 'D1,u6002,C1,' + second + ',Member Two\r\n'
    + 'D2,u6003,C1,' + third + ',Member Three\r\n'
  expect(await importResult(await upload(fixture, csv))).toEqual({ created: 3, failed: 0, errors: [] })
  for (const [username, secret] of [['u6001', first], ['u6002', second], ['u6003', third]] as const) {
    const body = await tokenBody(await fixture.login(username, secret))
    expect(body).toMatchObject({ username, mustChangePassword: true })
    expect(body).not.toHaveProperty('refreshToken')
    if (username === 'u6001') expect(body).toMatchObject({ displayName: '张, "三"\r\n研发' })
  }
  const logDump = fixture.logs.join('\n')
  expect(logDump).toContain('enterprise.admin.audit')
  for (const secret of [first, second, third]) expect(logDump.includes(secret)).toBe(false)
})

test('T64 reports a duplicate data row and creates the other two accounts', async () => {
  const fixture = await userAdminFixture()
  const sql = "SELECT display_name, company, department, password_hash FROM users WHERE username = 'u1001'"
  const original = fixture.rows(sql)
  const secret = credential()
  const csv = [HEADER, row('u7001', secret), row('u1001', secret), row('u7002', secret)].join('\n')
  expect(await importResult(await upload(fixture, csv))).toEqual({
    created: 2, failed: 1, errors: [{ line: 2, username: 'u1001', code: 'username_taken' }],
  })
  expect(fixture.rows(sql)).toEqual(original)
  expect(fixture.rows("SELECT username FROM users WHERE username LIKE 'u700%' ORDER BY username")).toEqual([
    { username: 'u7001' }, { username: 'u7002' },
  ])
})

test('T65 distinguishes header-only files, missing headers, and blank rows', async () => {
  const fixture = await userAdminFixture()
  const secret = credential()
  expect(await importResult(await upload(fixture, HEADER))).toEqual({ created: 0, failed: 0, errors: [] })
  await expectApiError(await upload(fixture, 'username,displayName,company,password\nu6501,Member,C1,' + secret),
    400, 'invalid_request', 'department')
  expect(fixture.rows("SELECT username FROM users WHERE username = 'u6501'")).toEqual([])
  const csv = [HEADER, '', row('u6501', secret), row('u6502', secret, '')].join('\n')
  const result = await importResult(await fixture.user('POST', '/import', { csv }))
  expect(result).toEqual({
    created: 1, failed: 1, errors: [{ line: 3, username: 'u6502', code: 'invalid_request', field: 'department' }],
  })
  expect(fixture.rows("SELECT username FROM users WHERE username LIKE 'u650%'")).toEqual([{ username: 'u6501' }])
})

test('T66 reimporting the same file leaves the three original hashes in place', async () => {
  const fixture = await userAdminFixture()
  const csv = [HEADER, row('u6001', credential()), row('u6002', credential()), row('u6003', credential())].join('\n')
  expect(await importResult(await upload(fixture, csv))).toEqual({ created: 3, failed: 0, errors: [] })
  const sql = "SELECT username, password_hash FROM users WHERE username LIKE 'u600%' ORDER BY username"
  const original = fixture.rows(sql)
  expect(await importResult(await upload(fixture, csv))).toEqual({
    created: 0, failed: 3, errors: [
      { line: 1, username: 'u6001', code: 'username_taken' },
      { line: 2, username: 'u6002', code: 'username_taken' },
      { line: 3, username: 'u6003', code: 'username_taken' },
    ],
  })
  expect(fixture.rows(sql)).toEqual(original)
})

test('T67 concurrent files create the shared account once and preserve both unique accounts', async () => {
  const fixture = await userAdminFixture()
  const files = [
    [HEADER, row('u8001', credential()), row('u8002', credential())].join('\n'),
    [HEADER, row('u8001', credential()), row('u8003', credential())].join('\n'),
  ]
  const results = await Promise.all(files.map(async csv => importResult(await upload(fixture, csv))))
  expect(results).toEqual(expect.arrayContaining([
    { created: 2, failed: 0, errors: [] },
    { created: 1, failed: 1, errors: [{ line: 1, username: 'u8001', code: 'username_taken' }] },
  ]))
  expect(fixture.rows("SELECT username FROM users WHERE username LIKE 'u800%' ORDER BY username")).toEqual([
    { username: 'u8001' }, { username: 'u8002' }, { username: 'u8003' },
  ])
})

test('requires an administrator and bounds both CSV request formats by byte count', async () => {
  const csv = HEADER + '\n' + row('u6601', credential()).replace('Fixture Member', '研发')
  const fixture = await userAdminFixture(Buffer.byteLength(csv) - 1)
  await expectApiError(await fixture.json(IMPORT_PATH, 'POST', { csv }), 401, 'unauthorized')
  const member = await tokenBody(await fixture.login())
  await expectApiError(await fixture.user('POST', '/import', { csv }, member.accessToken), 403, 'admin_required')
  await expectApiError(await upload(fixture, csv), 400, 'invalid_request')
  await expectApiError(await fixture.user('POST', '/import', { csv }), 400, 'invalid_request')
  expect(fixture.rows("SELECT username FROM users WHERE username = 'u6601'")).toEqual([])
})

test('reports malformed CSV before writing any account', async () => {
  const fixture = await userAdminFixture()
  const csv = [HEADER, row('u6701', credential()), 'u6702,"unfinished'].join('\n')
  await expectApiError(await upload(fixture, csv), 400, 'invalid_request', 'csv')
  expect(fixture.rows("SELECT username FROM users WHERE username LIKE 'u670%'")).toEqual([])
})
