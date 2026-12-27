/** End-to-end TLS closed-loop test: self-signed CA + HTTPS EnterpriseServer + PluginMarket + real pnpm install. */
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign, X509Certificate } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { execa } from 'execa'
import { afterAll, assert, describe, expect, it } from 'vitest'
import { runProfilePnpm, viewProfilePackage } from '../../../boot/plugin-manager/src/operations.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer from '../src/index.ts'

const START = 1_763_600_000_000
const REPO_TSCONFIG = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))
const PLUGIN_MARKET_ENTRY = fileURLToPath(new URL('../../../boot/plugin-market/src/index.ts', import.meta.url))
const PLUGIN_MANAGER_ENTRY = fileURLToPath(new URL('../../../boot/plugin-manager/src/index.ts', import.meta.url))
const APP_BOOT_ENTRY = fileURLToPath(new URL('../../../boot/app-boot/src/index.ts', import.meta.url))

// Minimal valid 1x1 PNG image bytes.
const PREVIEW_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
  + '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

// --- Minimal DER / X.509 v3 self-signed CA + SAN leaf certificate generator (zero external openssl dependency) ---

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length])
  const bytes: number[] = []
  let remaining = length
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff)
    remaining >>>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derWrap(tag: number, ...parts: readonly Buffer[]): Buffer {
  const body = Buffer.concat(parts)
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body])
}

const derSeq = (...parts: readonly Buffer[]) => derWrap(0x30, ...parts)
const derSet = (...parts: readonly Buffer[]) => derWrap(0x31, ...parts)
const derOctet = (content: Buffer) => derWrap(0x04, content)
const derBool = (value: boolean) => Buffer.from([0x01, 0x01, value ? 0xff : 0x00])
const derUtf8 = (text: string) => derWrap(0x0c, Buffer.from(text, 'utf8'))

function derBitString(content: Buffer, unusedBits = 0): Buffer {
  return derWrap(0x03, Buffer.from([unusedBits]), content)
}

function derInt(value: Buffer | number): Buffer {
  let buf = typeof value === 'number' ? Buffer.from([value]) : Buffer.from(value)
  while (buf.length > 1 && buf[0] === 0 && ((buf[1] as number) & 0x80) === 0) {
    buf = buf.subarray(1)
  }
  if (((buf[0] as number) & 0x80) !== 0) buf = Buffer.concat([Buffer.from([0x00]), buf])
  return derWrap(0x02, buf)
}

function derOid(arcs: readonly number[]): Buffer {
  const first = (arcs[0] as number) * 40 + (arcs[1] as number)
  const out: number[] = [first]
  for (let index = 2; index < arcs.length; index++) {
    let value = arcs[index] as number
    const stack: number[] = [value & 0x7f]
    value >>>= 7
    while (value > 0) {
      stack.unshift((value & 0x7f) | 0x80)
      value >>>= 7
    }
    out.push(...stack)
  }
  return derWrap(0x06, Buffer.from(out))
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0')
  const yy = pad(date.getUTCFullYear() % 100)
  const mm = pad(date.getUTCMonth() + 1)
  const dd = pad(date.getUTCDate())
  const hh = pad(date.getUTCHours())
  const mi = pad(date.getUTCMinutes())
  const ss = pad(date.getUTCSeconds())
  return derWrap(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'))
}

function derCommonName(cn: string): Buffer {
  return derSeq(derSet(derSeq(derOid([2, 5, 4, 3]), derUtf8(cn))))
}

function derExtension(oid: readonly number[], value: Buffer, critical = false): Buffer {
  return derSeq(derOid(oid), ...(critical ? [derBool(true)] : []), derOctet(value))
}

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64')
  const lines = b64.match(/.{1,64}/gu) ?? []
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}

function spkiKeyDigest(spkiDer: Buffer): Buffer {
  // Compute SHA-1 over the SubjectPublicKeyInfo DER bytes as a stable key identifier.
  return createHash('sha1').update(spkiDer).digest()
}

function createSelfSignedCaAndServerCert(): {
  readonly caPem: string
  readonly serverCertPem: string
  readonly serverKeyPem: string
} {
  const sigAlg = derSeq(derOid([1, 2, 840, 10045, 4, 3, 2])) // ecdsa-with-SHA256 (no NULL param per RFC 5758)
  const nowMs = Date.now()
  const notBefore = derUtcTime(new Date(nowMs - 3_600_000))
  const notAfter = derUtcTime(new Date(nowMs + 7 * 86_400_000))

  const caKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const caSpki = caKeys.publicKey.export({ type: 'spki', format: 'der' })
  const caSki = spkiKeyDigest(caSpki)
  const caName = derCommonName('DSH Plugin Market E2E Root CA')
  const caTbs = derSeq(
    derWrap(0xa0, derInt(2)), // v3
    derInt(Buffer.from(randomBytes(8).map((byte, idx) => (idx === 0 ? (byte & 0x7f) || 1 : byte)))),
    sigAlg,
    caName,
    derSeq(notBefore, notAfter),
    caName,
    caSpki,
    derWrap(0xa3, derSeq(
      derExtension([2, 5, 29, 19], derSeq(derBool(true)), true), // BasicConstraints CA:TRUE
      derExtension([2, 5, 29, 15], derBitString(Buffer.from([0x06]), 1), true), // keyCertSign | cRLSign
      derExtension([2, 5, 29, 14], derOctet(caSki)), // SubjectKeyIdentifier
    )),
  )
  const caSig = cryptoSign('sha256', caTbs, caKeys.privateKey)
  const caPem = toPem('CERTIFICATE', derSeq(caTbs, sigAlg, derBitString(caSig, 0)))

  const serverKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const serverSpki = serverKeys.publicKey.export({ type: 'spki', format: 'der' })
  const serverName = derCommonName('127.0.0.1')
  const sanValue = derSeq(
    derWrap(0x82, Buffer.from('localhost', 'ascii')), // dNSName
    derWrap(0x87, Buffer.from([127, 0, 0, 1])), // iPAddress 127.0.0.1
  )
  const ekuValue = derSeq(derOid([1, 3, 6, 1, 5, 5, 7, 3, 1])) // id-kp-serverAuth
  const akiValue = derSeq(derWrap(0x80, caSki))
  const serverTbs = derSeq(
    derWrap(0xa0, derInt(2)), // v3
    derInt(Buffer.from(randomBytes(8).map((byte, idx) => (idx === 0 ? (byte & 0x7f) || 1 : byte)))),
    sigAlg,
    caName,
    derSeq(notBefore, notAfter),
    serverName,
    serverSpki,
    derWrap(0xa3, derSeq(
      derExtension([2, 5, 29, 19], derSeq(), true), // BasicConstraints CA:FALSE
      derExtension([2, 5, 29, 15], derBitString(Buffer.from([0xa0]), 5), true), // digitalSignature | keyEncipherment
      derExtension([2, 5, 29, 37], ekuValue), // ExtendedKeyUsage serverAuth
      derExtension([2, 5, 29, 17], sanValue), // SubjectAlternativeName
      derExtension([2, 5, 29, 35], akiValue), // AuthorityKeyIdentifier
    )),
  )
  const serverSig = cryptoSign('sha256', serverTbs, caKeys.privateKey)
  const serverCertPem = toPem('CERTIFICATE', derSeq(serverTbs, sigAlg, derBitString(serverSig, 0)))
  const serverKeyPem = serverKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

  // Self-verify generated chain using Node's X509Certificate.
  const caCert = new X509Certificate(caPem)
  const serverCert = new X509Certificate(serverCertPem)
  if (!caCert.ca) throw new Error('Generated CA certificate missing CA flag')
  if (!serverCert.verify(caCert.publicKey)) throw new Error('Generated server certificate failed CA signature verification')
  if (serverCert.checkIP('127.0.0.1') !== '127.0.0.1') throw new Error('Generated server certificate missing 127.0.0.1 IP SAN')

  return { caPem, serverCertPem, serverKeyPem }
}

// --- Minimal tar.gz builder for test plugin + dependency ---

interface TarFileSpec {
  readonly name: string
  readonly content: Buffer | string
}

function buildNpmTgz(files: readonly TarFileSpec[]): Buffer {
  const chunks: Buffer[] = []
  for (const file of files) {
    const payload = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, 'utf8')
    const header = Buffer.alloc(512)
    Buffer.from(file.name, 'utf8').copy(header, 0)
    header.write('0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(payload.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
    header.write(Math.floor(START / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii')
    header.fill(0x20, 148, 156)
    header.write('0', 156, 1, 'ascii')
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i] as number
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
    chunks.push(header, payload)
    const remainder = payload.length % 512
    if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder))
  }
  chunks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(chunks))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function buildUpgradeDemoTgz(version: string): Buffer {
  return buildNpmTgz([
    {
      name: 'package/package.json',
      content: JSON.stringify({
        name: '@intranet/upgrade-demo',
        version,
        description: `Intranet upgrade demo plugin v${version}`,
        main: 'index.js',
        engines: { dsh: '>=0.2.1' },
        dsh: {
          title: '升级演示插件',
          description: `用于跨重启 HTTPS 热升级验证的演示插件 v${version}`,
          bundle: { patch: './cordis.patch.yml' },
        },
      }),
    },
    { name: 'package/cordis.patch.yml', content: '[]\n' },
    { name: 'package/index.js', content: `export const demoVersion = ${JSON.stringify(version)}\nexport function apply() {}\n` },
  ])
}

async function createStrictCaFetch(caPem: string): Promise<(url: string, init?: RequestInit) => Promise<Response>> {
  const httpsNode = await import('node:https')
  return (url: string, init: RequestInit = {}): Promise<Response> => new Promise((resolve, reject) => {
    const target = new URL(url)
    const headers: Record<string, string> = {}
    if (init.headers !== undefined) {
      for (const [k, v] of new Headers(init.headers).entries()) headers[k] = v
    }
    const req = httpsNode.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method: init.method ?? 'GET',
      headers,
      ca: caPem,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => {
        const responseHeaders = new Headers()
        for (const [key, value] of Object.entries(res.headers)) {
          if (typeof value === 'string') responseHeaders.set(key, value)
          else if (Array.isArray(value)) responseHeaders.set(key, value.join(', '))
        }
        resolve(new Response(Buffer.concat(chunks), {
          status: res.statusCode ?? 0,
          headers: responseHeaders,
        }))
      })
    })
    req.on('error', reject)
    if (typeof init.body === 'string' || init.body instanceof Uint8Array) req.write(init.body)
    req.end()
  })
}

async function runRestartLifecycleProbe(options: {
  readonly scriptPath: string
  readonly origin: string
  readonly caPemPath: string
  readonly profileDir: string
  readonly installAnchor: string
  readonly homeDir: string
  readonly overlayPath: string
  readonly storeDir: string
  readonly cacheDir: string
  readonly marketCacheDir: string
  readonly mode: 'install' | 'check-and-argless-upgrade' | 'explicit-upgrade-and-zero'
}): Promise<Record<string, unknown>> {
  const script = [
    "import { Context, Service } from '@deepseek-ai/cordis'",
    `import { loadProfileDirectory } from ${JSON.stringify(pathToFileURL(APP_BOOT_ENTRY).href)}`,
    `import PluginManager from ${JSON.stringify(pathToFileURL(PLUGIN_MANAGER_ENTRY).href)}`,
    `import PluginMarket from ${JSON.stringify(pathToFileURL(PLUGIN_MARKET_ENTRY).href)}`,
    `const ORIGIN = ${JSON.stringify(options.origin)}`,
    `const PROFILE_DIR = ${JSON.stringify(options.profileDir)}`,
    `const INSTALL_ANCHOR = ${JSON.stringify(options.installAnchor)}`,
    `const HOME_DIR = ${JSON.stringify(options.homeDir)}`,
    `const OVERLAY_PATH = ${JSON.stringify(options.overlayPath)}`,
    `const CA_PEM_PATH = ${JSON.stringify(options.caPemPath)}`,
    `const STORE_DIR = ${JSON.stringify(options.storeDir)}`,
    `const CACHE_DIR = ${JSON.stringify(options.cacheDir)}`,
    `const MARKET_CACHE_DIR = ${JSON.stringify(options.marketCacheDir)}`,
    `const MODE = ${JSON.stringify(options.mode)}`,
    'const requestedUrls = []',
    'const realFetch = globalThis.fetch',
    'globalThis.fetch = async (input, init) => {',
    '  const url = typeof input === "string" ? input : (input instanceof URL ? input.href : input.url)',
    '  requestedUrls.push(url)',
    '  if (!url.startsWith(ORIGIN + "/")) throw new Error("Unexpected external request: " + url)',
    '  return realFetch(input, init)',
    '}',
    'const ctx = new Context()',
    'const profile = {',
    '  name: "e2e",',
    '  startedBundles: loadProfileDirectory("e2e", PROFILE_DIR, INSTALL_ANCHOR).layers.map(layer => layer.packageName),',
    '  dir: PROFILE_DIR,',
    '  patchPath: PROFILE_DIR + "/cordis.patch.yml",',
    '  installAnchor: INSTALL_ANCHOR,',
    '  cwd: HOME_DIR,',
    '  home: HOME_DIR,',
    '  overlayPaths: [OVERLAY_PATH],',
    '  telemetryDisabledEnv: undefined,',
    '  packageManager: {',
    '    command: "pnpm",',
    '    env: {',
    '      NODE_EXTRA_CA_CERTS: CA_PEM_PATH,',
    '      npm_config_store_dir: STORE_DIR,',
    '      npm_config_cache_dir: CACHE_DIR,',
    '      XDG_CACHE_HOME: CACHE_DIR,',
    '      npm_config_update_notifier: "false",',
    '    },',
    '  },',
    '}',
    'ctx.provide("profileContext", profile)',
    'ctx.provide("loader", { *entries() {} })',
    'const routes = new Map()',
    'class Connection extends Service {',
    '  fetch = { register: (route) => { routes.set(route.path, route.fetch); return () => Promise.resolve(void routes.delete(route.path)) } }',
    '  constructor(inner) { super(inner, "connection") }',
    '}',
    'await ctx.plugin(Connection)',
    'ctx.provide("enterpriseConfig", { authBase: ORIGIN, gatewayBase: ORIGIN, clientKey: "<REDACTED>", models: [] })',
    'await ctx.plugin(PluginManager, {})',
    'await ctx.plugin(PluginMarket, { indexes: [], detailCacheDir: MARKET_CACHE_DIR })',
    'let payload = {}',
    'try {',
    '  if (MODE === "install") {',
    '    const registries = await ctx.pluginManager.registries()',
    '    const installResult = await ctx.pluginManager.installBundle("@intranet/upgrade-demo@1.0.0", { enabled: false })',
    '    payload = { registries, installResult }',
    '  } else if (MODE === "check-and-argless-upgrade") {',
    '    const updates = await ctx.pluginMarket.checkInstalledUpdates({ refresh: true })',
    '    const versionList = await ctx.pluginManager.listVersions("@intranet/upgrade-demo")',
    '    const updateResult = await ctx.pluginManager.updateBundle("@intranet/upgrade-demo", "1.1.0")',
    '    payload = { updates, versionList, updateResult }',
    '  } else if (MODE === "explicit-upgrade-and-zero") {',
    '    const updateResult = await ctx.pluginManager.updateBundle("@intranet/upgrade-demo", "1.2.0", { registry: ORIGIN + "/npm/" })',
    '    const remainingUpdates = await ctx.pluginMarket.checkInstalledUpdates({ refresh: true })',
    '    payload = { updateResult, remainingUpdates }',
    '  }',
    '} finally {',
    '  await ctx.fiber.dispose()',
    '}',
    'console.log(JSON.stringify({ ...payload, requestedUrls }))',
  ].join('\n')
  await writeFile(options.scriptPath, script, 'utf8')

  const childResult = await execa(process.execPath, ['--import', import.meta.resolve('tsx/esm'), options.scriptPath], {
    cwd: options.homeDir,
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: options.caPemPath,
      TSX_TSCONFIG_PATH: REPO_TSCONFIG,
    },
    reject: false,
    timeout: 90_000,
  })
  if (childResult.exitCode !== 0) {
    throw new Error(`Restart lifecycle probe (${options.mode}) failed (exit ${String(childResult.exitCode)}): ${childResult.stderr}\n${childResult.stdout}`)
  }
  const parsed: unknown = JSON.parse(childResult.stdout.trim().split(/\r?\n/u).at(-1) ?? '{}')
  assert(isRecord(parsed))
  return parsed
}

async function uploadAndCommit(
  origin: string,
  caFetch: (url: string, init?: RequestInit) => Promise<Response>,
  adminHeaders: Record<string, string>,
  kind: 'plugin' | 'dependency',
  filename: string,
  payload: Buffer,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  const initResp = await caFetch(origin + '/admin/api/plugin-market/uploads/init', {
    method: 'POST',
    headers: { ...adminHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ kind, filename, sizeBytes: payload.length }),
  })
  expect(initResp.status).toBe(201)
  const initBody: unknown = await initResp.json()
  assert(isRecord(initBody) && typeof initBody['uploadId'] === 'string')
  const uploadId = initBody['uploadId']

  const chunkResp = await caFetch(`${origin}/admin/api/plugin-market/uploads/${uploadId}/chunks/0`, {
    method: 'PUT',
    headers: { ...adminHeaders, 'content-type': 'application/octet-stream' },
    body: new Uint8Array(payload),
  })
  expect(chunkResp.status).toBe(200)

  const commitResp = await caFetch(`${origin}/admin/api/plugin-market/uploads/${uploadId}/commit`, {
    method: 'POST',
    headers: { ...adminHeaders, 'content-type': 'application/json' },
    body: JSON.stringify(metadata),
  })
  expect(commitResp.status).toBe(200)
}

describe('HTTPS plugin market closed loop with self-signed CA and real pnpm', () => {
  const recordedRequests: string[] = []
  let tempRoot = ''
  let caPemPath = ''
  let origin = ''
  let ctx: Context | undefined

  afterAll(async () => {
    try {
      await ctx?.fiber.dispose()
    } finally {
      if (tempRoot !== '') {
        await rm(tempRoot, { recursive: true, force: true })
      }
    }
  })

  it('auto-discovers enterprise index, reads zh-CN detail & image via ca.pem, installs via real pnpm, and rejects untrusted TLS', async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'dsh-pm-https-e2e-'))
    const certDir = join(tempRoot, 'certs')
    const dbPath = join(tempRoot, 'data', 'enterprise.sqlite')
    const marketDir = join(tempRoot, 'plugin-market')
    const profileDir = join(tempRoot, 'profile')
    const storeDir = join(tempRoot, 'pnpm-store')
    await mkdir(certDir, { recursive: true })
    await mkdir(profileDir, { recursive: true })

    const { caPem, serverCertPem, serverKeyPem } = createSelfSignedCaAndServerCert()
    caPemPath = join(certDir, 'ca.pem')
    const certFile = join(certDir, 'server.crt')
    const keyFile = join(certDir, 'server.key')
    await writeFile(caPemPath, caPem, 'utf8')
    await writeFile(certFile, serverCertPem, 'utf8')
    await writeFile(keyFile, serverKeyPem, 'utf8')

    const adminPassword = randomBytes(24).toString('base64url')
    {
      using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: adminPassword })
      db.exec("UPDATE users SET must_change_password = 0 WHERE username = 'admin'")
    }

    ctx = new Context()
    await ctx.plugin(Timer)
    await ctx.plugin(WebServer, {
      host: '127.0.0.1',
      port: 0,
      tls: { certFile, keyFile },
    })
    await ctx.plugin(EnterpriseServer, EnterpriseServer.Config({
      dbPath,
      bootstrapAdminUsername: 'admin',
      bootstrapAdminPassword: adminPassword,
      upstreamTimeoutMs: 30_000,
      maxJsonBodyBytes: 2_097_152,
      maxCsvBodyBytes: 10_485_760,
      cleanupIntervalMs: 3_600_000,
      hostedWeb: { enabled: false },
      pluginMarket: { enabled: true, dir: marketDir },
      clock: () => START,
    }))

    origin = ctx.webServer.getOrigin()
    expect(origin.startsWith('https://127.0.0.1:')).toBe(true)

    // Attach a read-only request recorder on the HTTPS server instance.
    const rawServer: unknown = Reflect.get(ctx.webServer, 'server')
    if (rawServer instanceof EventEmitter) {
      rawServer.on('request', (req: IncomingMessage) => {
        if (typeof req.url === 'string') recordedRequests.push(`${req.method ?? 'GET'} ${req.url}`)
      })
    }

    // Helper using node:https with explicit CA trust chain (never disables TLS verification).
    const httpsNode = await import('node:https')
    const caFetch = (url: string, init: RequestInit = {}): Promise<Response> => new Promise((resolve, reject) => {
      const target = new URL(url)
      const headers: Record<string, string> = {}
      if (init.headers !== undefined) {
        for (const [k, v] of new Headers(init.headers).entries()) headers[k] = v
      }
      const req = httpsNode.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: init.method ?? 'GET',
        headers,
        ca: caPem,
      }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
        res.on('end', () => {
          const responseHeaders = new Headers()
          for (const [key, value] of Object.entries(res.headers)) {
            if (typeof value === 'string') responseHeaders.set(key, value)
            else if (Array.isArray(value)) responseHeaders.set(key, value.join(', '))
          }
          resolve(new Response(Buffer.concat(chunks), {
            status: res.statusCode ?? 0,
            headers: responseHeaders,
          }))
        })
      })
      req.on('error', reject)
      if (typeof init.body === 'string' || init.body instanceof Uint8Array) req.write(init.body)
      req.end()
    })

    // Seed dependency + demo plugin via the real HTTPS admin upload API.
    const loginResp = await caFetch(origin + '/admin/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: adminPassword }),
    })
    expect(loginResp.status).toBe(200)
    const loginBody: unknown = await loginResp.json()
    assert(isRecord(loginBody) && typeof loginBody['accessToken'] === 'string')
    const adminHeaders = { authorization: 'Bearer ' + loginBody['accessToken'] }

    const depTgz = buildNpmTgz([
      {
        name: 'package/package.json',
        content: JSON.stringify({ name: 'intranet-tiny-dep', version: '1.0.0', main: 'index.js' }),
      },
      { name: 'package/index.js', content: 'export const tinyValue = 42\n' },
    ])
    const pluginTgz = buildNpmTgz([
      {
        name: 'package/package.json',
        content: JSON.stringify({
          name: '@intranet/demo-plugin',
          version: '1.0.0',
          description: 'Intranet HTTPS E2E plugin',
          main: 'index.js',
          dependencies: { 'intranet-tiny-dep': '1.0.0' },
          engines: { dsh: '>=0.2.1' },
        }),
      },
      { name: 'package/index.js', content: "export { tinyValue } from 'intranet-tiny-dep'\n" },
      { name: 'package/README.zh-CN.md', content: '# 内网演示插件中文说明\n\n![预览图](assets/preview.png)\n' },
      { name: 'package/README.md', content: '# Intranet Demo Plugin\n\n![preview](assets/preview.png)\n' },
      { name: 'package/assets/preview.png', content: PREVIEW_PNG },
    ])

    await uploadAndCommit(origin, caFetch, adminHeaders, 'dependency', 'intranet-tiny-dep-1.0.0.tgz', depTgz)
    await uploadAndCommit(origin, caFetch, adminHeaders, 'plugin', 'intranet-demo-plugin-1.0.0.tgz', pluginTgz, {
      titleZh: '内网演示插件',
      descriptionZh: '用于 HTTPS 与 pnpm 闭环验证的演示插件',
    })

    // --- Verification Point 1: Client PluginMarket auto-discovery + same-origin detail/image fetch via real NODE_EXTRA_CA_CERTS ---
    const probeScriptPath = join(tempRoot, 'plugin-market-probe.mjs')
    const probeScript = [
      "import { Context, Service } from '@deepseek-ai/cordis'",
      `import PluginMarket from ${JSON.stringify(pathToFileURL(PLUGIN_MARKET_ENTRY).href)}`,
      `const ORIGIN = ${JSON.stringify(origin)}`,
      `const CACHE_DIR = ${JSON.stringify(join(tempRoot, 'market-cache'))}`,
      'const requestedUrls = []',
      'const realFetch = globalThis.fetch',
      'globalThis.fetch = async (input, init) => {',
      '  const url = typeof input === "string" ? input : (input instanceof URL ? input.href : input.url)',
      '  requestedUrls.push(url)',
      '  if (!url.startsWith(ORIGIN + "/")) throw new Error("Unexpected external request: " + url)',
      '  return realFetch(input, init)',
      '}',
      'const ctx = new Context()',
      'class Manager extends Service {',
      '  constructor(inner) { super(inner, "pluginManager") }',
      '  listBundles() { return Promise.resolve([]) }',
      '  listVersionExemptions() { return { exemptions: {}, warnings: [] } }',
      '}',
      'await ctx.plugin(Manager)',
      'const routes = new Map()',
      'class Connection extends Service {',
      '  fetch = { register: (route) => { routes.set(route.path, route.fetch); return () => Promise.resolve(void routes.delete(route.path)) } }',
      '  constructor(inner) { super(inner, "connection") }',
      '}',
      'await ctx.plugin(Connection)',
      'ctx.provide("enterpriseConfig", { authBase: ORIGIN, gatewayBase: ORIGIN, clientKey: "e2e-key", models: [] })',
      'await ctx.plugin(PluginMarket, { indexes: [], detailCacheDir: CACHE_DIR })',
      'const indexes = ctx.pluginMarket.listIndexes()',
      'const indexUrl = ORIGIN + "/plugin-market/index.json"',
      'const searchResult = await ctx.pluginMarket.search(indexUrl, { sort: { kind: "index" }, offset: 0, limit: 20 })',
      'const detail = await ctx.pluginMarket.readEntryDetail(indexUrl, "@intranet/demo-plugin", "1.0.0", "zh-CN")',
      'if (detail.status !== "found") throw new Error("Expected detail status found, got " + detail.status)',
      'const detailFileHandler = routes.get("/api/plugin-market/detail-file")',
      'if (!detailFileHandler) throw new Error("Missing /api/plugin-market/detail-file route")',
      'const imageUrl = new URL("http://dsh.local/api/plugin-market/detail-file")',
      'imageUrl.searchParams.set("document", detail.document)',
      'imageUrl.searchParams.set("path", "assets/preview.png")',
      'const imageResp = await detailFileHandler(new Request(imageUrl))',
      'const imageBytes = Buffer.from(await imageResp.arrayBuffer())',
      'await ctx.fiber.dispose()',
      'console.log(JSON.stringify({ indexes: indexes.map(i => i.url), total: searchResult.total, names: searchResult.entries.map(e => e.name), detailStatus: detail.status, markdown: detail.markdown, imageStatus: imageResp.status, imageBase64: imageBytes.toString("base64"), requestedUrls }))',
    ].join('\n')
    await writeFile(probeScriptPath, probeScript, 'utf8')

    const probeResult = await execa(process.execPath, ['--import', import.meta.resolve('tsx/esm'), probeScriptPath], {
      cwd: tempRoot,
      env: {
        ...process.env,
        NODE_EXTRA_CA_CERTS: caPemPath,
        TSX_TSCONFIG_PATH: REPO_TSCONFIG,
      },
      reject: false,
      timeout: 30_000,
    })
    if (probeResult.exitCode !== 0) {
      throw new Error(`PluginMarket CA probe failed (exit ${String(probeResult.exitCode)}): ${probeResult.stderr}\n${probeResult.stdout}`)
    }
    const probeJson: unknown = JSON.parse(probeResult.stdout.trim().split(/\r?\n/u).at(-1) ?? '{}')
    assert(isRecord(probeJson))
    expect(probeJson['indexes']).toContain(origin + '/plugin-market/index.json')
    expect(probeJson['names']).toContain('@intranet/demo-plugin')
    expect(probeJson['detailStatus']).toBe('found')
    expect(String(probeJson['markdown'])).toContain('内网演示插件中文说明')
    expect(probeJson['imageStatus']).toBe(200)
    expect(Buffer.from(String(probeJson['imageBase64']), 'base64')).toEqual(PREVIEW_PNG)
    assert(Array.isArray(probeJson['requestedUrls']))
    expect(probeJson['requestedUrls'].length).toBeGreaterThanOrEqual(3)
    for (const url of probeJson['requestedUrls']) {
      expect(String(url).startsWith(origin + '/')).toBe(true)
    }

    // --- Verification Point 2: Real pnpm child process trusts ca.pem and installs plugin + transitive dependency ---
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      name: 'e2e-profile',
      private: true,
      dependencies: {},
    }, null, 2) + '\n', 'utf8')
    const cacheDir = join(tempRoot, 'pnpm-cache')
    await writeFile(join(profileDir, 'pnpm-workspace.yaml'), `packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\nstoreDir: ${JSON.stringify(storeDir)}\ncacheDir: ${JSON.stringify(cacheDir)}\n`, 'utf8')

    recordedRequests.length = 0
    const installResult = await runProfilePnpm(
      { profile: 'e2e', home: tempRoot, dir: profileDir, installAnchor: join(profileDir, 'package.json'), cwd: profileDir },
      ['add', '@intranet/demo-plugin@1.0.0', `--registry=${origin}/npm/`],
      {
        execution: 'service',
        outputBytes: 64 * 1024,
        env: {
          NODE_EXTRA_CA_CERTS: caPemPath,
          npm_config_store_dir: storeDir,
          npm_config_cache_dir: cacheDir,
          XDG_CACHE_HOME: cacheDir,
          npm_config_update_notifier: 'false',
        },
        activateNewBundles: false,
      },
    )
    expect(installResult.exitCode, installResult.output).toBe(0)

    const pluginManifestPath = join(profileDir, 'node_modules', '@intranet', 'demo-plugin', 'package.json')
    const installedPluginManifest = JSON.parse(await readFile(pluginManifestPath, 'utf8')) as Record<string, unknown>
    const depManifestPath = createRequire(realpathSync(pluginManifestPath)).resolve('intranet-tiny-dep/package.json')
    const installedDepManifest = JSON.parse(await readFile(depManifestPath, 'utf8')) as Record<string, unknown>
    expect(installedPluginManifest['name']).toBe('@intranet/demo-plugin')
    expect(installedPluginManifest['version']).toBe('1.0.0')
    expect(installedDepManifest['name']).toBe('intranet-tiny-dep')
    expect(installedDepManifest['version']).toBe('1.0.0')

    // Confirm real HTTPS /npm/ packument and tarball downloads reached the server.
    expect(recordedRequests.some(line => line.includes('/npm/') && line.includes('demo-plugin'))).toBe(true)
    expect(recordedRequests.some(line => line.includes('/-/') && line.includes('.tgz'))).toBe(true)

    // --- Negative security assertion: without ca.pem, TLS verification must fail with non-zero exit ---
    const untrustedView = await viewProfilePackage(profileDir, '@intranet/demo-plugin', {
      registry: origin + '/npm/',
      fields: ['version'],
      timeoutMs: 20_000,
      env: {
        npm_config_update_notifier: 'false',
      },
    })
    expect(untrustedView.exitCode).not.toBe(0)
    expect(untrustedView.stderr + '\n' + untrustedView.stdout)
      .toMatch(/self[- ]signed|unable to verify|DEPTH_ZERO_SELF_SIGNED_CERT|CERT_|SSL|TLS|certificate/iu)
  }, 90_000)

  it('completes cross-restart self-signed HTTPS ca.pem silent check, argless listVersions, real pnpm hot upgrade, and zeroing', async () => {
    const localRequests: string[] = []
    const localTempRoot = await mkdtemp(join(tmpdir(), 'dsh-pm-https-restart-'))
    const certDir = join(localTempRoot, 'certs')
    const dbPath = join(localTempRoot, 'data', 'enterprise.sqlite')
    const marketDir = join(localTempRoot, 'plugin-market')
    const profileDir = join(localTempRoot, 'profiles', 'e2e')
    const coreDir = join(profileDir, 'node_modules', 'core')
    const storeDir = join(localTempRoot, 'pnpm-store')
    const cacheDir = join(localTempRoot, 'pnpm-cache')
    const marketCacheDir = join(localTempRoot, 'market-cache')
    const installAnchor = join(localTempRoot, 'package.json')
    const overlayPath = join(localTempRoot, 'overlay.patch.yml')
    let localCtx: Context | undefined

    try {
      await Promise.all([
        mkdir(certDir, { recursive: true }),
        mkdir(coreDir, { recursive: true }),
        mkdir(storeDir, { recursive: true }),
        mkdir(cacheDir, { recursive: true }),
        mkdir(marketCacheDir, { recursive: true }),
      ])

      const { caPem, serverCertPem, serverKeyPem } = createSelfSignedCaAndServerCert()
      const localCaPemPath = join(certDir, 'ca.pem')
      const certFile = join(certDir, 'server.crt')
      const keyFile = join(certDir, 'server.key')
      await Promise.all([
        writeFile(localCaPemPath, caPem, 'utf8'),
        writeFile(certFile, serverCertPem, 'utf8'),
        writeFile(keyFile, serverKeyPem, 'utf8'),
      ])

      const adminPassword = randomBytes(24).toString('base64url')
      {
        using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: adminPassword })
        db.exec("UPDATE users SET must_change_password = 0 WHERE username = 'admin'")
      }

      localCtx = new Context()
      await localCtx.plugin(Timer)
      await localCtx.plugin(WebServer, {
        host: '127.0.0.1',
        port: 0,
        tls: { certFile, keyFile },
      })
      await localCtx.plugin(EnterpriseServer, EnterpriseServer.Config({
        dbPath,
        bootstrapAdminUsername: 'admin',
        bootstrapAdminPassword: adminPassword,
        upstreamTimeoutMs: 30_000,
        maxJsonBodyBytes: 2_097_152,
        maxCsvBodyBytes: 10_485_760,
        cleanupIntervalMs: 3_600_000,
        hostedWeb: { enabled: false },
        pluginMarket: { enabled: true, dir: marketDir },
        clock: () => START,
      }))

      const localOrigin = localCtx.webServer.getOrigin()
      const expectedEnterpriseRegistry = localOrigin + '/npm/'
      expect(localOrigin.startsWith('https://127.0.0.1:')).toBe(true)

      const rawServer: unknown = Reflect.get(localCtx.webServer, 'server')
      if (rawServer instanceof EventEmitter) {
        rawServer.on('request', (req: IncomingMessage) => {
          if (typeof req.url === 'string') localRequests.push(`${req.method ?? 'GET'} ${req.url}`)
        })
      }

      const caFetch = await createStrictCaFetch(caPem)
      const loginResp = await caFetch(localOrigin + '/admin/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: adminPassword }),
      })
      expect(loginResp.status).toBe(200)
      const loginBody: unknown = await loginResp.json()
      assert(isRecord(loginBody) && typeof loginBody['accessToken'] === 'string')
      const adminHeaders = { authorization: 'Bearer ' + loginBody['accessToken'] }

      // Prepare an isolated profile initialized with a minimal core bundle and isolated pnpm store/cache.
      await Promise.all([
        writeFile(installAnchor, JSON.stringify({ name: 'e2e-installation', private: true, dependencies: {} }, null, 2) + '\n', 'utf8'),
        writeFile(join(coreDir, 'package.json'), JSON.stringify({ name: 'core', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }, null, 2) + '\n', 'utf8'),
        writeFile(join(coreDir, 'cordis.patch.yml'), '[]\n', 'utf8'),
        writeFile(join(profileDir, 'package.json'), JSON.stringify({
          name: 'e2e-restart-profile',
          private: true,
          dependencies: {},
          dsh: { profile: { bundles: ['core'] } },
        }, null, 2) + '\n', 'utf8'),
        writeFile(join(profileDir, 'cordis.yml'), '[]\n', 'utf8'),
        writeFile(join(profileDir, 'cordis.patch.yml'), '[]\n', 'utf8'),
        writeFile(overlayPath, '[]\n', 'utf8'),
        writeFile(
          join(profileDir, 'pnpm-workspace.yaml'),
          `packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\nstoreDir: ${JSON.stringify(storeDir)}\ncacheDir: ${JSON.stringify(cacheDir)}\n`,
          'utf8',
        ),
      ])

      const assertNoExternalUrls = (probe: Record<string, unknown>): void => {
        const urls = probe['requestedUrls']
        assert(Array.isArray(urls))
        for (const url of urls) {
          expect(String(url).startsWith(localOrigin + '/')).toBe(true)
        }
      }

      const installedManifestPath = join(profileDir, 'node_modules', '@intranet', 'upgrade-demo', 'package.json')
      const readInstalledVersion = async (): Promise<string> => {
        const parsed: unknown = JSON.parse(await readFile(installedManifestPath, 'utf8'))
        assert(isRecord(parsed) && typeof parsed['version'] === 'string')
        return parsed['version']
      }

      // Step 1: Upload v1.0.0 and install through child process A with zero explicit registry config.
      await uploadAndCommit(localOrigin, caFetch, adminHeaders, 'plugin', 'intranet-upgrade-demo-1.0.0.tgz', buildUpgradeDemoTgz('1.0.0'), {
        titleZh: '升级演示插件',
        descriptionZh: '用于跨重启 HTTPS 热升级验证的演示插件',
      })

      const step1Probe = await runRestartLifecycleProbe({
        scriptPath: join(localTempRoot, 'probe-step1-install.mjs'),
        origin: localOrigin,
        caPemPath: localCaPemPath,
        profileDir,
        installAnchor,
        homeDir: localTempRoot,
        overlayPath,
        storeDir,
        cacheDir,
        marketCacheDir,
        mode: 'install',
      })
      assertNoExternalUrls(step1Probe)
      const registries = step1Probe['registries']
      assert(isRecord(registries))
      expect(registries['registry']).toBe(expectedEnterpriseRegistry)
      expect(registries['fallbackRegistries']).toEqual([])

      const installResult = step1Probe['installResult']
      assert(isRecord(installResult))
      expect(installResult['application']).not.toBe('failed')
      expect(installResult['application']).not.toBe('cancelled')
      expect(installResult['registries']).toEqual([expectedEnterpriseRegistry])
      expect(await readInstalledVersion()).toBe('1.0.0')

      // Step 2 is completed: child process A disposed PluginManager/PluginMarket and exited, clearing `installedFrom`.
      // Step 3: Upload and publish v1.1.0 from the admin API.
      await uploadAndCommit(localOrigin, caFetch, adminHeaders, 'plugin', 'intranet-upgrade-demo-1.1.0.tgz', buildUpgradeDemoTgz('1.1.0'), {
        titleZh: '升级演示插件',
        descriptionZh: '用于跨重启 HTTPS 热升级验证的演示插件',
      })

      // Step 4: Brand-new child process B checks silently, lists versions without registry arg, and hot-upgrades to 1.1.0.
      const step4Probe = await runRestartLifecycleProbe({
        scriptPath: join(localTempRoot, 'probe-step4-upgrade.mjs'),
        origin: localOrigin,
        caPemPath: localCaPemPath,
        profileDir,
        installAnchor,
        homeDir: localTempRoot,
        overlayPath,
        storeDir,
        cacheDir,
        marketCacheDir,
        mode: 'check-and-argless-upgrade',
      })
      assertNoExternalUrls(step4Probe)

      const updates = step4Probe['updates']
      assert(Array.isArray(updates))
      expect(updates).toHaveLength(1)
      expect(updates[0]).toMatchObject({
        packageName: '@intranet/upgrade-demo',
        installedVersion: '1.0.0',
        targetVersion: '1.1.0',
        registry: expectedEnterpriseRegistry,
      })

      const versionList = step4Probe['versionList']
      assert(isRecord(versionList))
      expect(versionList['status']).toBe('listed')
      expect(versionList['registry']).toBe(expectedEnterpriseRegistry)
      const listedVersions = versionList['versions']
      assert(Array.isArray(listedVersions))
      expect(listedVersions.some(item => isRecord(item) && item['version'] === '1.1.0')).toBe(true)

      const updateTo110 = step4Probe['updateResult']
      assert(isRecord(updateTo110))
      const update110Outcome = updateTo110['result']
      assert(isRecord(update110Outcome))
      expect(update110Outcome['application']).not.toBe('failed')
      expect(update110Outcome['application']).not.toBe('cancelled')
      expect(await readInstalledVersion()).toBe('1.1.0')

      // Publish v1.2.0 and verify explicit enterprise registry hot upgrade + silent check returning [].
      await uploadAndCommit(localOrigin, caFetch, adminHeaders, 'plugin', 'intranet-upgrade-demo-1.2.0.tgz', buildUpgradeDemoTgz('1.2.0'), {
        titleZh: '升级演示插件',
        descriptionZh: '用于跨重启 HTTPS 热升级验证的演示插件',
      })

      const step4bProbe = await runRestartLifecycleProbe({
        scriptPath: join(localTempRoot, 'probe-step4b-upgrade-120.mjs'),
        origin: localOrigin,
        caPemPath: localCaPemPath,
        profileDir,
        installAnchor,
        homeDir: localTempRoot,
        overlayPath,
        storeDir,
        cacheDir,
        marketCacheDir,
        mode: 'explicit-upgrade-and-zero',
      })
      assertNoExternalUrls(step4bProbe)

      const updateTo120 = step4bProbe['updateResult']
      assert(isRecord(updateTo120))
      const update120Outcome = updateTo120['result']
      assert(isRecord(update120Outcome))
      expect(update120Outcome['application']).not.toBe('failed')
      expect(update120Outcome['application']).not.toBe('cancelled')
      expect(await readInstalledVersion()).toBe('1.2.0')
      expect(step4bProbe['remainingUpdates']).toEqual([])

      // Confirm real HTTPS packument and tarball downloads reached the intranet server.
      expect(localRequests.some(line => /\/npm\/@intranet(?:%2f|\/)upgrade-demo(?:$|\?|\s)/iu.test(line))).toBe(true)
      expect(localRequests.some(line => line.includes('/-/') && line.includes('upgrade-demo') && line.includes('.tgz'))).toBe(true)
    } finally {
      try {
        await localCtx?.fiber.dispose()
      } finally {
        await rm(localTempRoot, { recursive: true, force: true })
      }
    }
  }, 180_000)
})
