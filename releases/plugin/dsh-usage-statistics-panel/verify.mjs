/** Verify the packed release using offline npm installation and real Harness storage, events, and HTTP services. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { readFile, writeFile, mkdir, mkdtemp, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import ts from 'typescript'

const run = promisify(execFile)
const root = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(root, '../../..')
const record = JSON.parse(await readFile(path.join(root, 'artifact.json'), 'utf8'))
const load = file => import(pathToFileURL(path.join(repo, file)))
const worker = process.argv[2] === '--worker'

if (!worker) {
  const temporary = await mkdtemp(path.join(tmpdir(), 'dsh-usage-offline-'))
  const archives = path.resolve(root, '../内网插件/usage-statistics-panel')
  for (const item of [record, ...record.dependencies]) {
    const actual = createHash('sha256').update(await readFile(path.join(archives, item.file))).digest('hex')
    assert.equal(actual, item.sha256)
  }
  await writeFile(path.join(temporary, 'package.json'), JSON.stringify({ name: 'usage-offline-verification', private: true, type: 'module' }))
  const npm = process.env.npm_execpath ?? path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
  const installed = await run(process.execPath, [npm, 'install', '--offline', '--ignore-scripts', '--omit=dev', '--legacy-peer-deps', '--no-audit', '--no-fund', '--cache', path.join(temporary, 'npm-cache'), path.join(archives, record.file), path.join(archives, record.dependencies[0].file)], { cwd: temporary, timeout: 120000 })
  const modules = path.join(temporary, 'node_modules')
  await mkdir(path.join(modules, '@deepseek-ai'), { recursive: true })
  await symlink(path.join(repo, 'packages/storage/storage-domain'), path.join(modules, '@deepseek-ai/dsh-storage-domain'), 'junction')
  const checks = []
  for (const phase of ['first-boot', 'restart']) {
    const { stdout } = await run(process.execPath, [fileURLToPath(import.meta.url), '--worker', temporary, phase], { cwd: repo, timeout: 60000 })
    checks.push(JSON.parse(stdout.trim().split('\n').at(-1)))
  }
  const primitiveCode = await readFile(path.join(repo, 'packages/client/ui-primitives/lib/index.js'), 'utf8')
  const primitiveAst = ts.createSourceFile('primitives.js', primitiveCode, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const exports = new Set(primitiveAst.statements.filter(ts.isExportDeclaration).flatMap(statement => statement.exportClause && ts.isNamedExports(statement.exportClause) ? statement.exportClause.elements.map(item => item.name.text) : []))
  const bundles = []
  for (const file of ['lib/client.js', 'lib/client-registry.js']) {
    const code = await readFile(path.join(temporary, 'node_modules', record.name, file), 'utf8')
    const dependencies = [...new Set([...code.matchAll(/require\("([^"]+)"\)/g)].map(match => match[1]))]
    assert.deepEqual(dependencies.sort(), ['@deepseek-ai/dsh-client-ui-primitives', 'react', 'react-dom', 'react/jsx-runtime'])
    const referencedExports = [...new Set([...code.matchAll(/_deepseek_ai_dsh_client_ui_primitives\.([A-Za-z0-9_]+)/g)].map(match => match[1]))]
    assert(referencedExports.length > 0)
    for (const name of referencedExports) assert(exports.has(name), `Missing client primitive: ${name}`)
    bundles.push({ file, dependencies, referencedExports, missingExports: [] })
  }
  const report = { name: record.name, version: record.version, sha256: record.sha256, date: '2026-11-16', platform: process.platform, architecture: process.arch, node: process.version, hostVersion: JSON.parse(await readFile(path.join(repo, 'package.json'))).version, offlineInstall: installed.stdout.trim(), checks, clientBundles: bundles, temporaryDirectory: temporary, limitations: ['No Linux amd64/arm64 or physical Kylin execution.', 'No real provider request or interactive client UI test.'] }
  await writeFile(path.join(root, 'verification.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
} else {
  const temporary = process.argv[3]
  const phase = process.argv[4]
  const { Context } = await load('vendor/cordis/lib/index.js')
  const { default: Storage } = await load('packages/storage/storage/lib/index.js')
  const JsonStorage = await load('packages/storage/storage-json/lib/index.js')
  const Domain = await load('packages/storage/storage-domain/lib/index.js')
  const { default: WebServer } = await load('packages/host/webserver/lib/index.js')
  const plugin = await import(pathToFileURL(path.join(temporary, 'node_modules/dsh-usage-statistics-panel/lib/index.js')))
  const ctx = new Context()
  const events = [
    { type: 'request/context', data: { provider: 'fixture', model: 'model' } },
    { type: 'step/start', data: { turn: 0, step: 0 } },
    { type: 'assistant/message', data: { turn: 0, step: 0, usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 100 }, message: { source: { provider: 'fixture', model: 'model' } } } },
    { type: 'turn/end', data: { turn: 0 } },
  ].map((event, seq) => ({ ...event, seq, time: Date.now() }))
  const history = new Map([['history', events]])
  if (phase === 'restart') history.set('live', events)
  let closedReaders = 0
  ctx.provide('sessions', { list: () => [], get: () => undefined })
  ctx.provide('sessionPersistence', {
    list: async () => [...history.keys()].map(id => ({ header: { id }, eventCount: events.length })),
    open: async id => ({ inheritedEventCount: 0, read: async (offset, length) => ({ events: history.get(id).slice(offset, offset + length) }), close: async () => { closedReaders++ } }),
  })
  async function post(method, body = {}, headers = {}) {
    return fetch(`${ctx.webServer.getOrigin()}/usage/api/${method}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) })
  }
  async function until(read, predicate) {
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const result = await read()
      if (predicate(result)) return result
      await delay(20)
    }
    throw new Error('Timed out waiting for settled usage statistics')
  }
  try {
    await ctx.plugin(Storage)
    await ctx.plugin(JsonStorage, { root: path.join(temporary, 'storages') })
    await ctx.plugin(Domain, { backend: 'json', routes: {} })
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(plugin)
    await until(async () => (await (await post('status')).json()).value, value => !value.running && value.total > 0)
    const range = async preset => {
      const response = await post('range', { range: preset })
      assert.equal(response.status, 200)
      const data = await response.json()
      assert.equal(data.ok, true)
      return data.value
    }
    const before = await range('7')
    assert.equal(before.tokens, phase === 'first-boot' ? 130 : 260)
    if (phase === 'first-boot') {
      for (const event of events) ctx.emit('session/event', { id: 'live' }, event)
      await until(() => range('7'), value => value.tokens === 260 && value.turns === 2)
      history.set('live', events)
    }
    const daily = await range('7')
    const hourly = await until(() => range('today'), value => value.tokens === 260 && value.turns === 2)
    assert.equal(daily.tokens, 260)
    assert.equal(hourly.tokens, 260)
    assert.equal(daily.requests, 2)
    assert.equal(daily.turns, 2)
    assert.equal(daily.cacheHit, 200)
    assert.equal(daily.cacheMiss, 20)
    assert.equal(daily.topModel, 'fixture/model')
    assert.equal((await post('range', { range: '7' }, { origin: 'https://untrusted.example' })).status, 403)
    assert.equal((await post('range', { range: '7' }, { 'sec-fetch-site': 'cross-site' })).status, 403)
    assert.equal((await post('range', { range: 'custom', from: '2026-13-01', to: '2026-13-02' })).status, 400)
    assert.equal((await post('missing')).status, 404)
    if (phase === 'restart') {
      assert.equal((await post('reset')).status, 200)
      assert.equal((await range('7')).tokens, 260)
    }
    assert(closedReaders > 0)
    console.log(JSON.stringify({ phase, tokens: daily.tokens, requests: daily.requests, turns: daily.turns, historicalReplay: true, liveCollection: phase === 'first-boot', restartWithoutDoubleCounting: phase === 'restart', reset: phase === 'restart', hourlyTotals: hourly.tokens, untrustedOriginRejected: true, invalidDateRejected: true, closedReaders }))
  } finally {
    await ctx.fiber.dispose()
  }
}
