#!/usr/bin/env node
/**
 * Air-gapped E2E verification driver for the offline Docker bundle.
 * Runs on the verification host against the single-container native HTTPS
 * endpoint published directly by the enterprise-server container, verifying
 * the server certificate against ca.pem via its IP SAN (like
 * `curl --cacert ca.pem https://10.128.4.9:30098/healthz`).
 *
 * Environment overrides:
 *   DSH_VERIFY_DIR          directory holding ca.pem, docker-compose.yml,
 *                           and overlay.yml (default: script directory)
 *   DSH_VERIFY_BUNDLE_DIR   directory holding client-embed-metadata.json
 *                           (default: DSH_VERIFY_DIR)
 *   DSH_VERIFY_CLIENT_KEY   explicit paired client key (overrides metadata file)
 *   DSH_VERIFY_TARGET_IP    expected production IP SAN in server.crt
 *                           (default: 10.128.4.9)
 *   DSH_VERIFY_CONNECT_HOST TCP host to connect to (default: DSH_VERIFY_TARGET_IP;
 *                           set to 127.0.0.1 when verifying locally on a host
 *                           that does not own 10.128.4.9 — TLS still verifies
 *                           the certificate chain against ca.pem and checks
 *                           the IP SAN against DSH_VERIFY_TARGET_IP)
 *   DSH_VERIFY_TARGET_PORT  published HTTPS port (default: 30098)
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import https from 'node:https'
import { dirname, join, resolve } from 'node:path'
import tls from 'node:tls'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const TARGET_IP = process.env.DSH_VERIFY_TARGET_IP ?? '10.128.4.9'
const CONNECT_HOST = process.env.DSH_VERIFY_CONNECT_HOST ?? TARGET_IP
const TARGET_PORT = Number(process.env.DSH_VERIFY_TARGET_PORT ?? 30098)
const VERIFY_DIR = resolve(process.env.DSH_VERIFY_DIR ?? SCRIPT_DIR)
const BUNDLE_DIR = resolve(process.env.DSH_VERIFY_BUNDLE_DIR ?? VERIFY_DIR)

const caPath = join(VERIFY_DIR, 'ca.pem')
if (!existsSync(caPath)) {
  console.error(
    `[driver] ERROR: ca.pem not found at ${caPath}. Set DSH_VERIFY_DIR to the verification directory containing ca.pem, docker-compose.yml, and overlay.yml.`,
  )
  process.exit(1)
}
const CA = readFileSync(caPath)

function loadClientKey() {
  const explicit = process.env.DSH_VERIFY_CLIENT_KEY?.trim()
  if (explicit) return explicit
  const metadataPath = join(BUNDLE_DIR, 'client-embed-metadata.json')
  if (!existsSync(metadataPath)) {
    console.error(
      `[driver] ERROR: client-embed-metadata.json not found at ${metadataPath}. Set DSH_VERIFY_BUNDLE_DIR to the offline bundle directory or pass DSH_VERIFY_CLIENT_KEY directly.`,
    )
    process.exit(1)
  }
  const key = JSON.parse(readFileSync(metadataPath, 'utf8')).clientKey
  if (typeof key !== 'string' || key.length === 0) {
    console.error(`[driver] ERROR: invalid or missing clientKey in ${metadataPath}.`)
    process.exit(1)
  }
  return key
}

const CLIENT_KEY = loadClientKey()
const ENDPOINT_LABEL = CONNECT_HOST === TARGET_IP
  ? `https://${CONNECT_HOST}:${TARGET_PORT}`
  : `https://${CONNECT_HOST}:${TARGET_PORT} (SAN verified as IP:${TARGET_IP})`

const BOOTSTRAP_ADMIN_PASSWORD = 'E2E-Verify-Bootstrap-BootTest123!'
const ADMIN_NEW_PASSWORD = 'E2E-Verify-Admin-New-BootTest123!'
const E2E_USER = 'e2e-user'
const E2E_USER_PASSWORD = 'E2E-Verify-User-BootTest123!'
const MODEL_ID = 'mock-gpt-e2e'

const agent = new https.Agent({
  ca: CA,
  keepAlive: true,
  // When connecting via a local verification address (e.g. 127.0.0.1) whose
  // IP is not in server.crt's SAN, still enforce strict CA trust and verify
  // that the certificate matches the production TARGET_IP SAN.
  ...(CONNECT_HOST !== TARGET_IP
    ? { checkServerIdentity: (_host, cert) => tls.checkServerIdentity(TARGET_IP, cert) }
    : {}),
})

let failures = 0
function check(label, ok, detail = '') {
  const status = ok ? 'PASS' : 'FAIL'
  console.log(`[${status}] ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

function request(path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: CONNECT_HOST,
      port: TARGET_PORT,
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
      host: CONNECT_HOST, port: TARGET_PORT, path, method, agent,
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
  // ---- 1. healthz through the published native HTTPS port (server.crt
  // verified via ca.pem against the IP SAN — no SNI, direct IP connection)
  const healthz = await request('/healthz')
  check(`1. GET ${ENDPOINT_LABEL}/healthz (CA-verified via ca.pem, IP SAN) -> 200 {"ok":true}`,
    healthz.status === 200 && healthz.body.toString() === '{"ok":true}',
    `status=${healthz.status} body=${healthz.body.toString()}`)

  // ---- 2. admin SPA + static assets
  const spa = await request('/admin/')
  const spaHtml = spa.body.toString('utf8')
  check(`2a. GET ${ENDPOINT_LABEL}/admin/ -> 200 Ant Design SPA HTML`,
    spa.status === 200 && spaHtml.includes('<div id="root">') && /<html/i.test(spaHtml),
    `status=${spa.status} bytes=${spa.body.length}`)
  const asset = /src="([^"]+\.js)"/.exec(spaHtml)?.[1]
  const assetCss = /href="([^"]+\.css)"/.exec(spaHtml)?.[1]
  const js = await request(asset)
  check(`2b. GET ${ENDPOINT_LABEL}${asset} -> 200 JS asset`, js.status === 200 && js.body.length > 1000,
    `status=${js.status} bytes=${js.body.length}`)
  const css = await request(assetCss)
  check(`2c. GET ${ENDPOINT_LABEL}${assetCss} -> 200 CSS asset`, css.status === 200 && css.body.length > 100,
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
  const registerOutput = execFileSync('docker', [
    'compose', '-p', 'dsh-offline-verify',
    '-f', join(VERIFY_DIR, 'docker-compose.yml'), '-f', join(VERIFY_DIR, 'overlay.yml'),
    'exec', '-T', 'enterprise-server',
    'node', '/app/register-client-key.mjs',
  ], { encoding: 'utf8' })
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
    check(`5a. POST ${ENDPOINT_LABEL}/auth/login -> 200 full token set`,
      clogin1.status === 200 && typeof clogin1Body.accessToken === 'string' && typeof clogin1Body.refreshToken === 'string',
      `status=${clogin1.status}`)
    userToken = clogin1Body.accessToken
  }
  const models = await request('/v1/models', { headers: gateway(userToken) })
  const modelsBody = JSON.parse(models.body.toString('utf8') || '{}')
  check(`5b. GET ${ENDPOINT_LABEL}/v1/models (X-DSH-Client-Key + bearer) -> 200 with test model`,
    models.status === 200 && modelsBody?.data?.some((m) => m.id === MODEL_ID),
    `status=${models.status} models=${JSON.stringify(modelsBody?.data?.map((m) => m.id))}`)

  // ---- 6. streaming chat completions over native HTTPS (server sets
  // 'x-accel-buffering: no' itself; no proxy in the path)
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
  check('6b. SSE chunks arrive individually (unbuffered end to end), >=4 data events',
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
