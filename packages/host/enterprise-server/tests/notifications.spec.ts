/** Exercise notification administration, audit logging, and client notification pull APIs. */
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, describe, expect, it, onTestFinished } from 'vitest'
import { actionLabel } from '../admin-ui/src/audit-labels.ts'
import { hashPassword } from '../src/crypto/password.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer from '../src/index.ts'

const START = 1_763_600_000_000
const MEMBER_ID = 'usr_11111111111111111111111111111111'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-notifications-'))
  const ctx = new Context()
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  const adminPassword = randomBytes(24).toString('base64url')
  const memberPassword = randomBytes(24).toString('base64url')
  const memberHash = hashPassword(memberPassword)
  const dbPath = join(root, 'enterprise.sqlite')
  const dbConfig = { dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: adminPassword }
  const clientKey = randomBytes(32).toString('base64url')
  let companyId: string
  let adminUserId: string
  {
    using db = await openEnterpriseDb(dbConfig)
    db.exec("UPDATE users SET must_change_password = 0 WHERE username = 'admin'")
    const rawCompanyId = db.prepare('SELECT id FROM companies LIMIT 1').get()?.['id']
    const rawAdminId = db.prepare("SELECT id FROM users WHERE username = 'admin'").get()?.['id']
    const departmentId = db.prepare('SELECT id FROM departments LIMIT 1').get()?.['id']
    assert(typeof rawCompanyId === 'string' && typeof rawAdminId === 'string' && typeof departmentId === 'string')
    companyId = rawCompanyId
    adminUserId = rawAdminId
    const insert = db.prepare(`
      INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash,
        role, status, must_change_password, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'C1', ?, 'D1', ?, 'user', ?, 0, ?, ?)
    `)
    insert.run(MEMBER_ID, 'u1001', '张三', 'u1001', companyId, departmentId, memberHash, 'active', START, START)
    insert.run('usr_22222222222222222222222222222222', 'disabled', '停用用户', 'disabled', companyId, departmentId, memberHash, 'disabled', START, START)
    db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
      VALUES ('ck_0000000000000001', 'Fixture', ?, ?, 'active', ?)
    `).run(createHash('sha256').update(clientKey).digest('hex'), clientKey.slice(-4), START)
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

  async function loginAdmin(): Promise<{ accessToken: string; userId: string }> {
    const response = await request('/admin/api/login', 'POST', undefined, { username: 'admin', password: adminPassword })
    expect(response.status).toBe(200)
    const body = await response.json() as { accessToken: string; userId: string }
    assert(typeof body.accessToken === 'string' && typeof body.userId === 'string')
    return body
  }

  async function loginClient(): Promise<string> {
    const response = await request('/auth/login', 'POST', undefined, {
      username: 'u1001', password: memberPassword, companyId,
    })
    expect(response.status).toBe(200)
    const body = await response.json() as { accessToken?: unknown }
    assert(typeof body.accessToken === 'string')
    return body.accessToken
  }

  function clientPull(path: string, token?: string, key: string | null = clientKey): Promise<Response> {
    const headers = new Headers()
    if (token !== undefined) headers.set('authorization', 'Bearer ' + token)
    if (key !== null) headers.set('x-dsh-client-key', key)
    return fetch(origin + path, { headers })
  }

  return {
    origin, dbPath, clientKey, adminUserId, companyId,
    request, loginAdmin, loginClient, clientPull,
    advance(ms: number) { now += ms },
    write(sql: string) {
      using db = new DatabaseSync(dbPath, { timeout: 5_000 })
      db.exec(sql)
    },
    readRows(sql: string) {
      using db = new DatabaseSync(dbPath, { readOnly: true })
      return db.prepare(sql).all()
    },
  }
}

async function expectError(response: Response, status: number, code: string, field?: string): Promise<void> {
  expect(response.status).toBe(status)
  expect(await response.json()).toEqual({
    error: { code, message: expect.any(String) as string, ...(field === undefined ? {} : { field }) },
  })
}

type AdminNotificationBody = {
  id: string
  title: string
  versionTag: string
  content: string
  status: string
  publishedAt: number | null
  createdBy: string
  createdAt: number
  updatedAt: number
}

type ClientNotificationsBody = {
  notifications: { id: string; title: string; versionTag: string; content: string; publishedAt: number; updatedAt: number }[]
}

async function createdNotification(response: Response): Promise<AdminNotificationBody> {
  expect(response.status).toBe(201)
  return await response.json() as AdminNotificationBody
}

describe('enterprise notification administration', () => {
  it('guards the admin routes and rejects invalid payloads with typed errors', async () => {
    const server = await fixture()
    const { accessToken: adminToken } = await server.loginAdmin()
    const memberToken = await server.loginClient()
    await expectError(await server.request('/admin/api/notifications/a/b/c', 'GET', adminToken), 404, 'not_found')
    await expectError(await server.request('/admin/api/notifications/a/b', 'GET', adminToken), 404, 'not_found')
    await expectError(await server.request('/admin/api/notifications/%E0%A4%A', 'GET', adminToken), 404, 'not_found')
    const editMethod = await server.request('/admin/api/notifications/123', 'GET', adminToken)
    expect(editMethod.status).toBe(405)
    expect(editMethod.headers.get('allow')).toBe('PUT, PATCH, DELETE')
    const invalidEdit = await fetch(server.origin + '/admin/api/notifications/123', {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + adminToken, 'content-type': 'application/json' },
      body: '{',
    })
    await expectError(invalidEdit, 400, 'invalid_request')
    const publishGet = await server.request('/admin/api/notifications/123/publish', 'GET', adminToken)
    expect(publishGet.status).toBe(405)
    expect(publishGet.headers.get('allow')).toBe('POST')
    const unpublishGet = await server.request('/admin/api/notifications/123/unpublish', 'GET', adminToken)
    expect(unpublishGet.status).toBe(405)
    expect(unpublishGet.headers.get('allow')).toBe('POST')
    await expectError(await server.request('/admin/api/notifications/123/unknown', 'GET', adminToken), 404, 'not_found')

    await expectError(await server.request('/admin/api/notifications'), 401, 'unauthorized')
    await expectError(await server.request('/admin/api/notifications', 'GET', memberToken), 401, 'unauthorized')
    await expectError(await server.request('/admin/api/notifications', 'GET', 'not-a-token'), 401, 'unauthorized')
    expect((await server.request('/admin/api/notifications', 'GET', adminToken)).status).toBe(200)

    const malformed = await fetch(server.origin + '/admin/api/notifications', {
      method: 'POST', headers: { authorization: 'Bearer ' + adminToken, 'content-type': 'application/json' }, body: '{',
    })
    await expectError(malformed, 400, 'invalid_request')
    await expectError(await server.request('/admin/api/notifications', 'POST', adminToken, { content: 'x' }), 400, 'invalid_request', 'title')
    await expectError(await server.request('/admin/api/notifications', 'POST', adminToken, { title: '   ', content: 'x' }), 400, 'invalid_request', 'title')
    await expectError(await server.request('/admin/api/notifications', 'POST', adminToken, { title: 'a'.repeat(121), content: 'x' }), 400, 'invalid_request', 'title')
    await expectError(await server.request('/admin/api/notifications', 'POST', adminToken, { title: 'x', versionTag: 1, content: 'x' }), 400, 'invalid_request', 'versionTag')
    await expectError(await server.request('/admin/api/notifications', 'POST', adminToken, { title: 'x', versionTag: 'v'.repeat(41), content: 'x' }), 400, 'invalid_request', 'versionTag')
    await expectError(await server.request('/admin/api/notifications', 'POST', adminToken, { title: 'x' }), 400, 'invalid_request', 'content')
    await expectError(await server.request('/admin/api/notifications', 'POST', adminToken, { title: 'x', content: '  ' }), 400, 'invalid_request', 'content')
    await expectError(await server.request('/admin/api/notifications', 'POST', adminToken, { title: 'x', content: 'c'.repeat(10_001) }), 400, 'invalid_request', 'content')
    await expectError(await server.request('/admin/api/notifications', 'POST', adminToken, { title: 'x', content: 'y', status: 'unpublished' }), 400, 'invalid_request', 'status')
    await expectError(await server.request('/admin/api/notifications', 'POST', adminToken, { title: 'x', content: 'y', status: 'bogus' }), 400, 'invalid_request', 'status')
    await expectError(await server.request('/admin/api/notifications', 'POST', adminToken, { title: 'x', content: 'y', publishNow: 'yes' }), 400, 'invalid_request', 'publishNow')
    await expectError(await server.request('/admin/api/notifications', 'POST', adminToken, { title: 'x', content: 'y', status: 'draft', publishNow: true }), 400, 'invalid_request', 'publishNow')
    await expectError(await server.request('/admin/api/notifications?status=bogus', 'GET', adminToken), 400, 'invalid_request', 'status')

    await expectError(await server.request('/admin/api/notifications/ntf_missing', 'PUT', adminToken, { title: 'x' }), 404, 'not_found')
    await expectError(await server.request('/admin/api/notifications/ntf_missing', 'DELETE', adminToken), 404, 'not_found')
    await expectError(await server.request('/admin/api/notifications/ntf_missing/publish', 'POST', adminToken), 404, 'not_found')
    await expectError(await server.request('/admin/api/notifications/ntf_missing/unpublish', 'POST', adminToken), 404, 'not_found')
    await expectError(await server.request('/admin/api/notifications/ntf_missing/unknown', 'POST', adminToken), 404, 'not_found')

    const method = await server.request('/admin/api/notifications', 'DELETE', adminToken)
    expect(method.status).toBe(405)
    expect(method.headers.get('allow')).toBe('GET, POST')

    // Rejected writes are persisted in the audit trail.
    const rejected = server.readRows("SELECT action, result, error_code AS errorCode FROM admin_audit_logs WHERE action = 'notification.create' AND result = 'rejected'")
    expect(rejected.length).toBeGreaterThanOrEqual(5)
    expect(rejected.every(row => row['errorCode'] === 'invalid_request')).toBe(true)
  })

  it('runs the full lifecycle and writes audit records with Chinese labels', async () => {
    const server = await fixture()
    const { accessToken: adminToken } = await server.loginAdmin()

    const draft = await createdNotification(await server.request('/admin/api/notifications', 'POST', adminToken, {
      title: ' 功能更新 ', versionTag: ' V0.1.1 ', content: ' 第一段\n第二段 ',
    }))
    expect(draft).toEqual({
      id: expect.stringMatching(/^ntf_[0-9a-f]{32}$/u) as string,
      title: '功能更新',
      versionTag: 'V0.1.1',
      content: '第一段\n第二段',
      status: 'draft',
      publishedAt: null,
      createdBy: server.adminUserId,
      createdAt: START,
      updatedAt: START,
    })

    server.advance(1_000)
    const editedResponse = await server.request('/admin/api/notifications/' + encodeURIComponent(draft.id), 'PUT', adminToken, {
      title: '新标题', versionTag: 'V0.1.2', content: '更新内容\n<script>alert(1)</script>',
    })
    expect(editedResponse.status).toBe(200)
    const edited = await editedResponse.json() as AdminNotificationBody
    expect(edited).toMatchObject({
      id: draft.id, title: '新标题', versionTag: 'V0.1.2', content: '更新内容\n<script>alert(1)</script>',
      status: 'draft', publishedAt: null, updatedAt: START + 1_000,
    })

    server.advance(1_000)
    expect((await server.request('/admin/api/notifications/' + encodeURIComponent(draft.id), 'PATCH', adminToken, { title: '补丁标题' })).status).toBe(200)
    await expectError(await server.request('/admin/api/notifications/' + encodeURIComponent(draft.id), 'PATCH', adminToken, { status: 'published' }), 400, 'invalid_request', 'status')
    await expectError(await server.request('/admin/api/notifications/' + encodeURIComponent(draft.id), 'PATCH', adminToken, {}), 400, 'invalid_request')

    server.advance(1_000)
    const published = await server.request('/admin/api/notifications/' + encodeURIComponent(draft.id) + '/publish', 'POST', adminToken)
    expect(published.status).toBe(200)
    const publishedBody = await published.json() as AdminNotificationBody
    expect(publishedBody).toMatchObject({
      status: 'published', title: '补丁标题', publishedAt: START + 3_000, updatedAt: START + 3_000,
    })

    server.advance(1_000)
    const directPublished = await createdNotification(await server.request('/admin/api/notifications', 'POST', adminToken, {
      title: '直接发布', versionTag: 'V0.2.0', content: 'line1\nline2', publishNow: true,
    }))
    expect(directPublished).toMatchObject({
      status: 'published', publishedAt: START + 4_000, createdBy: server.adminUserId,
    })

    server.advance(1_000)
    const statusPublished = await createdNotification(await server.request('/admin/api/notifications', 'POST', adminToken, {
      title: '按状态发布', versionTag: 'V0.2.1', content: '通过 status 发布', status: 'published',
    }))
    expect(statusPublished).toMatchObject({ status: 'published', publishedAt: START + 5_000 })

    const draftTwo = await createdNotification(await server.request('/admin/api/notifications', 'POST', adminToken, {
      title: '第二条草稿', content: '草稿内容', status: 'draft',
    }))
    await expectError(await server.request('/admin/api/notifications/' + encodeURIComponent(draftTwo.id) + '/unpublish', 'POST', adminToken), 400, 'invalid_request', 'status')

    server.advance(1_000)
    const retractedResponse = await server.request('/admin/api/notifications/' + encodeURIComponent(draft.id) + '/unpublish', 'POST', adminToken)
    expect(retractedResponse.status).toBe(200)
    const retracted = await retractedResponse.json() as AdminNotificationBody
    expect(retracted).toMatchObject({
      status: 'unpublished', publishedAt: START + 3_000, updatedAt: START + 6_000,
    })

    server.advance(1_000)
    const republishedResponse = await server.request('/admin/api/notifications/' + encodeURIComponent(draft.id) + '/publish', 'POST', adminToken)
    expect(republishedResponse.status).toBe(200)
    expect(await republishedResponse.json()).toMatchObject({
      status: 'published', publishedAt: START + 7_000, updatedAt: START + 7_000,
    })

    const publishedList = await server.request('/admin/api/notifications?status=published', 'GET', adminToken)
    expect(publishedList.status).toBe(200)
    const publishedRows = await publishedList.json() as AdminNotificationBody[]
    expect(publishedRows.map(row => row.title)).toEqual(['补丁标题', '按状态发布', '直接发布'])
    expect(publishedRows.every(row => row.status === 'published')).toBe(true)
    const allRows = await server.request('/admin/api/notifications', 'GET', adminToken)
    expect((await allRows.json() as AdminNotificationBody[]).map(row => row.id)).toContain(draftTwo.id)
    const draftRows = await server.request('/admin/api/notifications?status=draft', 'GET', adminToken)
    expect((await draftRows.json() as AdminNotificationBody[]).map(row => row.id)).toEqual([draftTwo.id])

    await expectError(await server.request('/admin/api/notifications/ntf_missing/publish', 'POST', adminToken), 404, 'not_found')
    const deleteResponse = await server.request('/admin/api/notifications/' + encodeURIComponent(draft.id), 'DELETE', adminToken)
    expect(deleteResponse.status).toBe(204)
    await expectError(await server.request('/admin/api/notifications/' + encodeURIComponent(draft.id), 'DELETE', adminToken), 404, 'not_found')

    const audit = server.readRows(
      "SELECT action, target_id AS targetId, result, error_code AS errorCode FROM admin_audit_logs WHERE action LIKE 'notification.%' ORDER BY id",
    )
    for (const action of ['notification.create', 'notification.edit', 'notification.publish', 'notification.unpublish', 'notification.delete']) {
      expect(audit.some(row => row['action'] === action && row['result'] === 'ok'), action).toBe(true)
      expect(actionLabel(action)).not.toBe(action)
      expect(actionLabel(action)).toMatch(/[\u3400-\u9fff]/u)
    }
    expect(audit.some(row => row['action'] === 'notification.publish' && row['result'] === 'rejected' && row['errorCode'] === 'not_found')).toBe(true)
    expect(audit.filter(row => row['action'] === 'notification.delete').map(row => row['targetId'])).toEqual([draft.id, draft.id])
  })
})

describe('enterprise client notification pull API', () => {
  it('requires a valid client key and bearer token, and returns only published notifications in publish order', async () => {
    const server = await fixture()
    const { accessToken: adminToken } = await server.loginAdmin()
    const memberToken = await server.loginClient()

    const first = await createdNotification(await server.request('/admin/api/notifications', 'POST', adminToken, {
      title: '第一次更新', versionTag: 'V0.1.0', content: '<script>alert("xss")</script>\n第二行', publishNow: true,
    }))
    server.advance(1_000)
    await createdNotification(await server.request('/admin/api/notifications', 'POST', adminToken, {
      title: '草稿不泄露', content: '草稿内容', status: 'draft',
    }))
    server.advance(1_000)
    const second = await createdNotification(await server.request('/admin/api/notifications', 'POST', adminToken, {
      title: '第二次更新', versionTag: 'V0.2.0', content: '第二份通知', publishNow: true,
    }))
    server.advance(1_000)
    const retracted = await createdNotification(await server.request('/admin/api/notifications', 'POST', adminToken, {
      title: '已下线', content: '下线内容', publishNow: true,
    }))
    server.advance(1_000)
    expect((await server.request('/admin/api/notifications/' + encodeURIComponent(retracted.id) + '/unpublish', 'POST', adminToken)).status).toBe(200)

    for (const path of ['/auth/notifications', '/v1/notifications']) {
      const response = await server.clientPull(path, memberToken)
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.json()).toEqual({
        notifications: [
          {
            id: second.id, title: '第二次更新', versionTag: 'V0.2.0', content: '第二份通知',
            publishedAt: second.publishedAt, updatedAt: second.updatedAt,
          },
          {
            id: first.id, title: '第一次更新', versionTag: 'V0.1.0',
            content: '<script>alert("xss")</script>\n第二行',
            publishedAt: first.publishedAt, updatedAt: first.updatedAt,
          },
        ],
      })
    }

    await expectError(await server.clientPull('/auth/notifications', memberToken, null), 401, 'client_key_invalid')
    await expectError(await server.clientPull('/v1/notifications', memberToken, 'wrong-key'), 401, 'client_key_invalid')
    await expectError(await server.clientPull('/auth/notifications', undefined), 401, 'unauthorized')
    await expectError(await server.clientPull('/v1/notifications', 'not-a-token'), 401, 'unauthorized')
    const bearerOnly = await fetch(server.origin + '/auth/notifications', { headers: { authorization: 'Bearer ' + memberToken } })
    await expectError(bearerOnly, 401, 'client_key_invalid')
    const keyOnly = await fetch(server.origin + '/v1/notifications', { headers: { 'x-dsh-client-key': server.clientKey } })
    await expectError(keyOnly, 401, 'unauthorized')
    const wrongMethod = await fetch(server.origin + '/auth/notifications', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + memberToken, 'x-dsh-client-key': server.clientKey, 'content-type': 'application/json' },
      body: '{}',
    })
    await expectError(wrongMethod, 405, 'method_not_allowed')
    expect(wrongMethod.headers.get('allow')).toBe('GET')

    server.write("UPDATE users SET status = 'disabled' WHERE username = 'u1001'")
    await expectError(await server.clientPull('/auth/notifications', memberToken), 403, 'account_disabled')
    await expectError(await server.clientPull('/v1/notifications', memberToken), 403, 'account_disabled')
    server.write("UPDATE users SET status = 'active', token_version = token_version + 1 WHERE username = 'u1001'")
    await expectError(await server.clientPull('/auth/notifications', memberToken), 401, 'unauthorized')

    const freshToken = await server.loginClient()
    server.advance(900_000)
    await expectError(await server.clientPull('/auth/notifications', freshToken), 401, 'token_expired')
    await expectError(await server.clientPull('/v1/notifications', freshToken), 401, 'token_expired')
  })

  it('limits client pulls to the 50 most recent published notifications', async () => {
    const server = await fixture()
    const memberToken = await server.loginClient()
    using db = new DatabaseSync(server.dbPath, { timeout: 5_000 })
    const insert = db.prepare(`
      INSERT INTO system_notifications (
        id, title, version_tag, content, status, published_at, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'published', ?, '', ?, ?)
    `)
    for (let index = 0; index < 55; index += 1) {
      const timestamp = START + index * 1_000
      insert.run('ntf_' + String(index).padStart(32, '0'), `通知 ${String(index)}`, 'V1', `内容 ${String(index)}`, timestamp, timestamp, timestamp)
    }
    const response = await server.clientPull('/auth/notifications', memberToken)
    expect(response.status).toBe(200)
    const body = await response.json() as ClientNotificationsBody
    expect(body.notifications).toHaveLength(50)
    expect(body.notifications[0]?.title).toBe('通知 54')
    expect(body.notifications[49]?.title).toBe('通知 5')
  })
})
