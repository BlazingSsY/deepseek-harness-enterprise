/** Boot the materialized target runtime without access to a user's Harness profile. */

import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { readPrimaryRuntime, workspaceDependencyPaths } from '../../../packages/skill/tool-workspace-dependencies/src/index.ts'
import { DesktopHostProcess } from '../src/host-process.ts'
import { createPluginProfile } from '../src/project-manager.ts'
import type { DesktopRuntimeDescriptor } from '../src/runtime-tree.ts'

const OFFICE_SKILLS = ['office']

interface PackedPluginTarball {
  readonly manifest: Record<string, unknown>
  readonly version: string
  readonly tarball: Buffer
  readonly shasum: string
  readonly integrity: string
}

interface EnterpriseRegistryFixture {
  readonly origin: string
  readonly caPem: string
  readonly metadataRequests: () => number
  readonly tarballRequests: () => number
  close(): Promise<void>
}

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length])
  const bytes: number[] = []
  let remaining = length
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff)
    remaining >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content])
}

function derSequence(items: readonly Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items))
}

function derSet(items: readonly Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items))
}

function derInteger(bytes: Buffer): Buffer {
  let start = 0
  while (start < bytes.length - 1 && bytes[start] === 0) start++
  const trimmed = bytes.subarray(start)
  const needsZero = (trimmed[0] ?? 0) >= 0x80
  return derTag(0x02, needsZero ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed)
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]))
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes)
}

function derOid(dotted: string): Buffer {
  const parts = dotted.split('.').map(segment => Number(segment))
  const out: number[] = [(parts[0] ?? 0) * 40 + (parts[1] ?? 0)]
  for (const part of parts.slice(2)) {
    const encoded: number[] = [part & 0x7f]
    let value = part >>> 7
    while (value > 0) {
      encoded.unshift((value & 0x7f) | 0x80)
      value >>>= 7
    }
    out.push(...encoded)
  }
  return derTag(0x06, Buffer.from(out))
}

function derUtcTime(date: Date): Buffer {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const year = String(date.getUTCFullYear() % 100).padStart(2, '0')
  const formatted = `${year}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`
    + `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  return derTag(0x17, Buffer.from(formatted, 'ascii'))
}

function derToPem(label: string, der: Buffer): string {
  const base64 = der.toString('base64')
  const lines: string[] = []
  for (let offset = 0; offset < base64.length; offset += 64) {
    lines.push(base64.slice(offset, offset + 64))
  }
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}

/** Generate a disposable self-signed TLS certificate for 127.0.0.1 / localhost using only Node built-ins. */
function createLoopbackTlsCredentials(): { readonly keyPem: string; readonly certPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' })
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const serial = randomBytes(16)
  serial[0] = (serial[0]! & 0x7f) | 0x01
  const sha256WithRsa = derSequence([derOid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00])])
  const name = derSequence([
    derSet([derSequence([derOid('2.5.4.3'), derTag(0x0c, Buffer.from('localhost', 'utf8'))])]),
  ])
  const now = Date.now()
  const notBefore = new Date(now - 5 * 60 * 1000)
  const notAfter = new Date(now + 7 * 24 * 60 * 60 * 1000)
  const basicConstraints = derSequence([
    derOid('2.5.29.19'),
    Buffer.from([0x01, 0x01, 0xff]),
    derOctetString(derSequence([Buffer.from([0x01, 0x01, 0xff])])),
  ])
  const keyUsage = derSequence([
    derOid('2.5.29.15'),
    Buffer.from([0x01, 0x01, 0xff]),
    derOctetString(derBitString(Buffer.from([0xa4]), 2)),
  ])
  const extKeyUsage = derSequence([
    derOid('2.5.29.37'),
    derOctetString(derSequence([derOid('1.3.6.1.5.5.7.3.1')])),
  ])
  const subjectAltName = derSequence([
    derOid('2.5.29.17'),
    derOctetString(derSequence([
      derTag(0x82, Buffer.from('localhost', 'ascii')),
      derTag(0x87, Buffer.from([127, 0, 0, 1])),
      derTag(0x87, Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])),
    ])),
  ])
  const tbsCertificate = derSequence([
    derTag(0xa0, derInteger(Buffer.from([2]))),
    derInteger(serial),
    sha256WithRsa,
    name,
    derSequence([derUtcTime(notBefore), derUtcTime(notAfter)]),
    name,
    spkiDer,
    derTag(0xa3, derSequence([basicConstraints, keyUsage, extKeyUsage, subjectAltName])),
  ])
  const signature = sign('sha256', tbsCertificate, privateKey)
  const certDer = derSequence([tbsCertificate, sha256WithRsa, derBitString(signature, 0)])
  const certPem = derToPem('CERTIFICATE', certDer)
  const parsed = new X509Certificate(certPem)
  if (parsed.checkIP('127.0.0.1') !== '127.0.0.1') {
    throw new Error('desktop runtime: generated smoke TLS certificate does not cover 127.0.0.1')
  }
  return { keyPem, certPem }
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  const octal = value.toString(8).padStart(length - 1, '0')
  buffer.write(`${octal}\0`, offset, length, 'ascii')
}

function buildTarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, 100, 'utf8')
  writeOctal(header, 100, 8, 0o644)
  writeOctal(header, 108, 8, 0)
  writeOctal(header, 116, 8, 0)
  writeOctal(header, 124, 12, size)
  writeOctal(header, 136, 12, Math.floor(Date.now() / 1000))
  header.fill(0x20, 148, 156)
  header[156] = 0x30
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let checksum = 0
  for (let index = 0; index < 512; index++) checksum += header[index]!
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function packPluginTarball(directory: string): PackedPluginTarball {
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as Record<string, unknown>
  const version = typeof manifest.version === 'string' ? manifest.version : '1.0.0'
  const entries = readdirSync(directory).sort()
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const body = readFileSync(join(directory, entry))
    chunks.push(buildTarHeader(`package/${entry}`, body.length), body)
    const remainder = body.length % 512
    if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder, 0))
  }
  chunks.push(Buffer.alloc(1024, 0))
  const tarball = gzipSync(Buffer.concat(chunks))
  const shasum = createHash('sha1').update(tarball).digest('hex')
  const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
  return { manifest, version, tarball, shasum, integrity }
}

function assertValidEmbeddedEnterpriseConfig(configPath: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch (error) {
    throw new Error(`desktop runtime: invalid enterprise configuration JSON at ${configPath}`, { cause: error })
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`desktop runtime: enterprise configuration at ${configPath} must be a JSON object`)
  }
  const row = parsed as Record<string, unknown>
  if (row.schema !== 1) {
    throw new Error(`desktop runtime: enterprise configuration at ${configPath} has invalid schema`)
  }
  for (const field of ['authBase', 'gatewayBase'] as const) {
    const value = row[field]
    if (typeof value !== 'string' || !/^https:\/\/[^/@?#\\\s]+(?:\/[^?#\\\s]*)?$/iu.test(value) || !URL.canParse(value)) {
      throw new Error(`desktop runtime: enterprise configuration at ${configPath} has invalid ${field}`)
    }
  }
  if (typeof row.clientKey !== 'string' || row.clientKey.trim() === '') {
    throw new Error(`desktop runtime: enterprise configuration at ${configPath} has missing clientKey`)
  }
}

async function startEnterpriseRegistryFixture(
  packageName: string,
  packed: PackedPluginTarball,
): Promise<EnterpriseRegistryFixture> {
  const { keyPem, certPem } = createLoopbackTlsCredentials()
  const tarballPath = `/npm/${packageName}/-/${packageName}-${packed.version}.tgz`
  const encodedName = encodeURIComponent(packageName)
  let origin = ''
  let metadataRequests = 0
  let tarballRequests = 0
  const server = createHttpsServer({ key: keyPem, cert: certPem }, (request, response) => {
    request.resume()
    const pathname = (request.url ?? '').split('?')[0] ?? ''
    if (request.method === 'GET' && pathname === '/auth/companies') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ companies: [{ id: 'co-desktop-smoke', name: 'Smoke Corp' }] }))
      return
    }
    if (request.method === 'GET' && pathname === '/auth/notifications') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ notifications: [] }))
      return
    }
    if (request.method === 'GET' && pathname === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ object: 'list', data: [] }))
      return
    }
    if (
      (request.method === 'GET' || request.method === 'HEAD')
      && (pathname === `/npm/${packageName}` || pathname === `/npm/${encodedName}`)
    ) {
      metadataRequests++
      const body = JSON.stringify({
        name: packageName,
        'dist-tags': { latest: packed.version },
        versions: {
          [packed.version]: {
            ...packed.manifest,
            dist: {
              tarball: `${origin}${tarballPath}`,
              shasum: packed.shasum,
              integrity: packed.integrity,
            },
          },
        },
      })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(request.method === 'HEAD' ? undefined : body)
      return
    }
    if ((request.method === 'GET' || request.method === 'HEAD') && pathname === tarballPath) {
      tarballRequests++
      response.writeHead(200, { 'content-type': 'application/octet-stream' })
      response.end(request.method === 'HEAD' ? undefined : packed.tarball)
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('desktop runtime: local enterprise smoke registry did not listen')
  }
  origin = `https://127.0.0.1:${String(address.port)}`
  return {
    origin,
    caPem: certPem,
    metadataRequests: () => metadataRequests,
    tarballRequests: () => tarballRequests,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error)
        else resolve()
      })
      server.closeAllConnections()
    }),
  }
}

/**
 * Require the bundled `office` skill to be listed and loaded with a nonempty body.
 * @param results - Host probe results; `bytes` is the loaded body length, 0 when unlisted or not loaded.
 * @throws Error listing every result when the bundled `office` skill is missing or empty.
 */
export function assertOfficeSkillsLoadable(results: ReadonlyArray<{ readonly name: string; readonly bytes: number }>): void {
  if (!OFFICE_SKILLS.every(name => results.some(skill => skill.name === name && skill.bytes > 0))) {
    throw new Error(`desktop runtime: packaged Office skills are not loadable: ${JSON.stringify(results)}`)
  }
}

/**
 * Check CLI package operations, Host startup, its frontend, external plugins, packaged Office skill loading,
 * and real Office rendering, conversion, and recalculation.
 * @param root - Materialized dsh resources.
 * @param node - Prepared target Electron executable.
 * @param runtime - Verified resource descriptor.
 * @param environment - Credential-scrubbed build environment and private native cache.
 * @param resourcesRuntime - Bundled interpreters outside the application archive.
 * @returns Resolves after checks and teardown; rejects on a check or teardown failure.
 */
export async function smokeDesktopRuntime(
  root: string, node: string, runtime: DesktopRuntimeDescriptor, environment: NodeJS.ProcessEnv, resourcesRuntime: string,
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-smoke-'))
  const profile = join(home, 'profiles', 'desktop')
  const embeddedEnterprisePath = join(resourcesRuntime, 'enterprise', 'enterprise.json')
  const embeddedPolicyPath = join(resourcesRuntime, 'enterprise', 'policy.yml')
  const enterpriseEmbedded = existsSync(embeddedEnterprisePath)
  const includeEnterpriseEnv = runtime.platform === 'linux' || enterpriseEmbedded
  const includePolicyEnv = runtime.platform === 'linux' || existsSync(embeddedPolicyPath)
  const hostEnvironment: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(environment).filter(([name]) => !/^(?:npm|pnpm|corepack)_/iu.test(name))),
    ...(includeEnterpriseEnv ? {
      DSH_DESKTOP_ENTERPRISE_CONFIG: embeddedEnterprisePath,
      DSH_ENTERPRISE_DEPLOY_PATH: join(home, 'deploy.yml'),
    } : {}),
    ...(includePolicyEnv ? {
      DSH_DESKTOP_SYSTEM_POLICY: embeddedPolicyPath,
      DSH_SYSTEM_POLICY_OVERRIDE: join(home, 'policy.yml'),
    } : {}),
    DSH_HOME: home, HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_STATE_HOME: home,
    APPDATA: home, LOCALAPPDATA: home,
    npm_config_userconfig: join(home, 'npmrc'), npm_config_globalconfig: join(home, 'npmrc'),
    npm_config_store_dir: join(home, 'store'), npm_config_enable_global_virtual_store: 'false',
  }
  const host = new DesktopHostProcess(node, root, profile, {
    environment: hostEnvironment, primaryRuntime: join(resourcesRuntime, 'primary-runtime'),
    packageManager: { pnpm: join(resourcesRuntime, 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'), nodeBin: join(resourcesRuntime, 'bin') },
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let enterpriseRegistry: EnterpriseRegistryFixture | undefined
  try {
    if (enterpriseEmbedded) assertValidEmbeddedEnterpriseConfig(embeddedEnterprisePath)
    writeFileSync(join(home, 'npmrc'), '')
    createPluginProfile(profile)
    const pluginName = 'desktop-runtime-smoke-plugin'
    const plugin = join(home, pluginName)
    mkdirSync(plugin, { recursive: true })
    const installedName = 'desktop-installed-smoke-plugin'
    const installedPlugin = join(home, installedName)
    mkdirSync(installedPlugin)
    writeFileSync(join(installedPlugin, 'package.json'), JSON.stringify({
      name: installedName, version: '1.0.0', type: 'module', exports: './index.js', dsh: { bundle: { patch: './bundle.yml' } },
    }))
    writeFileSync(join(installedPlugin, 'index.js'), `
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/desktop-smoke-installed',
    handler(_request, response) { response.end('installed plugin ready') } }))
}
`)
    writeFileSync(join(installedPlugin, 'bundle.yml'), `- insert:\n    - id: ${installedName}\n      name: ${installedName}\n      inject: [webServer]\n`)
    appendFileSync(join(profile, 'pnpm-workspace.yaml'), 'offline: true\nupdateNotifier: false\n')
    const cli = join(root, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
    const runCli = (args: string[]) => promisify(execFile)(node,
      ['--expose-internals', cli, 'plugin', '--profile', 'desktop', ...args],
      { cwd: home, env: { ...hostEnvironment, ELECTRON_RUN_AS_NODE: '1' }, timeout: 120_000, windowsHide: true })
    await runCli(['add', `file:${installedPlugin}`, '--offline', '--ignore-scripts'])
    const installedEntry = join(profile, 'node_modules', installedName, 'index.js')
    if (readFileSync(installedEntry, 'utf8') !== readFileSync(join(installedPlugin, 'index.js'), 'utf8')) {
      throw new Error('desktop runtime: CLI did not install the local plugin')
    }
    await runCli(['remove', installedName])
    if (existsSync(installedEntry)) throw new Error('desktop runtime: CLI did not remove the local plugin')
    console.log('desktop runtime: CLI offline plugin installation and removal passed')
    if (enterpriseEmbedded) {
      const workspaceYamlPath = join(profile, 'pnpm-workspace.yaml')
      const cleanedWorkspaceYaml = readFileSync(workspaceYamlPath, 'utf8').replace(/^offline:\s*true\r?\n?/gmu, '')
      writeFileSync(
        workspaceYamlPath,
        cleanedWorkspaceYaml.includes('updateNotifier:') ? cleanedWorkspaceYaml : `${cleanedWorkspaceYaml}updateNotifier: false\n`,
      )
      const packed = packPluginTarball(installedPlugin)
      enterpriseRegistry = await startEnterpriseRegistryFixture(installedName, packed)
      const caPath = join(home, 'smoke-enterprise-ca.pem')
      writeFileSync(caPath, enterpriseRegistry.caPem, { mode: 0o600 })
      writeFileSync(
        join(home, 'deploy.yml'),
        `authBase: ${enterpriseRegistry.origin}/auth\ngatewayBase: ${enterpriseRegistry.origin}/v1\n`,
        { mode: 0o600 },
      )
      hostEnvironment.NODE_EXTRA_CA_CERTS = caPath
      hostEnvironment.SSL_CERT_FILE = caPath
      hostEnvironment.npm_config_cafile = caPath
    }
    const primary = join(resourcesRuntime, 'primary-runtime')
    const dependencies = workspaceDependencyPaths(primary, await readPrimaryRuntime(primary))
    await promisify(execFile)(dependencies.python, ['-I', '-B',
      fileURLToPath(new URL('../tests/fixtures/office-conversion-inputs.py', import.meta.url)), home],
    { env: environment, timeout: 120_000, windowsHide: true })
    const inputs = ['docx', 'xlsx', 'pptx'].map(extension => ({ extension,
      bytes: readFileSync(join(home, `input.${extension}`)).toString('base64') }))
    const cordis = runtime.sharedPackages.find(entry => entry.name === '@deepseek-ai/cordis')
    if (cordis === undefined) throw new Error('desktop runtime: missing shared Cordis package')
    writeFileSync(join(plugin, 'package.json'), JSON.stringify({
      name: pluginName, version: '1.0.0', type: 'module', exports: './index.js',
      peerDependencies: { '@deepseek-ai/cordis': cordis.version }, dsh: { bundle: { patch: './bundle.yml' } },
    }))
    const enterpriseRefusalRoute = enterpriseEmbedded ? `
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/desktop-smoke-install-refuse',
    async handler(_request, response) {
      try {
        response.end(JSON.stringify(await ctx.pluginManager.installBundle(${JSON.stringify(installedPlugin)}, { enabled: true })))
      } catch (error) {
        response.statusCode = 500
        response.end(inspect(error, { depth: 5 }))
      }
    } }))` : ''
    const installCall = enterpriseEmbedded
      ? `await ctx.pluginManager.installBundle(${JSON.stringify(installedName)}, { enabled: true })`
      : `await ctx.pluginManager.installBundle(${JSON.stringify(installedPlugin)})`
    writeFileSync(join(plugin, 'index.js'), `
import { Context } from '@deepseek-ai/cordis'
import { inspect } from 'node:util'
import { readFile } from 'node:fs/promises'
export function apply(ctx) {
  if (!(ctx instanceof Context)) throw new Error('desktop runtime: external plugin loaded another Cordis instance')
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/desktop-smoke',
    handler(_request, response) { response.end('plugin route ready') } }))${enterpriseRefusalRoute}
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/desktop-smoke-install',
    async handler(_request, response) {
      try {
        response.end(JSON.stringify(${installCall}))
      } catch (error) {
        response.statusCode = 500
        response.end(inspect(error, { depth: 5 }))
      }
    } }))
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/desktop-smoke-skills',
    async handler(_request, response) {
      try {
        const names = ${JSON.stringify(OFFICE_SKILLS)}
        const listed = new Set((await ctx.skills.list()).map(skill => skill.name))
        const loaded = await Promise.all(names.map(async name => {
          const skill = listed.has(name) ? await ctx.skills.get(name) : undefined
          return { name, bytes: skill?.content.length ?? 0 }
        }))
        response.end(JSON.stringify(loaded))
      } catch (error) {
        response.statusCode = 500
        response.end(inspect(error, { depth: 5 }))
      }
    } }))
  for (const input of ${JSON.stringify(inputs)}) {
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/desktop-smoke-office/' + input.extension,
      async handler(_request, response) {
        try {
          const bytes = Buffer.from(input.bytes, 'base64')
          const result = await ctx.officeKit.convert({ extension: input.extension, priority: 'foreground',
            source: { key: 'desktop-smoke-' + input.extension, version: 'fixture', bytes: bytes.length,
              async read() { return { bytes, version: 'fixture' } } } })
          response.end(Buffer.from(result.pdf))
        } catch (error) {
          response.statusCode = 500
          response.end(inspect(error, { depth: 5 }))
        }
      } }))
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/desktop-smoke-office-operations/' + input.extension,
      async handler(_request, response) {
        try {
          const bytes = Buffer.from(input.bytes, 'base64')
          const source = (operation) => ({ key: 'desktop-smoke-' + operation + '-' + input.extension, version: 'fixture', bytes: bytes.length,
            async read() { return { bytes, version: 'fixture' } } })
          const rendered = await ctx.officeKit.renderImages({ extension: input.extension, source: source('images'),
            maxImages: 4, maxPixels: 16777216, maxDimension: 8192, maxBytes: 64 * 1024 * 1024 })
          const format = { docx: 'odt', xlsx: 'ods', pptx: 'odp' }[input.extension]
          const converted = await ctx.officeKit.convertTo({ extension: input.extension, format,
            source: source('convert'), output: { owner: 'desktop-smoke', name: 'converted.' + format } })
          const recalculated = input.extension === 'xlsx'
            ? await ctx.officeKit.recalculate({ extension: 'xlsx', format: 'xlsx', source: source('recalculate'),
              output: { owner: 'desktop-smoke', name: 'recalculated.xlsx' } })
            : undefined
          response.end(JSON.stringify({
            images: rendered.images.map(image => Buffer.from(image.png.subarray(0, 8)).toString('hex')),
            converted: (await readFile(converted.path)).subarray(0, 4).toString('hex'),
            recalculated: recalculated === undefined ? null : (await readFile(recalculated.path)).subarray(0, 4).toString('hex'),
          }))
        } catch (error) {
          response.statusCode = 500
          response.end(inspect(error, { depth: 5 }))
        }
      } }))
  }
}
`)
    writeFileSync(join(plugin, 'bundle.yml'), '- insert:\n    - id: desktop-runtime-smoke-plugin\n      name: desktop-runtime-smoke-plugin\n      inject: [webServer, officeKit, pluginManager, skills]\n')
    cpSync(plugin, join(profile, 'node_modules', pluginName), { recursive: true })
    const manifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      dsh: { profile: { bundles: string[] } }
    }
    manifest.dependencies = { ...manifest.dependencies, [pluginName]: `file:${plugin}` }
    manifest.dsh.profile.bundles.push(pluginName)
    writeFileSync(join(profile, 'package.json'), JSON.stringify(manifest))
    writeFileSync(join(profile, 'cordis.patch.yml'), '- id: webserver\n  config:\n    host: 127.0.0.1\n    port: 0\n')
    const ready = await Promise.race([host.start(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new Error('desktop runtime: Host readiness exceeded 120 seconds')) }, 120_000)
    })])
    clearTimeout(timer)
    const cookie = ready.authenticationCookie
    const response = await fetch(new URL('/', ready.url), { headers: { cookie } })
    if (response.status !== 200 || !(await response.text()).includes('<html')) {
      throw new Error('desktop runtime: packaged frontend smoke failed')
    }
    const pluginResponse = await fetch(new URL('/desktop-smoke', ready.url), { headers: { cookie } })
    if (await pluginResponse.text() !== 'plugin route ready') throw new Error('desktop runtime: plugin HTTP route failed')
    if (enterpriseEmbedded) {
      const refusalResponse = await fetch(new URL('/desktop-smoke-install-refuse', ready.url), {
        headers: { cookie }, signal: AbortSignal.timeout(120_000),
      })
      const refusalText = await refusalResponse.text()
      if (!refusalResponse.ok) {
        throw new Error(`desktop runtime: enterprise local-path refusal check failed: ${refusalText}`)
      }
      let refusal: { application?: string; changed?: boolean; error?: { code?: string } }
      try {
        refusal = JSON.parse(refusalText) as { application?: string; changed?: boolean; error?: { code?: string } }
      } catch (error) {
        throw new Error(`desktop runtime: enterprise local-path refusal returned invalid JSON: ${refusalText}`, { cause: error })
      }
      if (refusal.application !== 'failed' || refusal.changed !== false || refusal.error?.code !== 'invalid-spec') {
        throw new Error(`desktop runtime: enterprise mode did not refuse local plugin path with invalid-spec: ${refusalText}`)
      }
      console.log('desktop runtime: enterprise mode refused local plugin path with invalid-spec')
    }
    const installation = await fetch(new URL('/desktop-smoke-install', ready.url), {
      headers: { cookie }, signal: AbortSignal.timeout(120_000),
    })
    const installationResult = await installation.text()
    if (enterpriseEmbedded) {
      let parsedInstall: { application?: string; bundle?: string; error?: { code?: string } } | undefined
      try {
        parsedInstall = JSON.parse(installationResult) as { application?: string; bundle?: string; error?: { code?: string } }
      } catch {
        parsedInstall = undefined
      }
      if (
        !installation.ok
        || parsedInstall === undefined
        || parsedInstall.application === 'failed'
        || parsedInstall.bundle !== installedName
        || (enterpriseRegistry?.metadataRequests() ?? 0) === 0
        || (enterpriseRegistry?.tarballRequests() ?? 0) === 0
      ) {
        throw new Error(`desktop runtime: enterprise /npm/ plugin installation failed: ${installationResult}`)
      }
      console.log('desktop runtime: enterprise /npm/ plugin installation succeeded')
    }
    const installed = await fetch(new URL('/desktop-smoke-installed', ready.url), { headers: { cookie } })
    if (!installation.ok || !installed.ok || await installed.text() !== 'installed plugin ready') {
      throw new Error(`desktop runtime: bundled pnpm plugin installation failed: ${installationResult}`)
    }
    const skills = await fetch(new URL('/desktop-smoke-skills', ready.url), { headers: { cookie }, signal: AbortSignal.timeout(120_000) })
    if (!skills.ok) throw new Error(`desktop runtime: Office skill loading failed: ${await skills.text()}`)
    const loadedSkills = await skills.json() as { name: string; bytes: number }[]
    assertOfficeSkillsLoadable(loadedSkills)
    console.log('desktop runtime: packaged Office skills listed and loaded')
    for (const { extension } of inputs) {
      const converted = await fetch(new URL(`/desktop-smoke-office/${extension}`, ready.url), {
        headers: { cookie }, signal: AbortSignal.timeout(120_000),
      })
      if (!converted.ok) throw new Error(`desktop runtime: ${extension} conversion failed: ${await converted.text()}`)
      const pdf = Buffer.from(await converted.arrayBuffer())
      if (!/^%PDF-\d\.\d/u.test(pdf.subarray(0, 8).toString())
        || !pdf.subarray(-1024).toString().trimEnd().endsWith('%%EOF')) {
        throw new Error(`desktop runtime: invalid ${extension} PDF output`)
      }
    }
    for (const { extension } of inputs) {
      const operations = await fetch(new URL(`/desktop-smoke-office-operations/${extension}`, ready.url), {
        headers: { cookie }, signal: AbortSignal.timeout(240_000),
      })
      if (!operations.ok) throw new Error(`desktop runtime: ${extension} Office operations failed: ${await operations.text()}`)
      const result = await operations.json() as { images: string[]; converted: string; recalculated: string | null }
      // PNG images, then ZIP containers for OpenDocument and XLSX outputs.
      if (result.images.length === 0 || result.images.some(signature => signature !== '89504e470d0a1a0a')
        || result.converted !== '504b0304' || (extension === 'xlsx' ? result.recalculated !== '504b0304' : result.recalculated !== null)) {
        throw new Error(`desktop runtime: invalid ${extension} Office operation output: ${JSON.stringify(result)}`)
      }
    }
    console.log('desktop runtime: DOCX, XLSX, PPTX to PDF, image rendering, conversion, and recalculation passed')
  } finally {
    clearTimeout(timer)
    try { await host.stop() } finally {
      try { if (enterpriseRegistry !== undefined) await enterpriseRegistry.close() } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
      }
    }
  }
}
