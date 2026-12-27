#!/usr/bin/env node
/**
 * Air-gapped E2E verification driver for the offline Docker bundle.
 * Runs on the verification host against https://harness.jz (published 443),
 * verifying the server certificate against ca.pem (like `curl --cacert ...
 * --resolve harness.jz:443:127.0.0.1`).
 */
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import https from 'node:https'
import { resolve } from 'node:path'

function parseCliArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const readValue = (flag) => {
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`Option ${flag} requires a value`)
      }
      i += 1
      return next
    }
    if (arg === '--bundle-dir' || arg.startsWith('--bundle-dir=')) {
      opts.bundleDir = readValue('--bundle-dir')
    } else if (arg === '--verify-dir' || arg.startsWith('--verify-dir=')) {
      opts.verifyDir = readValue('--verify-dir')
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  return opts
}

function generateStrongPassword() {
  // Guarantees uppercase, lowercase, digit, symbol, and >= 24 characters.
  return `E2e!${randomBytes(12).toString('base64url')}9aA`
}

function printUsage() {
  console.error([
    'Usage: node deploy/enterprise-server/verify/verify-airgap.mjs --bundle-dir <path> --verify-dir <path>',
    'Environment variables:',
    '  DSH_BUNDLE_DIR                    Path to exported offline bundle directory',
    '  DSH_VERIFY_DIR                    Path to isolated verification compose directory',
    '  DSH_E2E_BOOTSTRAP_ADMIN_PASSWORD  Bootstrap admin password (required; must match enterprise-server.env / overlay.yml)',
    '  DSH_E2E_ADMIN_NEW_PASSWORD        Optional new admin password override',
    '  DSH_E2E_USER_PASSWORD             Optional test user password override',
  ].join('\n'))
}

let cli
try {
  cli = parseCliArgs(process.argv.slice(2))
} catch (err) {
  console.error(`[driver] ${err instanceof Error ? err.message : String(err)}`)
  printUsage()
  process.exit(1)
}
if (cli.help) {
  printUsage()
  process.exit(0)
}

const rawBundleDir = cli.bundleDir ?? process.env.DSH_BUNDLE_DIR?.trim()
const rawVerifyDir = cli.verifyDir ?? process.env.DSH_VERIFY_DIR?.trim()
if (!rawBundleDir || !rawVerifyDir) {
  console.error('[driver] Missing required --bundle-dir (DSH_BUNDLE_DIR) or --verify-dir (DSH_VERIFY_DIR).')
  printUsage()
  process.exit(1)
}

const BUNDLE_DIR = resolve(rawBundleDir)
const VERIFY_DIR = resolve(rawVerifyDir)
const CA = readFileSync(`${VERIFY_DIR}/ca.pem`)
const CLIENT_EMBED_METADATA = JSON.parse(readFileSync(`${BUNDLE_DIR}/client-embed-metadata.json`, 'utf8'))
const CLIENT_KEY = CLIENT_EMBED_METADATA.clientKey

const rawBootstrapAdminPassword = process.env.DSH_E2E_BOOTSTRAP_ADMIN_PASSWORD
if (rawBootstrapAdminPassword === undefined || rawBootstrapAdminPassword.trim() === '') {
  throw new Error('Missing required env DSH_E2E_BOOTSTRAP_ADMIN_PASSWORD (must match enterprise-server.env / overlay.yml)')
}
const BOOTSTRAP_ADMIN_PASSWORD = rawBootstrapAdminPassword
const ADMIN_NEW_PASSWORD = process.env.DSH_E2E_ADMIN_NEW_PASSWORD || generateStrongPassword()
const E2E_USER = 'e2e-user'
const E2E_USER_PASSWORD = process.env.DSH_E2E_USER_PASSWORD || generateStrongPassword()
const MODEL_ID = 'mock-gpt-e2e'

const agent = new https.Agent({ ca: CA, keepAlive: true })

let failures = 0
function check(label, ok, detail = '') {
  const status = ok ? 'PASS' : 'FAIL'
  console.log(`[${status}] ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

function request(path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1',
      port: 443,
      servername: 'harness.jz',
      path,
      method,
      agent,
      headers: body !== undefined
        ? { 'content-type': 'application/json', ...headers, 'content-length': Buffer.byteLength(body) }
        : headers,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function requestStream(path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const events = []
    const req = https.request({
      host: '127.0.0.1', port: 443, servername: 'harness.jz', path, method, agent,
      headers: { 'content-type': 'application/json', ...headers },
    }, (res) => {
      const t0 = Date.now()
      let buffer = ''
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        let index
        while ((index = buffer.indexOf('\n\n')) !== -1) {
          const raw = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          if (raw.startsWith('data: ')) events.push({ at: Date.now() - t0, data: raw.slice(6).trim() })
        }
      })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, events }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

const bearer = (token) => ({ authorization: `Bearer ${token}` })
const gateway = (token) => ({ ...bearer(token), 'x-dsh-client-key': CLIENT_KEY })

async function main() {
  // ---- 1. healthz through nginx (TLS terminated with server.crt, CA-verified)
  const healthz = await request('/healthz')
  check('1. GET https://harness.jz/healthz (CA-verified via ca.pem) -> 200 {"ok":true}',
    healthz.status === 200 && healthz.body.toString() === '{"ok":true}',
    `status=${healthz.status} body=${healthz.body.toString()}`)

  // ---- 2. admin SPA + static assets
  const spa = await request('/admin/')
  const spaHtml = spa.body.toString('utf8')
  check('2a. GET https://harness.jz/admin/ -> 200 Ant Design SPA HTML',
    spa.status === 200 && spaHtml.includes('<div id="root">') && /<html/i.test(spaHtml),
    `status=${spa.status} bytes=${spa.body.length}`)
  const asset = /src="([^"]+\.js)"/.exec(spaHtml)?.[1]
  const assetCss = /href="([^"]+\.css)"/.exec(spaHtml)?.[1]
  const js = await request(asset)
  check('2b. GET https://harness.jz' + asset + ' -> 200 JS asset', js.status === 200 && js.body.length > 1000,
    `status=${js.status} bytes=${js.body.length}`)
  const css = await request(assetCss)
  check('2c. GET https://harness.jz' + assetCss + ' -> 200 CSS asset', css.status === 200 && css.body.length > 100,
    `status=${css.status} bytes=${css.body.length}`)

  // ---- 3. admin login + forced password change
  const login1 = await request('/admin/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: BOOTSTRAP_ADMIN_PASSWORD }),
  })
  const login1Body = JSON.parse(login1.body.toString('utf8') || '{}')
  check('3a. POST /admin/api/login (bootstrap admin) -> 200 + mustChangePassword=true',
    login1.status === 200 && login1Body.mustChangePassword === true && typeof login1Body.accessToken === 'string',
    `status=${login1.status}`)
  const change = await request('/admin/api/change-password', {
    method: 'POST',
    headers: bearer(login1Body.accessToken),
    body: JSON.stringify({ oldPassword: BOOTSTRAP_ADMIN_PASSWORD, newPassword: ADMIN_NEW_PASSWORD }),
  })
  const changeBody = JSON.parse(change.body.toString('utf8') || '{}')
  check('3b. POST /admin/api/change-password (forced change) -> 200 new full token',
    change.status === 200 && changeBody.mustChangePassword === false && typeof changeBody.accessToken === 'string',
    `status=${change.status}`)
  const adminToken = changeBody.accessToken

  // ---- 4. admin creates model (pointing at in-network mock upstream) + user
  const model = await request('/admin/api/models', {
    method: 'POST',
    headers: bearer(adminToken),
    body: JSON.stringify({
      id: MODEL_ID,
      displayName: 'E2E Mock Model',
      upstreamBaseUrl: 'http://mock-upstream:8080',
      upstreamApiKey: 'sk-mock-e2e',
      upstreamModel: 'mock-model',
      contextLength: 16384,
      capabilities: { tools: false, image: false, reasoning: false },
      visibility: 'all',
    }),
  })
  check('4a. admin POST /admin/api/models (mock in-network upstream) -> 201',
    model.status === 201, `status=${model.status} body=${model.body.toString('utf8').slice(0, 200)}`)
  const user = await request('/admin/api/users', {
    method: 'POST',
    headers: bearer(adminToken),
    body: JSON.stringify({
      username: E2E_USER, displayName: 'E2E User', company: 'E2E', department: 'qa',
      password: E2E_USER_PASSWORD, role: 'user',
    }),
  })
  check('4b. admin POST /admin/api/users (test user) -> 201', user.status === 201,
    `status=${user.status} body=${user.body.toString('utf8').slice(0, 200)}`)

  // register the paired client key inside the container (zero deps, node:sqlite)
  const rawKeyHash = CLIENT_EMBED_METADATA.clientKeyHash ?? CLIENT_EMBED_METADATA.keyHash
  const keyHash = (typeof rawKeyHash === 'string' && rawKeyHash.trim() !== ''
    ? rawKeyHash
    : createHash('sha256').update(CLIENT_KEY).digest('hex')
  ).trim().toLowerCase()
  const rawLast4 = CLIENT_EMBED_METADATA.clientKeyLast4 ?? CLIENT_EMBED_METADATA.last4
  const last4 = (typeof rawLast4 === 'string' && rawLast4.trim() !== ''
    ? rawLast4
    : CLIENT_KEY.slice(-4)
  ).trim()
  const rawKeyId = CLIENT_EMBED_METADATA.clientKeyId ?? CLIENT_EMBED_METADATA.keyId
  const keyId = (typeof rawKeyId === 'string' && rawKeyId.trim() !== ''
    ? rawKeyId
    : `ck_${keyHash.slice(0, 12)}`
  ).trim()
  const registerOutput = execFileSync('docker', [
    'compose', '-p', 'dsh-offline-verify',
    '-f', `${VERIFY_DIR}/docker-compose.yml`, '-f', `${VERIFY_DIR}/overlay.yml`,
    'exec', '-T', 'enterprise-server',
    'node', '/app/register-client-key.mjs',
    '--key-id', keyId,
    '--key-hash', keyHash,
    '--last4', last4,
  ], {
    encoding: 'utf8',
    env: { ...process.env, DSH_E2E_BOOTSTRAP_ADMIN_PASSWORD: BOOTSTRAP_ADMIN_PASSWORD },
  })
  check('4c. docker compose exec enterprise-server node /app/register-client-key.mjs -> registered',
    /已成功注册/.test(registerOutput), registerOutput.trim())

  // ---- 5. client login + model list
  const clogin1 = await request('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: E2E_USER, password: E2E_USER_PASSWORD }),
  })
  const clogin1Body = JSON.parse(clogin1.body.toString('utf8') || '{}')
  let userToken
  if (clogin1Body.mustChangePassword === true) {
    const cchange = await request('/auth/change-password', {
      method: 'POST',
      headers: bearer(clogin1Body.accessToken),
      body: JSON.stringify({ oldPassword: E2E_USER_PASSWORD, newPassword: E2E_USER_PASSWORD + 'X' }),
    })
    const cchangeBody = JSON.parse(cchange.body.toString('utf8') || '{}')
    check('5a. POST /auth/login -> 200 (forced first-login change applied)',
      clogin1.status === 200 && cchange.status === 200 && typeof cchangeBody.accessToken === 'string',
      `login=${clogin1.status} change=${cchange.status}`)
    userToken = cchangeBody.accessToken
    const E2E_USER_PASSWORD_FINAL = E2E_USER_PASSWORD + 'X'
    const clogin2 = await request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: E2E_USER, password: E2E_USER_PASSWORD_FINAL }),
    })
    const clogin2Body = JSON.parse(clogin2.body.toString('utf8') || '{}')
    userToken = clogin2Body.accessToken
  } else {
    check('5a. POST https://harness.jz/auth/login -> 200 full token set',
      clogin1.status === 200 && typeof clogin1Body.accessToken === 'string' && typeof clogin1Body.refreshToken === 'string',
      `status=${clogin1.status}`)
    userToken = clogin1Body.accessToken
  }
  const models = await request('/v1/models', { headers: gateway(userToken) })
  const modelsBody = JSON.parse(models.body.toString('utf8') || '{}')
  check('5b. GET https://harness.jz/v1/models (X-DSH-Client-Key + bearer) -> 200 with test model',
    models.status === 200 && modelsBody?.data?.some((m) => m.id === MODEL_ID),
    `status=${models.status} models=${JSON.stringify(modelsBody?.data?.map((m) => m.id))}`)

  // ---- 6. streaming chat completions through nginx (SSE unbuffered)
  const stream = await requestStream('/v1/chat/completions', {
    method: 'POST',
    headers: gateway(userToken),
    body: JSON.stringify({
      model: MODEL_ID, stream: true,
      messages: [{ role: 'user', content: 'count to ten slowly' }],
    }),
  })
  const sseEvents = stream.events.filter((e) => e.data !== '[DONE]')
  const gaps = sseEvents.slice(1).map((e, i) => e.at - sseEvents[i].at)
  const unbuffered = gaps.length >= 3 && gaps.slice(0, 3).every((g) => g >= 200)
  check('6a. POST /v1/chat/completions stream=true -> 200 text/event-stream',
    stream.status === 200 && /text\/event-stream/i.test(stream.headers['content-type'] ?? ''),
    `status=${stream.status} content-type=${stream.headers['content-type']}`)
  check('6b. SSE chunks arrive individually (no proxy buffering), >=4 data events',
    sseEvents.length >= 4 && unbuffered,
    `events=${sseEvents.length} arrivalTimesMs=[${sseEvents.map((e) => e.at).join(',')}] gapsMs=[${gaps.join(',')}]`)
  check('6c. response header X-Accel-Buffering: no (always)',
    (stream.headers['x-accel-buffering'] ?? '').toLowerCase() === 'no',
    `x-accel-buffering=${stream.headers['x-accel-buffering']}`)
  const first = JSON.parse(sseEvents[0]?.data ?? '{}')
  check('6d. SSE payload is an OpenAI chat.completion.chunk from the mock upstream',
    first?.object === 'chat.completion.chunk' && first?.model === 'mock-model',
    `object=${first?.object} model=${first?.model}`)

  console.log(`\n${failures === 0 ? 'ALL E2E CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('[driver] fatal:', error)
  process.exit(1)
})
