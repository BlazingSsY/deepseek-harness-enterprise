/** Exercise the `.xlsx` template, preview, import, and export routes end to end. */
import { describe, expect, it } from 'vitest'
import { buildUserXlsx, parseUserXlsx } from '../src/xlsx/user-xlsx.ts'
import { COMPANY_C1_ID, credential, expectApiError, MEMBER_ID, tokenBody, userAdminFixture } from './admin-users-fixture.ts'

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const HEADERS = ['账号名', '用户名', '工号', '公司', '部门', '初始密码']

type Fixture = Awaited<ReturnType<typeof userAdminFixture>>

function importFile(rows: string[][]): Buffer {
  return buildUserXlsx({ headers: HEADERS, rows, textColumns: [2] })
}

function upload(fixture: Fixture, bytes: Buffer, path = '/admin/api/users/import'): Promise<Response> {
  return fetch(fixture.origin + path, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + fixture.adminToken, 'content-type': XLSX_MIME },
    body: new Uint8Array(bytes),
  })
}

async function responseBody(response: Response, status = 200): Promise<Record<string, unknown>> {
  expect(response.status).toBe(status)
  return response.json() as Promise<Record<string, unknown>>
}

describe('xlsx user bulk import', () => {
  it('serves the import template with a text-formatted employee number column', async () => {
    const fixture = await userAdminFixture()
    const response = await fetch(fixture.origin + '/admin/api/users/import-template', {
      headers: { authorization: 'Bearer ' + fixture.adminToken },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe(XLSX_MIME)
    expect(response.headers.get('content-disposition')).toContain(encodeURIComponent('用户批量导入模板.xlsx'))
    const bytes = Buffer.from(await response.arrayBuffer())
    // The template parses back with the standard headers and one example row.
    const sheet = parseUserXlsx(bytes)
    expect(sheet.headers).toEqual(HEADERS)
    expect(sheet.rows).toHaveLength(1)
    const example = sheet.rows[0]?.['cells'] ?? []
    expect(example[0]).toBe('zhang.san')
    expect(example[1]).toBe('张三')
    expect(example[2]).toBe('00101')
    expect(example[3]).toBe('C1')
    expect(example[4]).toBe('综合部')
    expect(example[5]?.length ?? 0).toBeGreaterThanOrEqual(8)
    // The example employee number is written with the text style so Excel keeps its leading zeros.
    expect(bytes.toString('utf8')).toContain('<c r="C2" t="inlineStr" s="1">')
    // No tier labels anywhere in the template.
    expect(bytes.toString('utf8')).not.toMatch(/一级|二级|三级/u)
  })

  it('imports an xlsx upload with leading-zero employee numbers and auto-created departments', async () => {
    const fixture = await userAdminFixture()
    const first = credential()
    const second = credential()
    const bytes = importFile([
      ['zhang.san', '张三', '00101', 'C1', '综合部', first],
      ['li.ming', '李明', '003821', 'C1', '研发部', second],
    ])
    expect(await responseBody(await upload(fixture, bytes))).toEqual({ created: 2, failed: 0, errors: [] })
    expect(fixture.rows("SELECT employee_no FROM users WHERE username = 'zhang.san'")).toEqual([{ employee_no: '00101' }])
    expect(fixture.rows("SELECT employee_no FROM users WHERE username = 'li.ming'")).toEqual([{ employee_no: '003821' }])
    // New departments were filed under the existing company.
    expect(fixture.rows(`
      SELECT d.name FROM departments d JOIN companies c ON c.id = d.company_id
      WHERE c.name = 'C1' ORDER BY d.name
    `)).toMatchObject([{ name: 'D1' }, { name: '研发部' }, { name: '综合部' }])
    for (const [username, secret] of [['zhang.san', first], ['li.ming', second]] as const) {
      const body = await tokenBody(await fixture.login(username, secret))
      expect(body).toMatchObject({ username, employeeNo: username === 'zhang.san' ? '00101' : '003821', mustChangePassword: true, company: 'C1' })
    }
  })

  it('previews an xlsx read-only with Excel row numbers and no writes', async () => {
    const fixture = await userAdminFixture()
    const secret = credential()
    const bytes = importFile([
      ['zhang.san', '张三', '00101', 'C1', '综合部', secret],
      ['zhang.san', '张三', '00102', 'C1', '综合部', secret],
      ['li.ming', '李明', '003821', 'missing', '研发部', secret],
      ['wang.wu', '王五', '1001', 'C1', '新部门', 'short'],
      ['zhao.liu', '赵六', '003822', 'C1', '新部门', secret],
    ])
    const body = await responseBody(await upload(fixture, bytes, '/admin/api/users/import/preview'))
    expect(body['total']).toBe(5)
    expect(body['validCount']).toBe(2)
    expect(body['errorCount']).toBe(3)
    expect(body['rows']).toEqual([
      { line: 2, username: 'zhang.san', displayName: '张三', employeeNo: '00101', company: 'C1', department: '综合部',
        status: 'ok', willCreateDepartment: true },
      { line: 3, username: 'zhang.san', displayName: '张三', employeeNo: '00102', company: 'C1', department: '综合部',
        status: 'error', code: 'duplicate_username_in_file', field: 'username', message: '账号名在文件内重复' },
      { line: 4, username: 'li.ming', displayName: '李明', employeeNo: '003821', company: 'missing', department: '研发部',
        status: 'error', code: 'company_not_found', field: 'company', message: '单位不存在，请先在组织分级中创建该单位' },
      { line: 5, username: 'wang.wu', displayName: '王五', employeeNo: '1001', company: 'C1', department: '新部门',
        status: 'error', code: 'invalid_request', field: 'password', message: '字段为空或格式无效' },
      { line: 6, username: 'zhao.liu', displayName: '赵六', employeeNo: '003822', company: 'C1', department: '新部门',
        status: 'ok', willCreateDepartment: true },
    ])
    // The preview wrote no users and no departments.
    expect(fixture.rows("SELECT COUNT(*) AS count FROM users WHERE username LIKE 'z%'")).toEqual([{ count: 0 }])
    expect(fixture.rows("SELECT COUNT(*) AS count FROM departments WHERE name = '新部门'")).toEqual([{ count: 0 }])
  })

  it('imports an xlsx with per-row diagnostics using Excel row numbers', async () => {
    const fixture = await userAdminFixture()
    const secret = credential()
    const bytes = importFile([
      ['zhang.san', '张三', '00101', 'C1', '综合部', secret],
      ['u1001', '成员', 'other', 'C1', '综合部', secret],
      ['li.ming', '李明', '1001', 'C1', '研发部', secret],
      ['wang.wu', '王五', '00102', 'missing', '综合部', secret],
    ])
    expect(await responseBody(await upload(fixture, bytes))).toEqual({
      created: 1,
      failed: 3,
      errors: [
        { line: 3, username: 'u1001', employeeNo: 'other', code: 'username_taken' },
        { line: 4, username: 'li.ming', employeeNo: '1001', code: 'employee_no_taken' },
        { line: 5, username: 'wang.wu', employeeNo: '00102', code: 'company_not_found', field: 'company' },
      ],
    })
    expect(fixture.rows("SELECT username FROM users WHERE username = 'zhang.san'")).toHaveLength(1)
    expect(fixture.rows("SELECT COUNT(*) AS count FROM users WHERE username IN ('li.ming', 'wang.wu')")).toEqual([{ count: 0 }])
  })

  it('rejects malformed archives and oversized uploads safely', async () => {
    const fixture = await userAdminFixture()
    await expectApiError(await upload(fixture, Buffer.from('this is not a zip file at all.......')), 400, 'invalid_request', 'file')
    const tooBig = Buffer.alloc(10 * 1024 * 1024 + 1)
    await expectApiError(await upload(fixture, tooBig), 400, 'invalid_request')
    expect(fixture.rows("SELECT COUNT(*) AS count FROM users WHERE role = 'user'")).toEqual([{ count: 1 }])
  })

  it('exports the filtered user list as an xlsx with text employee numbers', async () => {
    const fixture = await userAdminFixture()
    const secret = credential()
    const created = await fixture.user('POST', '', {
      username: 'export.user', displayName: '导出用户', employeeNo: '00101', companyId: COMPANY_C1_ID,
      departmentName: '综合部', password: secret,
    })
    expect(created.status).toBe(201)

    const response = await fetch(
      fixture.origin + '/admin/api/users/export?search=export&companyId=' + COMPANY_C1_ID,
      { headers: { authorization: 'Bearer ' + fixture.adminToken } },
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe(XLSX_MIME)
    expect(response.headers.get('content-disposition')).toContain(encodeURIComponent('用户名单.xlsx'))
    const sheet = parseUserXlsx(Buffer.from(await response.arrayBuffer()))
    expect(sheet.headers).toEqual(['账号名', '用户名', '工号', '公司', '部门', '角色', '状态', '锁定至', '待改密', '创建时间', '更新时间'])
    expect(sheet.rows).toHaveLength(1)
    const cells = sheet.rows[0]?.['cells'] ?? []
    expect(cells[0]).toBe('export.user')
    expect(cells[1]).toBe('导出用户')
    expect(cells[2]).toBe('00101')
    expect(cells[3]).toBe('C1')
    expect(cells[4]).toBe('综合部')
    expect(cells[5]).toBe('user')
    expect(cells[6]).toBe('active')
    expect(cells[7]).toBe('')
    expect(cells[8]).toBe('是')

    // The ids filter selects exactly the requested account.
    const byIds = await fetch(fixture.origin + '/admin/api/users/export?ids=' + MEMBER_ID, {
      headers: { authorization: 'Bearer ' + fixture.adminToken },
    })
    const idsSheet = parseUserXlsx(Buffer.from(await byIds.arrayBuffer()))
    expect(idsSheet.rows).toHaveLength(1)
    expect(idsSheet.rows[0]?.['cells'][0]).toBe('u1001')
    expect(idsSheet.rows[0]?.['cells'][2]).toBe('1001')
  })

  it('rejects usernames with internal whitespace and keeps credentials verbatim on import', async () => {
    const fixture = await userAdminFixture()
    const secret = credential()
    const spaced = ' Qwerty-8801 '
    const bytes = importFile([
      ['li ming', '李明', '00201', 'C1', '综合部', secret],
      ['li\tming', '李明', '00202', 'C1', '综合部', secret],
      ['wang.wu', '王五', '00203', 'C1', '综合部', spaced],
    ])
    expect(await responseBody(await upload(fixture, bytes))).toEqual({
      created: 1,
      failed: 2,
      errors: [
        { line: 2, username: 'li ming', employeeNo: '00201', code: 'invalid_request', field: 'username' },
        { line: 3, username: 'li\tming', employeeNo: '00202', code: 'invalid_request', field: 'username' },
      ],
    })
    // The imported account's credential is hashed from the exact cell bytes
    // (spaces included), not a trimmed copy.
    const signedIn = await tokenBody(await fixture.login('wang.wu', spaced))
    expect(signedIn).toHaveProperty('mustChangePassword', true)
    await expectApiError(await fixture.login('wang.wu', spaced.trim()), 401, 'invalid_credentials')

    // The preview flags the same rows with the dedicated message.
    const preview = await responseBody(await upload(fixture, importFile([
      ['li ming', '李明', '00201', 'C1', '综合部', secret],
      ['ok.user', '李明', '00204', 'C1', '新部门', secret],
    ]), '/admin/api/users/import/preview'))
    expect(preview['errorCount']).toBe(1)
    expect((preview['rows'] as Array<Record<string, unknown>>)[0]).toMatchObject({
      line: 2, username: 'li ming', status: 'error', code: 'username_whitespace', field: 'username',
      message: '账号名不能包含空白字符',
    })
  })

  it('requires an administrator for template, preview, import, and export', async () => {
    const fixture = await userAdminFixture()
    const member = (await tokenBody(await fixture.login())).accessToken
    const template = await fetch(fixture.origin + '/admin/api/users/import-template')
    expect(template.status).toBe(401)
    for (const path of ['/admin/api/users/import/preview', '/admin/api/users/import', '/admin/api/users/export']) {
      const anonymous = await fetch(fixture.origin + path, { method: 'POST', headers: { 'content-type': XLSX_MIME }, body: 'x' })
      expect(anonymous.status).toBe(401)
    }
    const preview = await fetch(fixture.origin + '/admin/api/users/import/preview', {
      method: 'POST', headers: { authorization: 'Bearer ' + member, 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
      body: new Uint8Array(importFile([])),
    })
    expect(preview.status).toBe(403)
  })
})
