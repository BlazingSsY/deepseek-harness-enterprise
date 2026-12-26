/** Boot the shipped enterprise server profile with a private SQLite database and loopback listener. */

import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { connect as netConnect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { assert, describe, expect, it, onTestFinished } from 'vitest'

const cli = fileURLToPath(new URL('../../../../apps/cli/src/bin.ts', import.meta.url))
const tsconfig = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))
const host = '127.0.0.1'
const startupTimeout = 30_000
const caseTimeout = 75_000

function launch(
  root: string,
  home: string,
  dbPath: string,
  port: number,
  settings: NodeJS.ProcessEnv,
) {
  return execa(process.execPath, ['--import', import.meta.resolve('tsx/esm'), cli, '--profile', 'enterprise-server'], {
    cwd: root,
    extendEnv: false,
    env: {
      SystemRoot: process.env['SystemRoot'],
      TEMP: process.env['TEMP'],
      TMP: process.env['TMP'],
      DSH_AGENTS_HOME: join(root, '.agents'),
      DSH_HOME: home,
      DSH_TELEMETRY_DISABLED: '1',
      TSX_TSCONFIG_PATH: tsconfig,
      DSH_ENTERPRISE_DB_PATH: dbPath,
      DSH_ENTERPRISE_HOST: host,
      DSH_ENTERPRISE_PORT: String(port),
      ...settings,
    },
    stdin: 'ignore',
    reject: false,
    timeout: caseTimeout,
    forceKillAfterDelay: 2_000,
  })
}

async function bootFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-boot-'))
  const children: ReturnType<typeof launch>[] = []
  onTestFinished(async () => {
    try {
      for (const child of children) {
        const { exitCode, signalCode } = child.nodeChildProcess
        if (exitCode === null && signalCode === null) child.kill('SIGTERM')
      }
      await Promise.all(children)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  const dbPath = join(root, 'data', 'enterprise.sqlite')
  const bootstrapPassword = randomBytes(24).toString('base64url')

  const reservation = createServer()
  await new Promise<void>((resolve, reject) => {
    reservation.once('error', reject)
    reservation.listen(0, host, resolve)
  })
  const address = reservation.address()
  assert(address !== null && typeof address !== 'string')
  const { port } = address
  await new Promise<void>((resolve, reject) => {
    reservation.close((error) => {
      if (error === undefined) resolve()
      else reject(error)
    })
  })

  return {
    root,
    dbPath,
    port,
    baseUrl: 'http://' + host + ':' + String(port),
    url: 'http://' + host + ':' + String(port) + '/healthz',
    start(settings: NodeJS.ProcessEnv = {}, home = 'home') {
      const child = launch(root, join(root, home), dbPath, port, {
        DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD: bootstrapPassword,
        ...settings,
      })
      children.push(child)
      return child
    },
  }
}

async function expectHealthy(child: ReturnType<typeof launch>, url: string): Promise<void> {
  const deadline = Date.now() + startupTimeout
  let status: number | undefined
  while (Date.now() < deadline) {
    const { exitCode, signalCode } = child.nodeChildProcess
    if (exitCode !== null || signalCode !== null) {
      const result = await child
      throw new Error('Enterprise profile exited before /healthz was ready: ' + result.stderr)
    }
    const response = await fetch(url, { signal: AbortSignal.timeout(750) }).catch(() => undefined)
    if (response !== undefined) {
      if (response.ok) {
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
        return
      }
      status = response.status
      await response.body?.cancel()
    }
    await delay(50)
  }
  throw new Error('Enterprise profile did not serve /healthz. Last HTTP status: ' + String(status))
}

async function expectFailedStartup(child: ReturnType<typeof launch>, diagnostic: RegExp): Promise<void> {
  const result = await child
  expect(result.timedOut).toBe(false)
  expect(result.exitCode).toEqual(expect.any(Number))
  expect(result.exitCode).not.toBe(0)
  expect(result.stderr).toMatch(diagnostic)
}

function tableNames(db: DatabaseSync) {
  return db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name")
    .all().map(row => row['name'])
}

describe('Shipped enterprise-server profile', () => {
  it('T2 serves health and initializes a fresh SQLite database with one bootstrap administrator', async () => {
    const fixture = await bootFixture()
    await expectHealthy(fixture.start(), fixture.url)

    using db = new DatabaseSync(fixture.dbPath, { readOnly: true })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    expect(tableNames(db)).toEqual(['admin_audit_logs', 'client_keys', 'client_release_artifacts', 'client_release_pointers', 'client_release_uploads', 'client_releases', 'companies', 'departments', 'model_grants', 'models', 'plugin_market_npm_tarballs', 'plugin_market_packages', 'plugin_market_skills', 'plugin_market_uploads', 'plugin_market_versions', 'refresh_tokens', 'settings', 'system_notifications', 'token_usage_daily', 'users'])
    expect(db.prepare('SELECT username, role, status, must_change_password FROM users').all()).toEqual([
      { username: 'admin', role: 'admin', status: 'active', must_change_password: 1 },
    ])
    expect(db.prepare('SELECT id FROM models').all()).toEqual([])
    expect(db.prepare("SELECT value FROM settings WHERE key = 'lock_threshold'").get()).toEqual({ value: '5' })
    expect(db.prepare("SELECT value FROM settings WHERE key = 'upstream_timeout_ms'").get()).toEqual({ value: '30000' })
  }, caseTimeout)

  it('T3 reports the unsupported SQLite version and exits without changing the database', async () => {
    const fixture = await bootFixture()
    await mkdir(dirname(fixture.dbPath), { mode: 0o700 })
    await writeFile(fixture.dbPath, '', { flag: 'wx', mode: 0o600 })
    {
      using db = new DatabaseSync(fixture.dbPath)
      db.exec("CREATE TABLE future_data (value TEXT); INSERT INTO future_data VALUES ('retained'); PRAGMA user_version = 10")
    }
    const before = await readFile(fixture.dbPath)

    await expectFailedStartup(fixture.start(), /schema version\s+10\b[^\r\n]*supported version\s+9\b/iu)

    expect(await readFile(fixture.dbPath)).toEqual(before)
    await expect(fetch(fixture.url, { signal: AbortSignal.timeout(750) })).rejects.toMatchObject({
      cause: { code: 'ECONNREFUSED' },
    })
  }, caseTimeout)

  it('T4 preserves the initial administrator and another user through a process restart', async () => {
    const fixture = await bootFixture()
    const first = fixture.start()
    await expectHealthy(first, fixture.url)
    first.kill('SIGTERM')
    const stopped = await first
    if (process.platform !== 'win32') expect(stopped.exitCode).toBe(0)

    let users
    {
      using db = new DatabaseSync(fixture.dbPath)
      expect(db.prepare(
        'INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash, role, status, must_change_password, created_at, updated_at) '
        + "SELECT 'usr_00000000000000000000000000001001', 'u1001', 'Fixture User', 'u1001', company_id, company, department_id, department, password_hash, 'user', 'active', 0, created_at, updated_at "
        + "FROM users WHERE username = 'admin'",
      ).run().changes).toBe(1)
      users = db.prepare('SELECT * FROM users ORDER BY username').all()
      expect(users).toHaveLength(2)
    }

    await expectHealthy(fixture.start({
      DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD: randomBytes(24).toString('base64url'),
    }), fixture.url)

    using db = new DatabaseSync(fixture.dbPath, { readOnly: true })
    expect(db.prepare('SELECT * FROM users ORDER BY username').all()).toEqual(users)
  }, caseTimeout)

  it('T5 leaves exactly one process listening and one initial administrator after concurrent starts', async () => {
    const fixture = await bootFixture()
    const first = fixture.start({}, 'first-home')
    const second = fixture.start({}, 'second-home')

    const { stopped, remaining } = await Promise.race([
      first.then(() => ({ stopped: first, remaining: second })),
      second.then(() => ({ stopped: second, remaining: first })),
    ])
    await expectFailedStartup(stopped, /EADDRINUSE|address already in use|SQLITE_BUSY|database (?:is )?(?:busy|locked)/iu)
    await expectHealthy(remaining, fixture.url)
    expect(remaining.nodeChildProcess.exitCode).toBeNull()

    using db = new DatabaseSync(fixture.dbPath, { readOnly: true, timeout: 5000 })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
    expect(db.prepare("SELECT username FROM users WHERE role = 'admin'").all()).toEqual([{ username: 'admin' }])
  }, caseTimeout)

  it('fails startup when an empty database has no bootstrap credential', async () => {
    const fixture = await bootFixture()

    await expectFailedStartup(fixture.start({ DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD: undefined }),
      /bootstrapAdminPassword|bootstrap.*password|(?:初始|引导).*密码/iu)
    await expect(fetch(fixture.url, { signal: AbortSignal.timeout(750) })).rejects.toMatchObject({
      cause: { code: 'ECONNREFUSED' },
    })
  }, caseTimeout)

  it.each(['DSH_ENTERPRISE_TLS_CERT', 'DSH_ENTERPRISE_TLS_KEY'] as const)(
    'fails startup instead of serving HTTP when only %s is set',
    async (variable) => {
      const fixture = await bootFixture()

      await expectFailedStartup(fixture.start({ [variable]: join(fixture.root, 'missing.pem') }), /TLS/iu)
      await expect(fetch(fixture.url, { signal: AbortSignal.timeout(750) })).rejects.toMatchObject({
        cause: { code: 'ECONNREFUSED' },
      })
    },
    caseTimeout,
  )

  it('fails startup when both configured TLS files cannot be read', async () => {
    const fixture = await bootFixture()

    await expectFailedStartup(fixture.start({
      DSH_ENTERPRISE_TLS_CERT: join(fixture.root, 'missing-cert.pem'),
      DSH_ENTERPRISE_TLS_KEY: join(fixture.root, 'missing-key.pem'),
    }), /TLS[^\r\n]*(?:cert|key)|(?:cert|key)[^\r\n]*TLS/iu)
  }, caseTimeout)

  it('serves anonymous health and SPA fallback with 200 and rejects unauthorized API/WS routes with 401/403 instead of 503', async () => {
    const fixture = await bootFixture()
    await expectHealthy(fixture.start(), fixture.url)

    const spa = await fetch(fixture.baseUrl + '/admin/login', { signal: AbortSignal.timeout(5_000) })
    expect(spa.status).toBe(200)
    await spa.body?.cancel()

    for (const path of ['/v1/models', '/admin/api/overview', '/app/session/status']) {
      const response = await fetch(fixture.baseUrl + path, { signal: AbortSignal.timeout(5_000) })
      expect([401, 403], `${path} should reject unauthorized requests with 401/403, not ${String(response.status)}`).toContain(response.status)
      await response.body?.cancel()
    }

    const rawUpgradeStatus = (upgradePath: string): Promise<number> => new Promise((resolveStatus, rejectStatus) => {
      const socket = netConnect({ host, port: fixture.port })
      socket.setTimeout(5_000)
      socket.once('error', rejectStatus)
      socket.once('timeout', () => { socket.destroy(); rejectStatus(new Error(`WS upgrade timeout: ${upgradePath}`)) })
      socket.once('connect', () => {
        const wsKey = randomBytes(16).toString('base64')
        socket.write([
          `GET ${upgradePath} HTTP/1.1`,
          `Host: ${host}:${String(fixture.port)}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${wsKey}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'))
      })
      let buf = ''
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        const lineEnd = buf.indexOf('\r\n')
        if (lineEnd === -1) return
        const match = /^HTTP\/1\.\d\s+(\d{3})\b/u.exec(buf.slice(0, lineEnd))
        socket.destroy()
        resolveStatus(match ? Number(match[1]) : 0)
      })
    })

    for (const wsPath of ['/app/api/remote.mux', '/app/__local-llm-tunnel']) {
      const status = await rawUpgradeStatus(wsPath)
      expect([401, 403], `${wsPath} upgrade should reject unauthorized requests with 401/403, not ${String(status)}`).toContain(status)
    }
  }, caseTimeout)
})

describe('Enterprise server deployment', () => {
  it('ships the standalone server bundle as a CLI dependency', async () => {
    const manifest = JSON.parse(await readFile(new URL('../../../../apps/cli/package.json', import.meta.url), 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(manifest.dependencies['@deepseek-ai/dsh-enterprise-server-bundle']).toBe('workspace:*')
  })

  it('T1 ships the systemd settings for enabling the profile and restarting it with system CAs', async () => {
    const deploy = new URL('../../../../deploy/enterprise-server/', import.meta.url)
    const service = (await readFile(new URL('dsh-enterprise-server.service', deploy), 'utf8')).split(/\r?\n/u)
    expect(service).toEqual(expect.arrayContaining([
      '[Service]',
      'Type=simple',
      'User=dsh-server',
      'UMask=0077',
      'WorkingDirectory=/var/lib/dsh-enterprise-server',
      'Environment="NODE_OPTIONS=--use-system-ca"',
      'EnvironmentFile=/etc/dsh-enterprise-server/env',
      'ExecStart=/usr/bin/env dsh --profile enterprise-server',
      'Restart=always',
      'RestartSec=3',
      '[Install]',
      'WantedBy=multi-user.target',
    ]))
    const example = await readFile(new URL('enterprise-server.env.example', deploy), 'utf8')
    for (const variable of [
      'DSH_ENTERPRISE_HOST',
      'DSH_ENTERPRISE_PORT',
      'DSH_ENTERPRISE_DB_PATH',
      'DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD',
      'DSH_ENTERPRISE_TLS_CERT',
      'DSH_ENTERPRISE_TLS_KEY',
    ]) {
      expect(example).toContain(variable)
    }
    expect(example).toContain('NODE_OPTIONS=--use-system-ca')
  })
})
