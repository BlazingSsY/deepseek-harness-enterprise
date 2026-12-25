/** Exercise the `.xlsx` template, preview, import, and export routes end to end. */
import { DatabaseSync } from 'node:sqlite'
import { brandString } from '@deepseek-ai/dsh-brand'
import { describe, expect, it, onTestFinished } from 'vitest'
import { buildUserXlsx, parseUserXlsx } from '../src/xlsx/user-xlsx.ts'
import { UserAdminService } from '../src/services/user-admin-service.ts'
import type { EnterpriseUserId } from '../src/types.ts'
import { COMPANY_C1_ID, credential, expectApiError, MEMBER_ID, START, tokenBody, userAdminFixture } from './admin-users-fixture.ts'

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

  it('T13 ignores sparse cells beyond the effective header width and defaults missing cells to empty', async () => {
    const fixture = await userAdminFixture()
    const secret = credential()
    const bytes = importFile([
      ['sparse.ok', '稀疏用户', '0099', 'C1', '综合部', secret, 'extra-column'],
      ['sparse.missing', '缺字段', '0100', 'C1', '', secret],
    ])
    const preview = await responseBody(await upload(fixture, bytes, '/admin/api/users/import/preview'))
    expect(preview['total']).toBe(2)
    expect(preview['validCount']).toBe(1)
    expect(preview['errorCount']).toBe(1)
    const rows = preview['rows'] as Array<Record<string, unknown>>
    expect(rows[0]).toMatchObject({ username: 'sparse.ok', displayName: '稀疏用户', status: 'ok' })
    expect(rows[1]).toMatchObject({ username: 'sparse.missing', department: '', status: 'error' })
    const imported = await responseBody(await upload(fixture, bytes))
    expect(imported).toMatchObject({ created: 1, failed: 1 })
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
    const malformedPreview = await upload(fixture, Buffer.from('not a zip file'), '/admin/api/users/import/preview')
    await expectApiError(malformedPreview, 400, 'invalid_request', 'file')
    const missingHeader = buildUserXlsx({ headers: ['账号名', '用户名'], rows: [['u9301', 'Name']], textColumns: [0] })
    await expectApiError(await upload(fixture, missingHeader), 400, 'invalid_request')
    await expectApiError(await upload(fixture, missingHeader, '/admin/api/users/import/preview'), 400, 'invalid_request')
    const shortRows = buildUserXlsx({ headers: HEADERS, rows: [['u9302', 'Name']], textColumns: [2] })
    const preview = await upload(fixture, shortRows, '/admin/api/users/import/preview')
    expect(preview.status).toBe(200)
    await preview.json()
    expect(fixture.rows("SELECT COUNT(*) AS count FROM users WHERE role = 'user'")).toEqual([{ count: 1 }])
  })

  it('rejects an xlsx upload whose header row reaches the 129th column DY1', async () => {
    const fixture = await userAdminFixture()
    const headers = Array.from({ length: 129 }, (_, index) => index === 128 ? 'overflow' : 'h' + String(index))
    const bytes = buildUserXlsx({ headers, rows: [], textColumns: [] })
    expect(bytes.toString('utf8')).toContain('<c r="DY1" t="inlineStr">')
    await expectApiError(await upload(fixture, bytes), 400, 'invalid_request', 'file')
    await expectApiError(await upload(fixture, bytes, '/admin/api/users/import/preview'), 400, 'invalid_request', 'file')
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
    expect(preview.status).toBe(401)
    expect(await preview.json()).toEqual({ error: { code: 'unauthorized', message: '缺少有效的访问令牌' } })
  })

  it('covers direct CSV preview/import, lookups, and service closing branches', async () => {
    const fixture = await userAdminFixture()
    const db = new DatabaseSync(fixture.dbPath, { timeout: 5_000 })
    const service = new UserAdminService(db, () => START)
    onTestFinished(async () => {
      await service.close()
      if (db.isOpen) db.close()
    })
    const memberId = brandString<EnterpriseUserId>(MEMBER_ID)
    const missingUserId = brandString<EnterpriseUserId>('usr_' + '0'.repeat(32))
    expect(service.get(memberId)?.username).toBe('u1001')
    expect(service.get(missingUserId)).toBeUndefined()
    const secret = credential()
    expect(await service.importCsv('a,"unterminated')).toEqual({ kind: 'invalid_request', field: 'csv' })
    expect(await service.importCsv('username,displayName\nu1,n')).toMatchObject({ kind: 'invalid_request' })
    expect(service.previewCsv('a,"unterminated')).toEqual({ kind: 'invalid_request', field: 'csv' })
    expect(service.previewCsv('username,displayName\nu1,n')).toMatchObject({ kind: 'invalid_request' })
    const header = 'username,displayName,employeeNo,company,department,password'
    const previewCsv = [
      header,
      'p1,Name,emp-p1,C1,D1,' + secret,
      'p2,Name,emp-p2,C1,NewDept,' + secret,
      ',Name,emp-empty,C1,D1,' + secret,
      'p3,Name,emp-p3,C1,D1,short',
      'p4,Name,emp-p4,missing,D1,' + secret,
      'p1,Name,emp-dupe,C1,D1,' + secret,
      'p5,Name,emp-p5,C1,D1,' + secret,
      'p6,Name,emp-p5,C1,D1,' + secret,
      'u1001,Name,emp-u1001,C1,D1,' + secret,
      'p7,Name,1001,C1,D1,' + secret,
      'li ming,Name,emp-space,C1,D1,' + secret,
      'p9,Name,emp-p9,C1,D1',
      'p10,Name,,C1,D1,' + secret,
    ].join('\n')
    const preview = service.previewCsv(previewCsv)
    expect(preview.kind).toBe('success')
    if (preview.kind === 'success') {
      expect(preview.total).toBeGreaterThan(0)
      expect(preview.rows.some(row => row.code === 'username_whitespace')).toBe(true)
      expect(preview.rows.some(row => row.code === 'duplicate_employee_no_in_file')).toBe(true)
      expect(preview.rows.some(row => row.code === 'employee_no_taken')).toBe(true)
      expect(preview.rows.some(row => row.code === 'company_not_found')).toBe(true)
    }
    const importCsv = [
      header,
      'i1,Name,emp-i1,C1,D1,short',
      'i2,,emp-i2,C1,D1,' + secret,
      'i3,Name,emp-i3,C1,D1,' + secret,
      'i3,Name,emp-dup,C1,D1,' + secret,
      'i5,Name,emp-i5,C1,D1,' + secret,
      'i6,Name,emp-i5,C1,D1,' + secret,
      'i7,Name,emp-i7,missing,D1,' + secret,
      'i9,Name,emp-i9,C1',
    ].join('\n')
    expect((await service.importCsv(importCsv)).kind).toBe('success')
    const pending = service.importCsv([header, 'i8,Name,emp-i8,C1,Missing,' + secret].join('\n'))
    db.prepare("INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at) VALUES ('cmp_race', 'Race', NULL, 0, ?, ?)").run(START, START)
    const race = service.importCsv([header, 'race1,Name,emp-race,Race,D1,' + secret].join('\n'))
    db.prepare("DELETE FROM companies WHERE id = 'cmp_race'").run()
    expect(await race).toMatchObject({
      kind: 'success', created: 0, errors: [expect.objectContaining({ code: 'company_not_found', field: 'company' })],
    })
    expect((await pending).kind).toBe('success')

    const closer = new UserAdminService(db, () => START)
    const closing = closer.close()
    await closing
    expect(await closer.importCsv(header)).toEqual({ kind: 'service_unavailable' })
    expect(closer.previewRows([])).toEqual({ kind: 'service_unavailable' })
    expect(await closer.resetPassword(memberId, secret, true)).toEqual({ kind: 'service_unavailable' })
    expect(await service.resetPassword(memberId, 'short', true))
      .toEqual({ kind: 'invalid_request', field: 'password' })
    expect(await service.resetPassword(missingUserId, secret, true)).toEqual({ kind: 'not_found' })

    const racingCloser = new UserAdminService(db, () => START)
    db.prepare("INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at) VALUES ('cmp_race2', 'Race2', NULL, 0, ?, ?)").run(START, START)
    const racingImport = racingCloser.importCsv([header, 'race2,Name,emp-race2,Race2,D1,' + secret].join('\n'))
    const racingClose = racingCloser.close()
    expect(await racingImport).toEqual({ kind: 'service_unavailable' })
    await racingClose

    const disappearing = new UserAdminService(db, () => START)
    db.exec('CREATE TRIGGER vanish_user AFTER UPDATE ON users BEGIN DELETE FROM users WHERE id = NEW.id; END')
    expect(() => disappearing.edit(memberId, { displayName: ' vanished ' })).toThrow(/disappeared/u)
    db.exec('DROP TRIGGER vanish_user')
    expect(() => disappearing.edit(memberId, { displayName: 'ok' })).not.toThrow()
    db.exec('PRAGMA foreign_keys = OFF; DELETE FROM departments; DELETE FROM companies')
    expect(service.firstCompanyName()).toBeUndefined()
  })
})
