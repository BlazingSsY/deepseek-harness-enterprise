/** Exercise model discovery through the registered enterprise gateway and a real SQLite store. */
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual, promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, describe, expect, it, onTestFinished } from 'vitest'
import { hashPassword } from '../src/crypto/password.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer from '../src/index.ts'

const START = 1_763_600_000_000
const D2_USER_ID = 'usr_22222222222222222222222222222222'
const MODEL_A = {
  id: 'A', object: 'model', displayName: '模型 A', display_name: '模型 A', description: '',
  contextLength: 64000, maxOutputTokens: 8192,
  capabilities: { tools: true, image: false, reasoning: true },
  input_modalities: ['text'],
}
const MODEL_B = {
  id: 'B', object: 'model', display_name: '', description: '', contextLength: 32000,
  capabilities: { tools: false, image: true, reasoning: false },
  input_modalities: ['text', 'image'],
}
const MODEL_C = {
  id: 'C', object: 'model', displayName: '模型 C', display_name: '模型 C', description: '',
  contextLength: 96000,
  capabilities: { tools: true, image: true, reasoning: false },
  input_modalities: ['text', 'image'],
}
const MODEL_M = {
  id: 'M', object: 'model', displayName: '模型 M', display_name: '模型 M', description: '',
  contextLength: 128000, maxOutputTokens: 4096,
  capabilities: { tools: false, image: false, reasoning: true },
  input_modalities: ['text'],
}

async function modelFixture(companyOnly = false) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-gateway-models-'))
  const ctx = new Context()
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  const d1Passphrase = randomBytes(24).toString('base64url')
  const d2Passphrase = randomBytes(24).toString('base64url')
  const clientKey = randomBytes(32).toString('base64url')
  const upstreamKey = randomBytes(32).toString('base64url')
  const upstreamBase = 'https://upstream.invalid/v1'
  const dbPath = join(root, 'enterprise.sqlite')
  const dbConfig = { dbPath, bootstrapAdminUsername: 'u1001', bootstrapAdminPassword: d1Passphrase }
  {
    using db = await openEnterpriseDb(dbConfig)
    db.exec("UPDATE users SET role = 'user', must_change_password = 0 WHERE username = 'u1001'")
    db.exec(`
      INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at) VALUES
        ('cmp_gateway_c1', 'C1', NULL, 0, ${START}, ${START}),
        ('cmp_gateway_c2', 'C2', NULL, 0, ${START}, ${START})
    `)
    db.exec(`
      INSERT INTO departments (id, company_id, name, sort_order, created_at, updated_at) VALUES
        ('dept_gateway_d1', 'cmp_gateway_c1', 'D1', 0, ${START}, ${START}),
        ('dept_gateway_d2', 'cmp_gateway_c2', 'D2', 0, ${START}, ${START})
    `)
    db.exec("UPDATE users SET company_id = 'cmp_gateway_c1', company = 'C1', department_id = 'dept_gateway_d1', department = 'D1' WHERE username = 'u1001'")
    db.prepare(`
      INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash,
        role, status, must_change_password, created_at, updated_at)
      VALUES (?, 'u2001', 'C2 fixture user', '2001', 'cmp_gateway_c2', 'C2', 'dept_gateway_d2', 'D2', ?, 'user', 'active', 0, ?, ?)
    `).run(D2_USER_ID, hashPassword(d2Passphrase), START, START)
    db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
      VALUES ('ck_0000000000000001', 'Fixture', ?, ?, 'active', ?)
    `).run(createHash('sha256').update(clientKey).digest('hex'), clientKey.slice(-4), START)
    const insert = db.prepare(`
      INSERT INTO models (
        id, display_name, upstream_base_url, upstream_api_key, upstream_model, context_length, max_output_tokens,
        supports_tools, supports_image, supports_reasoning, status, visibility, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', ?, ?)
    `)
    if (!companyOnly) {
      insert.run('C', '模型 C', upstreamBase, upstreamKey, 'fixture-c', 96000, null, 1, 1, 0, 'companies', START)
      db.prepare("INSERT INTO model_grants (model_id, company_id) VALUES ('C', 'cmp_gateway_c2')").run()
    }
    insert.run('B', null, upstreamBase, upstreamKey, 'fixture-b', 32000, null, 0, 1, 0, 'companies', START)
    db.exec("INSERT INTO model_grants (model_id, company_id) VALUES ('B', 'cmp_gateway_c1')")
    if (!companyOnly) {
      insert.run('A', '模型 A', upstreamBase, upstreamKey, 'fixture-a', 64000, 8192, 1, 0, 1, 'all', START)
    }
  }

  await ctx.plugin(Timer)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(EnterpriseServer, EnterpriseServer.Config({
    ...dbConfig,
    upstreamTimeoutMs: 30_000,
    maxJsonBodyBytes: 2_097_152,
    maxCsvBodyBytes: 10_485_760,
    cleanupIntervalMs: 3_600_000,
    clock: () => START,
  }))
  const origin = ctx.webServer.getOrigin()

  return {
    dbPath,
    async login(username: 'u1001' | 'u2001') {
      const response = await fetch(origin + '/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          username,
          password: username === 'u1001' ? d1Passphrase : d2Passphrase,
          companyId: username === 'u1001' ? 'cmp_gateway_c1' : 'cmp_gateway_c2',
        }),
      })
      expect(response.status).toBe(200)
      const body: unknown = await response.json()
      assert(typeof body === 'object' && body !== null && 'accessToken' in body && typeof body.accessToken === 'string')
      return body.accessToken
    },
    async models(accessToken: string): Promise<unknown> {
      const response = await fetch(origin + '/v1/models', {
        headers: { authorization: 'Bearer ' + accessToken, 'x-dsh-client-key': clientKey },
      })
      expect(response.status).toBe(200)
      return response.json()
    },
    addModelM() {
      using db = new DatabaseSync(dbPath, { timeout: 5_000 })
      db.prepare(`
        INSERT INTO models (
          id, display_name, upstream_base_url, upstream_api_key, upstream_model, context_length, max_output_tokens,
          supports_tools, supports_image, supports_reasoning, status, visibility, updated_at
        ) VALUES ('M', '模型 M', ?, ?, 'fixture-m', 128000, 4096, 0, 0, 1, 'online', 'all', ?)
      `).run(upstreamBase, upstreamKey, START)
    },
    setModelOffline(id: string) {
      using db = new DatabaseSync(dbPath, { timeout: 5_000 })
      db.prepare("UPDATE models SET status = 'offline' WHERE id = ?").run(id)
    },
    modelState() {
      using db = new DatabaseSync(dbPath, { readOnly: true })
      return {
        models: db.prepare('SELECT * FROM models ORDER BY id').all(),
        grants: db.prepare('SELECT * FROM model_grants ORDER BY model_id, company_id').all(),
      }
    },
  }
}

describe('GET /v1/models visibility', () => {
  it('T32 returns only the public fields and capabilities of the visible models in ID order', async () => {
    const fixture = await modelFixture()
    const accessToken = await fixture.login('u1001')
    expect(await fixture.models(accessToken)).toEqual({ object: 'list', providerDisplayName: '机载', data: [MODEL_A, MODEL_B] })
  })

  it('T34 evaluates company grants for each account', async () => {
    const fixture = await modelFixture()
    const d1 = await fixture.login('u1001')
    const d2 = await fixture.login('u2001')
    expect(await fixture.models(d1)).toEqual({ object: 'list', providerDisplayName: '机载', data: [MODEL_A, MODEL_B] })
    expect(await fixture.models(d2)).toEqual({ object: 'list', providerDisplayName: '机载', data: [MODEL_A, MODEL_C] })
  })

  it('T36 reflects a newly added model and takes it out of the list immediately after it goes offline', async () => {
    const fixture = await modelFixture()
    const accessToken = await fixture.login('u1001')
    fixture.addModelM()
    expect(await fixture.models(accessToken)).toEqual({ object: 'list', providerDisplayName: '机载', data: [MODEL_A, MODEL_B, MODEL_M] })

    fixture.setModelOffline('M')
    expect(await fixture.models(accessToken)).toEqual({ object: 'list', providerDisplayName: '机载', data: [MODEL_A, MODEL_B] })
  })

  it('T37 returns a successful empty list when the account cannot see any models', async () => {
    const fixture = await modelFixture(true)
    const accessToken = await fixture.login('u2001')
    expect(await fixture.models(accessToken)).toEqual({ object: 'list', providerDisplayName: '机载', data: [] })
  })

  it('T38 returns the same visible capabilities on repeated reads without mutating models or grants', async () => {
    const fixture = await modelFixture()
    const accessToken = await fixture.login('u1001')
    const before = fixture.modelState()

    const first = await fixture.models(accessToken)
    expect(first).toEqual({ object: 'list', providerDisplayName: '机载', data: [MODEL_A, MODEL_B] })
    expect(await fixture.models(accessToken)).toEqual(first)
    expect(isDeepStrictEqual(fixture.modelState(), before), 'model and grant rows unchanged').toBe(true)
  })

  it('T39 returns a whole list while another connection takes a model offline', async () => {
    const fixture = await modelFixture()
    const accessToken = await fixture.login('u1001')
    const before = { object: 'list', providerDisplayName: '机载', data: [MODEL_A, MODEL_B] }
    const after = { object: 'list', providerDisplayName: '机载', data: [MODEL_A] }
    expect(await fixture.models(accessToken)).toEqual(before)

    // The concurrent SQLite writer represents the administrator action before its HTTP route ships.
    const offline = promisify(execFile)(process.execPath, ['--input-type=commonjs', '-e', `
      const { DatabaseSync } = require('node:sqlite')
      const db = new DatabaseSync(process.argv[1], { timeout: 5_000 })
      try {
        const updated = db.prepare("UPDATE models SET status = 'offline' WHERE id = 'B'").run()
        if (updated.changes !== 1) throw new Error('Expected to take one fixture model offline')
      } finally {
        db.close()
      }
    `, fixture.dbPath], { timeout: 7_000, windowsHide: true })
    const [listing, write] = await Promise.allSettled([fixture.models(accessToken), offline])
    if (write.status === 'rejected') throw write.reason
    if (listing.status === 'rejected') throw listing.reason
    expect([before, after]).toContainEqual(listing.value)
    expect(await fixture.models(accessToken)).toEqual(after)
  }, 10_000)
})
