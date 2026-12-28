/** Unit and integration tests for enterprise plugin market, read-only npm registry, skills, chunked uploads, and security gates. */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'
import { assert, describe, expect, it, onTestFinished, vi } from 'vitest'
import { openEnterpriseDb } from '../src/db/schema.ts'
import { pluginMarketRoutes } from '../src/http/plugin-market-routes.ts'
import EnterpriseServer, { renderHostedWebPatchYaml } from '../src/index.ts'
import { AdminAuditRecorder, AuditLogService } from '../src/services/audit-log-service.ts'
import { AuthService } from '../src/services/auth-service.ts'
import {
  ArchiveInspectionError,
  inspectNpmTarballFile,
  inspectSkillArchiveFile,
  sanitizeExternalMarkdownImages,
} from '../src/services/plugin-archive-inspector.ts'
import { PLUGIN_MARKET_PREFERRED_CHUNK_BYTES, PluginMarketService } from '../src/services/plugin-market-service.ts'
import type { EnterpriseUserId } from '../src/types.ts'

const START = 1_763_600_000_000
const ASSET_CSP = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'"
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable'
const DEFAULT_SAMPLE_ROOT = resolve(
  fileURLToPath(new URL('../../../../../', import.meta.url)),
  'releases',
  'plugins',
  '内网插件仓',
  'work',
  'upgrade-20261225',
  'tgz',
)
const SAMPLE_ROOT = process.env['DSH_INTRANET_PLUGIN_SAMPLE_ROOT']?.trim() || DEFAULT_SAMPLE_ROOT
const SAMPLE_VOICE_TGZ = join(SAMPLE_ROOT, 'voice-addon-optional', 'dsh-sensevoice-intranet-1.0.2.tgz')
const SAMPLE_INCREMENTAL_DIR = join(SAMPLE_ROOT, 'incremental-tgz')

// Minimal valid 1x1 PNG bytes.
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
  + '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)
const TINY_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#2563eb"/></svg>', 'utf8')

interface TarEntrySpec {
  readonly name: string
  readonly content?: Buffer | string
  readonly type?: 'file' | 'directory' | 'symlink'
  readonly linkname?: string
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function sha1Hex(data: Buffer): string {
  return createHash('sha1').update(data).digest('hex')
}

function sriSha512(data: Buffer): string {
  return 'sha512-' + createHash('sha512').update(data).digest('base64')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function buildPaxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`
  let len = Buffer.byteLength(body, 'utf8') + 2
  while (Buffer.byteLength(`${len}${body}`, 'utf8') !== len) {
    len = Buffer.byteLength(`${len}${body}`, 'utf8')
  }
  return Buffer.from(`${len}${body}`, 'utf8')
}

function writeTarHeader(entry: TarEntrySpec, size: number): Buffer {
  const header = Buffer.alloc(512)
  const nameBytes = Buffer.from(entry.name, 'utf8')
  if (nameBytes.length > 100) throw new Error('Tar test entry name exceeds 100 bytes: ' + entry.name)
  nameBytes.copy(header, 0)
  const mode = entry.type === 'directory' ? '0000755\0' : entry.type === 'symlink' ? '0000777\0' : '0000644\0'
  header.write(mode, 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  header.write(Math.floor(START / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  const typeflag = entry.type === 'directory' ? '5' : entry.type === 'symlink' ? '2' : '0'
  header.write(typeflag, 156, 1, 'ascii')
  if (entry.linkname !== undefined) {
    const linkBytes = Buffer.from(entry.linkname, 'utf8')
    linkBytes.subarray(0, 100).copy(header, 157)
  }
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let checksum = 0
  for (let index = 0; index < 512; index++) checksum += header[index] as number
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  return header
}

function buildTgz(entries: readonly TarEntrySpec[]): Buffer {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const isFile = entry.type === undefined || entry.type === 'file'
    const payload = isFile
      ? (Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content ?? '', 'utf8'))
      : Buffer.alloc(0)
    chunks.push(writeTarHeader(entry, payload.length))
    if (payload.length > 0) {
      chunks.push(payload)
      const remainder = payload.length % 512
      if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder))
    }
  }
  chunks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(chunks))
}

function buildNpmPackageTgz(
  manifest: Record<string, unknown>,
  extraFiles: readonly TarEntrySpec[] = [],
): Buffer {
  return buildTgz([
    { name: 'package/package.json', content: JSON.stringify(manifest, null, 2) },
    { name: 'package/index.js', content: 'export default {}\n' },
    ...extraFiles,
  ])
}

function buildRichPluginTgz(name: string, version: string, overrides: Record<string, unknown> = {}): Buffer {
  const manifest: Record<string, unknown> = {
    name,
    version,
    description: `Demo plugin ${name}@${version}`,
    main: 'index.js',
    engines: { dsh: '>=0.2.1' },
    ...overrides,
  }
  return buildNpmPackageTgz(manifest, [
    { name: 'package/README.zh-CN.md', content: `# ${name} 中文说明\n\n![演示图](assets/demo.png)\n![图标](./assets/icon.svg)\n` },
    { name: 'package/README.md', content: `# ${name} English README\n\n![demo](assets/demo.png)\n` },
    { name: 'package/locale/zh.json', content: JSON.stringify({ title: '演示插件', description: '用于测试的插件描述' }) },
    { name: 'package/assets/demo.png', content: TINY_PNG },
    { name: 'package/assets/icon.svg', content: TINY_SVG },
  ])
}

function buildSkillTarGz(
  slug: string,
  version: string,
  options: {
    readonly titleZh?: string
    readonly descriptionZh?: string
    readonly recommended?: boolean
    readonly extraEntries?: readonly TarEntrySpec[]
  } = {},
): Buffer {
  const titleZh = options.titleZh ?? `${slug} 技能`
  const descriptionZh = options.descriptionZh ?? `${slug} 离线技能说明`
  return buildTgz([
    { name: slug + '/', type: 'directory' },
    {
      name: slug + '/SKILL.md',
      content: `---\nname: ${slug}\ndescription: ${descriptionZh}\n---\n\n# ${titleZh}\n\n执行步骤说明。\n`,
    },
    {
      name: slug + '/skill.json',
      content: JSON.stringify({
        schema: 'warehouse.skill.v1',
        name: slug,
        version,
        title: { zh: titleZh, en: slug },
        description: { zh: descriptionZh, en: `Skill ${slug}` },
        category: 'tools',
        tags: options.recommended === false ? ['offline'] : ['recommended', 'offline'],
      }),
    },
    ...(options.extraEntries ?? []),
  ])
}

interface RawHttpResult {
  readonly status: number
  readonly headers: Record<string, string | string[] | undefined>
  readonly body: Buffer
}

/** Send a raw HTTP request preserving exact path bytes (including `%2f`/`%2F` and `..` segments). */
function rawHttpGet(
  origin: string,
  rawPath: string,
  options: { readonly method?: string; readonly headers?: Record<string, string> } = {},
): Promise<RawHttpResult> {
  const parsed = new URL(origin)
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: parsed.hostname,
      port: Number(parsed.port),
      path: rawPath,
      method: options.method ?? 'GET',
      headers: options.headers ?? {},
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

async function writeSeedLayout(
  seedDir: string,
  plugins: ReadonlyArray<{
    readonly name: string
    readonly version: string
    readonly titleZh: string
    readonly descriptionZh: string
    readonly recommended?: boolean
    readonly tarball: Buffer
    readonly filename?: string
    readonly publishTimestamp?: number
  }>,
  dependencies: ReadonlyArray<{ readonly filename: string; readonly tarball: Buffer }> = [],
  skills: ReadonlyArray<{
    readonly name: string
    readonly version: string
    readonly titleZh: string
    readonly descriptionZh: string
    readonly recommended?: boolean
    readonly archive: Buffer
  }> = [],
): Promise<void> {
  await mkdir(join(seedDir, 'npm'), { recursive: true })
  await mkdir(join(seedDir, 'skills', 'packages'), { recursive: true })

  const byPkg = new Map<string, typeof plugins[number][]>()
  for (const item of plugins) {
    const list = byPkg.get(item.name) ?? []
    list.push(item)
    byPkg.set(item.name, list)
    await writeFile(join(seedDir, 'npm', item.filename ?? `${item.name.replace('/', '-')}-${item.version}.tgz`), item.tarball)
  }
  for (const dep of dependencies) {
    await writeFile(join(seedDir, 'npm', dep.filename), dep.tarball)
  }

  const indexPlugins = [...byPkg.entries()].map(([name, versions]) => {
    const first = versions[0] as typeof plugins[number]
    return {
      name,
      title: { zh: first.titleZh, en: name },
      description: { zh: first.descriptionZh, en: `English ${name}` },
      metadata: {
        category: 'tools',
        labels: first.recommended === true ? ['recommended'] : [],
        keywords: ['intranet'],
      },
      versions: versions.map(ver => ({
        version: ver.version,
        publishTimestamp: Math.floor((ver.publishTimestamp ?? START) / 1000),
      })),
    }
  })
  await writeFile(join(seedDir, 'index.template.json'), JSON.stringify({ plugins: indexPlugins }, null, 2))

  const skillEntries = []
  for (const skill of skills) {
    const digest = sha256Hex(skill.archive)
    await writeFile(join(seedDir, 'skills', 'packages', `${digest}.tar.gz`), skill.archive)
    skillEntries.push({
      name: skill.name,
      title: { zh: skill.titleZh, en: skill.name },
      description: { zh: skill.descriptionZh, en: `Skill ${skill.name}` },
      category: 'tools',
      tags: skill.recommended === true ? ['recommended'] : [],
      recommended: skill.recommended === true,
      versions: [{
        version: skill.version,
        sha256: digest,
        bytes: skill.archive.length,
        warehouse: { architectures: ['amd64', 'arm64'], runtimeCondition: 'local' },
      }],
    })
  }
  await writeFile(join(seedDir, 'skills.json'), JSON.stringify({ schema: 1, skills: skillEntries }, null, 2))
}

interface ServerFixture {
  readonly root: string
  readonly dbPath: string
  readonly marketDir: string
  readonly origin: string
  readonly adminToken: string
  readonly adminHeaders: Record<string, string>
  readonly request: (path: string, init?: RequestInit) => Promise<Response>
  readonly readAuditActions: () => string[]
}

async function createMarketServerFixture(options: {
  readonly seedDir?: string
  readonly maxChunkBytes?: number
  readonly maxPackageBytes?: number
  readonly publicOrigin?: string
} = {}): Promise<ServerFixture> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-plugin-market-spec-'))
  const dbPath = join(root, 'data', 'enterprise.sqlite')
  const marketDir = join(root, 'plugin-market')
  const adminPassword = randomBytes(24).toString('base64url')
  {
    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: adminPassword })
    db.exec("UPDATE users SET must_change_password = 0 WHERE username = 'admin'")
  }

  const ctx = new Context()
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  await ctx.plugin(Timer)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(EnterpriseServer, EnterpriseServer.Config({
    dbPath,
    bootstrapAdminUsername: 'admin',
    bootstrapAdminPassword: adminPassword,
    upstreamTimeoutMs: 30_000,
    maxJsonBodyBytes: 2_097_152,
    maxCsvBodyBytes: 10_485_760,
    cleanupIntervalMs: 3_600_000,
    hostedWeb: { enabled: false },
    pluginMarket: {
      enabled: true,
      dir: marketDir,
      ...(options.seedDir === undefined ? {} : { seedDir: options.seedDir }),
      ...(options.maxChunkBytes === undefined ? {} : { maxChunkBytes: options.maxChunkBytes }),
      ...(options.maxPackageBytes === undefined ? {} : { maxPackageBytes: options.maxPackageBytes }),
      ...(options.publicOrigin === undefined ? {} : { publicOrigin: options.publicOrigin }),
    },
    clock: () => START,
  }))

  const origin = ctx.webServer.getOrigin()
  const loginResp = await fetch(origin + '/admin/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: adminPassword }),
  })
  expect(loginResp.status).toBe(200)
  const loginBody: unknown = await loginResp.json()
  assert(isRecord(loginBody) && typeof loginBody['accessToken'] === 'string')
  const adminToken = loginBody['accessToken']
  const adminHeaders = { authorization: 'Bearer ' + adminToken }

  return {
    root,
    dbPath,
    marketDir,
    origin,
    adminToken,
    adminHeaders,
    request: (path: string, init: RequestInit = {}) => fetch(origin + path, init),
    readAuditActions: () => {
      using db = new DatabaseSync(dbPath, { readOnly: true })
      return db.prepare("SELECT action FROM admin_audit_logs WHERE result = 'ok' ORDER BY id ASC")
        .all().map(row => String(row['action']))
    },
  }
}

async function uploadChunksAndReturnId(
  fixture: ServerFixture,
  kind: 'plugin' | 'dependency' | 'skill',
  filename: string,
  payload: Buffer,
  options: { readonly chunkSize?: number; readonly expectedSha256?: string } = {},
): Promise<{ readonly uploadId: string; readonly chunkBytes: number }> {
  const initResp = await fixture.request('/admin/api/plugin-market/uploads/init', {
    method: 'POST',
    headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({
      kind,
      filename,
      sizeBytes: payload.length,
      ...(options.expectedSha256 === undefined ? {} : { expectedSha256: options.expectedSha256 }),
    }),
  })
  expect(initResp.status).toBe(201)
  const initBody: unknown = await initResp.json()
  assert(isRecord(initBody) && typeof initBody['uploadId'] === 'string' && typeof initBody['chunkBytes'] === 'number')
  const uploadId = initBody['uploadId']
  const chunkSize = options.chunkSize ?? Math.max(1, Math.ceil(payload.length / 2))

  let partIndex = 0
  for (let offset = 0; offset < payload.length; offset += chunkSize) {
    const slice = payload.subarray(offset, Math.min(payload.length, offset + chunkSize))
    const chunkResp = await fixture.request(`/admin/api/plugin-market/uploads/${uploadId}/chunks/${partIndex}`, {
      method: 'PUT',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/octet-stream' },
      body: new Uint8Array(slice),
    })
    expect(chunkResp.status).toBe(200)
    partIndex += 1
  }
  return { uploadId, chunkBytes: initBody['chunkBytes'] }
}

async function isReadableFile(filePath: string): Promise<boolean> {
  if (!existsSync(filePath)) return false
  try {
    await access(filePath)
    const head = await readFile(filePath, { flag: 'r' }).then(() => true)
    return head
  } catch {
    return false
  }
}

async function isReadableDirSample(dirPath: string): Promise<string[] | undefined> {
  if (!existsSync(dirPath)) return undefined
  try {
    const files = (await readdir(dirPath)).filter(name => name.endsWith('.tgz')).sort()
    if (files.length === 0) return undefined
    await access(join(dirPath, files[0] as string))
    return files
  } catch {
    return undefined
  }
}

describe('enterprise plugin market', () => {
  it('merges seed idempotently on restart while preserving tarball bytes and admin overrides, and rejects symlinks', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'dsh-pm-seed-'))
    onTestFinished(() => rm(tempBase, { recursive: true, force: true }))
    const seedDir = join(tempBase, 'plugin-seed')

    const depTgz = buildNpmPackageTgz({ name: 'tiny-seed-dep', version: '1.0.0' })
    const pluginV1 = buildRichPluginTgz('dsh-data-quality', '0.3.42-intranet.1', {
      dependencies: { 'tiny-seed-dep': '^1.0.0' },
    })
    const skillV1 = buildSkillTarGz('demo-skill', '1.0.0', { titleZh: '初始技能', recommended: true })

    await writeSeedLayout(
      seedDir,
      [{
        name: 'dsh-data-quality',
        version: '0.3.42-intranet.1',
        titleZh: '数据质量助手',
        descriptionZh: '初始简介',
        recommended: true,
        tarball: pluginV1,
        filename: 'dsh-data-quality-0.3.42-intranet.1.tgz',
      }],
      [{ filename: 'tiny-seed-dep-1.0.0.tgz', tarball: depTgz }],
      [{
        name: 'demo-skill',
        version: '1.0.0',
        titleZh: '初始技能',
        descriptionZh: '初始技能说明',
        recommended: true,
        archive: skillV1,
      }],
    )

    const fixture = await createMarketServerFixture({ seedDir })

    // Initial seed import succeeded.
    const initialPluginsResp = await fixture.request('/admin/api/plugin-market/plugins', { headers: fixture.adminHeaders })
    expect(initialPluginsResp.status).toBe(200)
    const initialPlugins: unknown = await initialPluginsResp.json()
    assert(isRecord(initialPlugins) && Array.isArray(initialPlugins['items']))
    expect(initialPlugins['items']).toHaveLength(1)
    expect(initialPlugins['items'][0]).toMatchObject({
      packageName: 'dsh-data-quality',
      titleZh: '数据质量助手',
      status: 'published',
      recommended: true,
    })

    const tarballBefore = await readFile(join(fixture.marketDir, 'npm', 'dsh-data-quality', 'dsh-data-quality-0.3.42-intranet.1.tgz'))
    expect(sha256Hex(tarballBefore)).toBe(sha256Hex(pluginV1))

    // Admin unpublishes plugin, removes recommended, updates Chinese title/description, and unpublishes skill.
    const patchPlugin = await fixture.request('/admin/api/plugin-market/plugins/dsh-data-quality', {
      method: 'PATCH',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        status: 'unpublished',
        recommended: false,
        titleZh: '管理员定制标题',
        descriptionZh: '管理员定制简介',
      }),
    })
    expect(patchPlugin.status).toBe(200)

    const patchSkill = await fixture.request('/admin/api/plugin-market/skills/demo-skill', {
      method: 'PATCH',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'unpublished' }),
    })
    expect(patchSkill.status).toBe(200)

    // Simulate container restart against the same seed directory.
    {
      using db = new DatabaseSync(fixture.dbPath)
      const service = new PluginMarketService(db, { dir: fixture.marketDir, seedDir }, () => START + 10_000)
      const rerun = await service.syncSeedOnStartup()
      expect(rerun.skipped).toBe(false)
      expect(rerun.failed).toBe(0)
      expect(rerun.existingSkipped).toBeGreaterThanOrEqual(2)
    }

    const tarballAfter = await readFile(join(fixture.marketDir, 'npm', 'dsh-data-quality', 'dsh-data-quality-0.3.42-intranet.1.tgz'))
    expect(tarballAfter).toEqual(tarballBefore)

    const afterRestartResp = await fixture.request('/admin/api/plugin-market/plugins', { headers: fixture.adminHeaders })
    const afterRestartBody: unknown = await afterRestartResp.json()
    assert(isRecord(afterRestartBody) && Array.isArray(afterRestartBody['items']))
    expect(afterRestartBody['items'][0]).toMatchObject({
      packageName: 'dsh-data-quality',
      titleZh: '管理员定制标题',
      descriptionZh: '管理员定制简介',
      status: 'unpublished',
      recommended: false,
      adminOverrideStatus: true,
      adminOverrideMeta: true,
      adminOverrideRecommended: true,
    })

    const afterSkillsResp = await fixture.request('/admin/api/plugin-market/skills', { headers: fixture.adminHeaders })
    const afterSkillsBody: unknown = await afterSkillsResp.json()
    assert(isRecord(afterSkillsBody) && Array.isArray(afterSkillsBody['items']))
    expect(afterSkillsBody['items'][0]).toMatchObject({
      skillName: 'demo-skill',
      status: 'unpublished',
      adminOverrideStatus: true,
    })

    // Upgrade seed with a newer intranet revision and a brand new plugin.
    const pluginV2 = buildRichPluginTgz('dsh-data-quality', '0.3.42-intranet.2', {
      dependencies: { 'tiny-seed-dep': '^1.0.0' },
    })
    const brandNew = buildRichPluginTgz('dsh-fresh-tool', '1.0.0')
    await writeSeedLayout(
      seedDir,
      [
        {
          name: 'dsh-data-quality',
          version: '0.3.42-intranet.1',
          titleZh: '种子试图覆盖标题',
          descriptionZh: '种子试图覆盖简介',
          recommended: true,
          tarball: pluginV1,
          filename: 'dsh-data-quality-0.3.42-intranet.1.tgz',
        },
        {
          name: 'dsh-data-quality',
          version: '0.3.42-intranet.2',
          titleZh: '种子试图覆盖标题',
          descriptionZh: '种子试图覆盖简介',
          recommended: true,
          tarball: pluginV2,
          filename: 'dsh-data-quality-0.3.42-intranet.2.tgz',
        },
        {
          name: 'dsh-fresh-tool',
          version: '1.0.0',
          titleZh: '全新工具插件',
          descriptionZh: '增量合并新增插件',
          recommended: false,
          tarball: brandNew,
          filename: 'dsh-fresh-tool-1.0.0.tgz',
        },
      ],
      [{ filename: 'tiny-seed-dep-1.0.0.tgz', tarball: depTgz }],
      [{
        name: 'demo-skill',
        version: '1.0.0',
        titleZh: '初始技能',
        descriptionZh: '初始技能说明',
        recommended: true,
        archive: skillV1,
      }],
    )

    {
      using db = new DatabaseSync(fixture.dbPath)
      const service = new PluginMarketService(db, { dir: fixture.marketDir, seedDir }, () => START + 20_000)
      const upgradeSummary = await service.syncSeedOnStartup()
      expect(upgradeSummary.pluginsImported).toBe(2)
      expect(upgradeSummary.failed).toBe(0)
    }

    const upgradedResp = await fixture.request('/admin/api/plugin-market/plugins', { headers: fixture.adminHeaders })
    const upgradedBody: unknown = await upgradedResp.json()
    assert(isRecord(upgradedBody) && Array.isArray(upgradedBody['items']))
    const upgradedItems = upgradedBody['items'].filter(isRecord)
    const byName = new Map(upgradedItems.map(item => [String(item['packageName']), item]))
    expect(byName.get('dsh-fresh-tool')).toMatchObject({
      packageName: 'dsh-fresh-tool',
      titleZh: '全新工具插件',
      status: 'published',
    })
    const dq = byName.get('dsh-data-quality')
    assert(dq !== undefined && Array.isArray(dq['versions']))
    expect(dq).toMatchObject({
      titleZh: '管理员定制标题',
      descriptionZh: '管理员定制简介',
      status: 'unpublished',
      recommended: false,
    })
    expect(dq['versions'].filter(isRecord).map(v => v['version'])).toEqual(['0.3.42-intranet.2', '0.3.42-intranet.1'])

    // Symlink inside seedDir must be rejected strictly.
    const symlinkSeed = join(tempBase, 'symlink-seed')
    await mkdir(join(symlinkSeed, 'npm'), { recursive: true })
    const externalFile = join(tempBase, 'outside.tgz')
    await writeFile(externalFile, depTgz)
    let symlinkCreated = false
    try {
      await symlink(externalFile, join(symlinkSeed, 'npm', 'link.tgz'))
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }
    if (symlinkCreated) {
      using db = new DatabaseSync(fixture.dbPath)
      const service = new PluginMarketService(db, { dir: fixture.marketDir, seedDir: symlinkSeed }, () => START + 30_000)
      await expect(service.syncSeedOnStartup()).rejects.toThrow(/symlink|symbolic|link|链接/iu)
    }
  })

  it('handles chunked uploads, dependency checks, archive safety rules, checksums, and cancel cleanup', async () => {
    const fixture = await createMarketServerFixture()

    // Unauthenticated admin routes return 401.
    expect((await fixture.request('/admin/api/plugin-market/overview')).status).toBe(401)
    expect((await fixture.request('/admin/api/plugin-market/uploads/init', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'plugin', filename: 'x.tgz', sizeBytes: 10 }),
    })).status).toBe(401)

    // 1. Plugin with missing external dependency fails commit with 422, then succeeds once dependency is uploaded.
    const depTgz = buildNpmPackageTgz({ name: 'ext-helper-dep', version: '1.2.3' })
    const pluginTgz = buildRichPluginTgz('demo-with-dep', '1.0.0', {
      dependencies: { 'ext-helper-dep': '^1.2.0' },
      scripts: { prepare: 'tsdown' },
    })

    const pluginUpload = await uploadChunksAndReturnId(fixture, 'plugin', 'demo-with-dep-1.0.0.tgz', pluginTgz)
    expect(pluginUpload.chunkBytes).toBe(PLUGIN_MARKET_PREFERRED_CHUNK_BYTES)
    expect(pluginUpload.chunkBytes).toBe(8 * 1024 * 1024)

    const previewResp = await fixture.request(`/admin/api/plugin-market/uploads/${pluginUpload.uploadId}/complete`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'preview' }),
    })
    expect(previewResp.status).toBe(200)
    const previewBody: unknown = await previewResp.json()
    assert(isRecord(previewBody))
    expect(previewBody['mode']).toBe('preview')
    expect(previewBody['missingDependencies']).toEqual([{ name: 'ext-helper-dep', range: '^1.2.0' }])

    const blockedCommit = await fixture.request(`/admin/api/plugin-market/uploads/${pluginUpload.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ titleZh: '带依赖插件' }),
    })
    expect(blockedCommit.status).toBe(422)
    const blockedBody: unknown = await blockedCommit.json()
    expect(blockedBody).toMatchObject({
      error: {
        code: 'missing_dependencies',
        missingDependencies: [{ name: 'ext-helper-dep', range: '^1.2.0' }],
      },
    })

    // Upload and commit the missing dependency first.
    const depUpload = await uploadChunksAndReturnId(fixture, 'dependency', 'ext-helper-dep-1.2.3.tgz', depTgz)
    const depCommit = await fixture.request(`/admin/api/plugin-market/uploads/${depUpload.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(depCommit.status).toBe(200)

    // Retry plugin commit now succeeds (and proves `prepare` script is allowed without false positive).
    const okCommit = await fixture.request(`/admin/api/plugin-market/uploads/${pluginUpload.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ titleZh: '带依赖插件' }),
    })
    expect(okCommit.status).toBe(200)
    expect(await okCommit.json()).toMatchObject({
      mode: 'commit',
      kind: 'plugin',
      name: 'demo-with-dep',
      version: '1.0.0',
      status: 'published',
      missingDependencies: [],
    })

    const auditActions = fixture.readAuditActions()
    expect(auditActions).toContain('plugin_market.upload_init')
    expect(auditActions).toContain('plugin_market.upload_complete')
    expect(auditActions).toContain('plugin_market.upload_commit')

    // 2. Lifecycle scripts (preinstall / install / postinstall) are strictly rejected.
    for (const hook of ['preinstall', 'install', 'postinstall'] as const) {
      const evilTgz = buildNpmPackageTgz({
        name: `evil-${hook}-pkg`,
        version: '1.0.0',
        scripts: { [hook]: 'node exploit.js' },
      })
      const up = await uploadChunksAndReturnId(fixture, 'plugin', `evil-${hook}.tgz`, evilTgz)
      const res = await fixture.request(`/admin/api/plugin-market/uploads/${up.uploadId}/complete`, {
        method: 'POST',
        headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'preview' }),
      })
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({
        error: { code: 'unsafe_archive', lifecycleScripts: [hook] },
      })
    }

    // 3. Path traversal (`..`) and symlink entries in .tgz / .tar.gz are rejected.
    const traversalTgz = buildTgz([
      { name: 'package/package.json', content: JSON.stringify({ name: 'bad-trav', version: '1.0.0' }) },
      { name: 'package/../evil.txt', content: 'boom' },
    ])
    const travUp = await uploadChunksAndReturnId(fixture, 'plugin', 'bad-trav.tgz', traversalTgz)
    const travRes = await fixture.request(`/admin/api/plugin-market/uploads/${travUp.uploadId}/complete`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'preview' }),
    })
    expect(travRes.status).toBe(400)
    expect(await travRes.json()).toMatchObject({ error: { code: 'unsafe_archive' } })

    const symlinkTgz = buildTgz([
      { name: 'package/package.json', content: JSON.stringify({ name: 'bad-link', version: '1.0.0' }) },
      { name: 'package/link.js', type: 'symlink', linkname: '/etc/passwd' },
    ])
    const linkUp = await uploadChunksAndReturnId(fixture, 'plugin', 'bad-link.tgz', symlinkTgz)
    const linkRes = await fixture.request(`/admin/api/plugin-market/uploads/${linkUp.uploadId}/complete`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'preview' }),
    })
    expect(linkRes.status).toBe(400)
    expect(await linkRes.json()).toMatchObject({ error: { code: 'unsafe_archive' } })

    const badSkill = buildSkillTarGz('bad-skill', '1.0.0', {
      extraEntries: [{ name: 'bad-skill/evil-link', type: 'symlink', linkname: '/etc/shadow' }],
    })
    const badSkillUp = await uploadChunksAndReturnId(fixture, 'skill', 'bad-skill.tar.gz', badSkill)
    const badSkillRes = await fixture.request(`/admin/api/plugin-market/uploads/${badSkillUp.uploadId}/complete`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'preview' }),
    })
    expect(badSkillRes.status).toBe(400)
    expect(await badSkillRes.json()).toMatchObject({ error: { code: 'unsafe_archive' } })

    // 4. SHA-256 mismatch is rejected.
    const goodTgz = buildRichPluginTgz('good-sha-pkg', '1.0.0')
    const mismatchUp = await uploadChunksAndReturnId(fixture, 'plugin', 'good-sha-pkg.tgz', goodTgz, {
      expectedSha256: '0'.repeat(64),
    })
    const mismatchRes = await fixture.request(`/admin/api/plugin-market/uploads/${mismatchUp.uploadId}/complete`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'preview' }),
    })
    expect(mismatchRes.status).toBe(400)
    expect(await mismatchRes.json()).toMatchObject({ error: { code: 'checksum_mismatch' } })

    // 5. Cancelling an upload removes the temporary .part file.
    const cancelUp = await uploadChunksAndReturnId(fixture, 'plugin', 'cancel-me.tgz', goodTgz)
    const partPath = join(fixture.marketDir, '.tmp', cancelUp.uploadId + '.part')
    expect(existsSync(partPath)).toBe(true)
    const cancelRes = await fixture.request(`/admin/api/plugin-market/uploads/${cancelUp.uploadId}`, {
      method: 'DELETE',
      headers: fixture.adminHeaders,
    })
    expect(cancelRes.status).toBe(200)
    expect(existsSync(partPath)).toBe(false)
  })

  it('serves read-only /npm registry, Format 1 index.json, skills.json, Range downloads, and sandboxed detail assets', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'dsh-pm-serve-'))
    onTestFinished(() => rm(tempBase, { recursive: true, force: true }))
    const seedDir = join(tempBase, 'seed')

    const plainV1 = buildRichPluginTgz('demo-plugin', '0.3.42-intranet.1')
    const plainV2 = buildRichPluginTgz('demo-plugin', '0.3.42-intranet.2')
    const scopedTgz = buildRichPluginTgz('@acme/demo-plugin', '1.0.0')
    const skillArchive = buildSkillTarGz('serve-skill', '1.0.0', { titleZh: '可下载技能', recommended: true })
    const skillSha = sha256Hex(skillArchive)

    await writeSeedLayout(
      seedDir,
      [
        {
          name: 'demo-plugin',
          version: '0.3.42-intranet.1',
          titleZh: '普通示例插件',
          descriptionZh: '版本 1',
          tarball: plainV1,
          filename: 'demo-plugin-0.3.42-intranet.1.tgz',
        },
        {
          name: 'demo-plugin',
          version: '0.3.42-intranet.2',
          titleZh: '普通示例插件',
          descriptionZh: '版本 2',
          tarball: plainV2,
          filename: 'demo-plugin-0.3.42-intranet.2.tgz',
        },
        {
          name: '@acme/demo-plugin',
          version: '1.0.0',
          titleZh: '作用域示例插件',
          descriptionZh: '含 README 与沙盒图片',
          tarball: scopedTgz,
          filename: 'acme-demo-plugin-1.0.0.tgz',
        },
      ],
      [],
      [{
        name: 'serve-skill',
        version: '1.0.0',
        titleZh: '可下载技能',
        descriptionZh: '离线技能包',
        recommended: true,
        archive: skillArchive,
      }],
    )

    const fixture = await createMarketServerFixture({ seedDir })

    // Non-GET/HEAD requests are rejected with 405.
    expect((await fixture.request('/npm/demo-plugin', { method: 'POST' })).status).toBe(405)
    expect((await fixture.request('/npm/demo-plugin', { method: 'PUT' })).status).toBe(405)
    expect((await fixture.request('/plugin-market/index.json', { method: 'POST' })).status).toBe(405)

    // Plain and scoped packument routes (unencoded, %2f, %2F).
    for (const rawPath of ['/npm/@acme/demo-plugin', '/npm/@acme%2fdemo-plugin', '/npm/@acme%2Fdemo-plugin']) {
      const resp = await rawHttpGet(fixture.origin, rawPath)
      expect(resp.status).toBe(200)
      const doc: unknown = JSON.parse(resp.body.toString('utf8'))
      assert(isRecord(doc) && isRecord(doc['versions']) && isRecord(doc['versions']['1.0.0']))
      const dist = doc['versions']['1.0.0']['dist']
      assert(isRecord(dist))
      expect(dist['tarball']).toBe(`${fixture.origin}/npm/@acme%2Fdemo-plugin/-/acme-demo-plugin-1.0.0.tgz`)
      expect(dist['shasum']).toBe(sha1Hex(scopedTgz))
      expect(dist['integrity']).toBe(sriSha512(scopedTgz))
    }

    // Tarball HEAD, Range 206, If-Range, 416, security headers, and no double gzip compression.
    const tarballPath = '/npm/demo-plugin/-/demo-plugin-0.3.42-intranet.2.tgz'
    const headRes = await rawHttpGet(fixture.origin, tarballPath, { method: 'HEAD' })
    expect(headRes.status).toBe(200)
    expect(headRes.body.length).toBe(0)
    expect(headRes.headers['x-content-type-options']).toBe('nosniff')
    expect(headRes.headers['cache-control']).toBe(IMMUTABLE_CACHE)
    const etag = headRes.headers['etag']
    assert(typeof etag === 'string')

    const rangeRes = await rawHttpGet(fixture.origin, tarballPath, {
      headers: { Range: 'bytes=0-63', 'If-Range': etag },
    })
    expect(rangeRes.status).toBe(206)
    expect(rangeRes.body).toEqual(plainV2.subarray(0, 64))
    expect(rangeRes.headers['content-range']).toBe(`bytes 0-63/${plainV2.length}`)

    const staleIfRange = await rawHttpGet(fixture.origin, tarballPath, {
      headers: { Range: 'bytes=0-63', 'If-Range': '"stale-etag"' },
    })
    expect(staleIfRange.status).toBe(200)
    expect(staleIfRange.body).toEqual(plainV2)

    const badRange = await rawHttpGet(fixture.origin, tarballPath, {
      headers: { Range: `bytes=${plainV2.length + 10}-${plainV2.length + 20}` },
    })
    expect(badRange.status).toBe(416)

    const gzipReq = await rawHttpGet(fixture.origin, tarballPath, {
      headers: { 'Accept-Encoding': 'gzip' },
    })
    expect(gzipReq.status).toBe(200)
    expect(gzipReq.headers['content-encoding']).toBeUndefined()
    expect(sha256Hex(gzipReq.body)).toBe(sha256Hex(plainV2))

    // Format 1 index.json validation, ETag / 304, descending -intranet.N order, and unpublish synchronization.
    const indexUrl = fixture.origin + '/plugin-market/index.json'
    const indexRes = await fixture.request('/plugin-market/index.json')
    expect(indexRes.status).toBe(200)
    const indexEtag = indexRes.headers.get('etag')
    assert(indexEtag !== null && !indexEtag.startsWith('W/'))
    const parsedIndex = parseMarketIndex(await indexRes.json(), indexUrl)
    const plainEntry = parsedIndex.plugins.find(p => p.name === 'demo-plugin')
    assert(plainEntry !== undefined)
    expect(plainEntry.versions.map(v => v.version)).toEqual(['0.3.42-intranet.2', '0.3.42-intranet.1'])

    const notModified = await fixture.request('/plugin-market/index.json', {
      headers: { 'If-None-Match': indexEtag },
    })
    expect(notModified.status).toBe(304)

    // Unpublish demo-plugin and verify index.json removes it and changes ETag.
    await fixture.request('/admin/api/plugin-market/plugins/demo-plugin', {
      method: 'PATCH',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'unpublished' }),
    })
    const indexAfterUnpublish = await fixture.request('/plugin-market/index.json')
    expect(indexAfterUnpublish.status).toBe(200)
    expect(indexAfterUnpublish.headers.get('etag')).not.toBe(indexEtag)
    const parsedAfter = parseMarketIndex(await indexAfterUnpublish.json(), indexUrl)
    expect(parsedAfter.plugins.find(p => p.name === 'demo-plugin')).toBeUndefined()

    // skills.json and skill tarball Range download + unpublish sync.
    const skillsRes = await fixture.request('/plugin-market/skills.json')
    expect(skillsRes.status).toBe(200)
    expect(await skillsRes.json()).toMatchObject({
      schema: 1,
      skills: [{
        name: 'serve-skill',
        sha256: skillSha,
        downloadUrl: `${fixture.origin}/plugin-market/skills/${skillSha}.tar.gz`,
      }],
    })
    const skillRange = await rawHttpGet(fixture.origin, `/plugin-market/skills/${skillSha}.tar.gz`, {
      headers: { Range: 'bytes=0-31' },
    })
    expect(skillRange.status).toBe(206)
    expect(skillRange.body).toEqual(skillArchive.subarray(0, 32))

    await fixture.request('/admin/api/plugin-market/skills/serve-skill', {
      method: 'PATCH',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'unpublished' }),
    })
    const skillsAfter = await fixture.request('/plugin-market/skills.json')
    expect(await skillsAfter.json()).toMatchObject({ schema: 1, skills: [] })
    expect((await fixture.request(`/plugin-market/skills/${skillSha}.tar.gz`)).status).toBe(404)

    // Private source detail.json and sandboxed asset delivery (anti-XSS).
    const detailRes = await rawHttpGet(fixture.origin, '/plugin-market/packages/@acme%2fdemo-plugin/1.0.0/detail.json')
    expect(detailRes.status).toBe(200)
    const detailDoc: unknown = JSON.parse(detailRes.body.toString('utf8'))
    assert(isRecord(detailDoc) && isRecord(detailDoc['files']) && Array.isArray(detailDoc['assets']))
    expect(detailDoc['files']['README.zh-CN.md']).toContain('中文说明')
    expect(detailDoc['files']['README.md']).toContain('English README')
    expect(detailDoc['files']['locale/zh.json']).toContain('演示插件')
    expect(detailDoc['assets']).toEqual(expect.arrayContaining(['assets/demo.png', 'assets/icon.svg']))

    const svgRes = await rawHttpGet(fixture.origin, '/plugin-market/assets/@acme%2fdemo-plugin/1.0.0/assets/icon.svg')
    expect(svgRes.status).toBe(200)
    expect(svgRes.headers['content-security-policy']).toBe(ASSET_CSP)
    expect(svgRes.headers['x-content-type-options']).toBe('nosniff')
    expect(svgRes.body).toEqual(TINY_SVG)

    const pngRes = await rawHttpGet(fixture.origin, '/plugin-market/assets/@acme%2fdemo-plugin/1.0.0/assets/demo.png')
    expect(pngRes.status).toBe(200)
    expect(pngRes.headers['content-security-policy']).toBe(ASSET_CSP)
    expect(pngRes.headers['x-content-type-options']).toBe('nosniff')
    expect(pngRes.body).toEqual(TINY_PNG)

    for (const badAssetPath of [
      '/plugin-market/assets/@acme%2fdemo-plugin/1.0.0/assets/../package.json',
      '/plugin-market/assets/@acme%2fdemo-plugin/1.0.0/assets/%2e%2e/package.json',
      '/plugin-market/assets/@acme%2fdemo-plugin/1.0.0/assets/evil.js',
      '/plugin-market/assets/@acme%2fdemo-plugin/1.0.0/assets/xss.html',
    ]) {
      const rejected = await rawHttpGet(fixture.origin, badAssetPath)
      expect([400, 404]).toContain(rejected.status)
    }
  })

  it('disables plugin-market plugins inside renderHostedWebPatchYaml', () => {
    const yamlText = renderHostedWebPatchYaml()
    for (const id of ['plugin-market', 'ui-plugin-market']) {
      expect(yamlText).toMatch(new RegExp(`- id: ${id}\\r?\\n  disabled: true`, 'u'))
    }
  })

  it('streams and admits the real 154 MiB sensevoice addon tarball when present', async (ctx) => {
    if (!await isReadableFile(SAMPLE_VOICE_TGZ)) {
      ctx.skip('Sample sensevoice tarball is not readable in this environment.')
      return
    }
    const inspected = await inspectNpmTarballFile(SAMPLE_VOICE_TGZ)
    expect(inspected.name).toBe('dsh-sensevoice-intranet')
    expect(inspected.version).toBe('1.0.2')
    expect(inspected.detail.files['README.md'] ?? inspected.detail.defaultReadme).toBeTruthy()
    expect(inspected.unpackedBytes).toBeGreaterThan(inspected.compressedBytes)
  }, 60_000)

  it('admits at least 5 real incremental plugin tarballs including packages with prepare scripts', async (ctx) => {
    const files = await isReadableDirSample(SAMPLE_INCREMENTAL_DIR)
    if (files === undefined) {
      ctx.skip('Sample incremental-tgz directory is not readable in this environment.')
      return
    }
    const preferred = [
      'dsh-data-quality-0.3.42-intranet.1.tgz',
      'dsh-kanban',
      'dsh-better-workspace-0.53.0.tgz',
      'dsh-command-palette-1.6.0.tgz',
      'dsh-context-0.100.0.tgz',
      'dsh-file-review-tab-0.8.0-intranet.1.tgz',
      'dsh-fonttune-0.7.22.tgz',
    ]
    const chosen: string[] = []
    for (const hint of preferred) {
      const match = files.find(name => name === hint || name.startsWith(hint))
      if (match !== undefined && !chosen.includes(match)) chosen.push(match)
    }
    for (const name of files) {
      if (chosen.length >= 8) break
      if (!chosen.includes(name)) chosen.push(name)
    }
    expect(chosen.length).toBeGreaterThanOrEqual(5)

    let admitted = 0
    let withPrepare = 0
    for (const filename of chosen) {
      const inspected = await inspectNpmTarballFile(join(SAMPLE_INCREMENTAL_DIR, filename))
      expect(inspected.name.length).toBeGreaterThan(0)
      expect(inspected.version.length).toBeGreaterThan(0)
      const scripts = inspected.manifest['scripts']
      if (isRecord(scripts) && typeof scripts['prepare'] === 'string' && scripts['prepare'].trim() !== '') {
        withPrepare += 1
      }
      admitted += 1
    }
    // If the initial slice had fewer than 2 prepare-script packages, scan remaining tarballs to confirm zero false positives.
    if (withPrepare < 2) {
      for (const filename of files) {
        if (chosen.includes(filename)) continue
        const inspected = await inspectNpmTarballFile(join(SAMPLE_INCREMENTAL_DIR, filename))
        const scripts = inspected.manifest['scripts']
        if (isRecord(scripts) && typeof scripts['prepare'] === 'string' && scripts['prepare'].trim() !== '') {
          withPrepare += 1
          admitted += 1
          if (withPrepare >= 2) break
        }
      }
    }
    expect(admitted).toBeGreaterThanOrEqual(5)
    expect(withPrepare).toBeGreaterThanOrEqual(2)
  }, 60_000)

  it('rejects tar dot-entry smuggling, case-colliding paths, and oversized README floods', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'dsh-pm-sec-r1-'))
    onTestFinished(() => rm(tempBase, { recursive: true, force: true }))

    // 1. Tar Smuggling PoC: "." regular file entry with size=512 hiding a forged header payload.
    const forgedPayload = writeTarHeader({ name: 'package/evil.js', type: 'file' }, 0)
    const smugglingTgz = buildTgz([
      { name: '.', type: 'file', content: forgedPayload },
      { name: 'package/package.json', content: JSON.stringify({ name: 'smuggle-demo', version: '1.0.0' }) },
    ])
    const smugglingPath = join(tempBase, 'smuggling.tgz')
    await writeFile(smugglingPath, smugglingTgz)
    await expect(inspectNpmTarballFile(smugglingPath)).rejects.toSatisfy(
      (err: unknown) => err instanceof ArchiveInspectionError && err.code === 'unsafe_archive',
    )
    await expect(inspectSkillArchiveFile(smugglingPath)).rejects.toSatisfy(
      (err: unknown) => err instanceof ArchiveInspectionError && err.code === 'unsafe_archive',
    )

    // 2. Case-insensitive path collisions (npm package and standalone skill).
    const npmCaseCollision = buildTgz([
      { name: 'package/package.json', content: JSON.stringify({ name: 'case-demo', version: '1.0.0' }) },
      { name: 'package/PACKAGE.JSON', content: JSON.stringify({ name: 'case-demo', version: '1.0.0' }) },
    ])
    const npmCasePath = join(tempBase, 'npm-case.tgz')
    await writeFile(npmCasePath, npmCaseCollision)
    await expect(inspectNpmTarballFile(npmCasePath)).rejects.toSatisfy(
      (err: unknown) => err instanceof ArchiveInspectionError && err.code === 'unsafe_archive',
    )

    const skillCaseCollision = buildTgz([
      { name: 'case-skill/', type: 'directory' },
      { name: 'case-skill/SKILL.md', content: '# upper\n' },
      { name: 'case-skill/skill.md', content: '# lower\n' },
    ])
    const skillCasePath = join(tempBase, 'skill-case.tar.gz')
    await writeFile(skillCasePath, skillCaseCollision)
    await expect(inspectSkillArchiveFile(skillCasePath)).rejects.toSatisfy(
      (err: unknown) => err instanceof ArchiveInspectionError && err.code === 'unsafe_archive',
    )

    // 3. Massive README flood: 10 x 512 KiB = 5 MiB (> 4 MiB cap) must fail fast with unsafe_archive.
    const readmeChunk = Buffer.alloc(512 * 1024, 'R')
    const floodEntries: TarEntrySpec[] = [
      { name: 'package/package.json', content: JSON.stringify({ name: 'readme-flood', version: '1.0.0' }) },
    ]
    for (let i = 1; i <= 10; i++) {
      floodEntries.push({ name: `package/readme.${String(i).padStart(2, '0')}.md`, content: readmeChunk })
    }
    const floodPath = join(tempBase, 'readme-flood.tgz')
    await writeFile(floodPath, buildTgz(floodEntries))
    await expect(inspectNpmTarballFile(floodPath)).rejects.toSatisfy(
      (err: unknown) => err instanceof ArchiveInspectionError && err.code === 'unsafe_archive',
    )
  })

  it('extracts locale meta.detail subdirectory docs and relative images', async () => {
    const fixture = await createMarketServerFixture()
    const tgz = buildNpmPackageTgz(
      { name: 'meta-detail-demo', version: '1.0.0', engines: { dsh: '>=0.2.1' } },
      [
        { name: 'package/guides/DETAIL.zh.md', content: '# 详细文档\n\n![架构](./arch.png)\n' },
        { name: 'package/guides/arch.png', content: TINY_PNG },
        { name: 'package/locale/zh.json', content: JSON.stringify({ meta: { detail: 'guides/DETAIL.zh.md' } }) },
      ],
    )
    const up = await uploadChunksAndReturnId(fixture, 'plugin', 'meta-detail-demo-1.0.0.tgz', tgz)
    const commitRes = await fixture.request(`/admin/api/plugin-market/uploads/${up.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ publishNow: true }),
    })
    expect(commitRes.status).toBe(200)

    const detailRes = await rawHttpGet(fixture.origin, '/plugin-market/packages/meta-detail-demo/1.0.0/detail.json')
    expect(detailRes.status).toBe(200)
    const doc: unknown = JSON.parse(detailRes.body.toString('utf8'))
    assert(isRecord(doc) && isRecord(doc['files']) && Array.isArray(doc['assets']))
    expect(doc['files']['guides/DETAIL.zh.md']).toContain('详细文档')
    expect(doc['assets']).toContain('guides/arch.png')

    const imgRes = await rawHttpGet(fixture.origin, '/plugin-market/assets/meta-detail-demo/1.0.0/guides/arch.png')
    expect(imgRes.status).toBe(200)
    expect(imgRes.body).toEqual(TINY_PNG)
  })

  it('prevents seed downgrade of uploaded skills and reports zero repeat dependency imports', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'dsh-pm-r1-seed-'))
    onTestFinished(() => rm(tempBase, { recursive: true, force: true }))
    const seedDir = join(tempBase, 'seed')

    const depTgz = buildNpmPackageTgz({ name: 'repeat-dep', version: '1.0.0' })
    const pluginTgz = buildRichPluginTgz('repeat-plugin', '1.0.0', {
      dependencies: { 'repeat-dep': '^1.0.0' },
    })
    const skillV1 = buildSkillTarGz('protected-skill', '1.0.0', { titleZh: '种子1.0技能' })

    await writeSeedLayout(
      seedDir,
      [{ name: 'repeat-plugin', version: '1.0.0', titleZh: '重复插件', descriptionZh: 'desc', tarball: pluginTgz }],
      [{ filename: 'repeat-dep-1.0.0.tgz', tarball: depTgz }],
      [{ name: 'protected-skill', version: '1.0.0', titleZh: '种子1.0技能', descriptionZh: 'v1', archive: skillV1 }],
    )

    const fixture = await createMarketServerFixture({ seedDir })

    // Repeat startup must report dependenciesImported === 0.
    {
      using db = new DatabaseSync(fixture.dbPath)
      const service = new PluginMarketService(db, { dir: fixture.marketDir, seedDir }, () => START + 5_000)
      const rerun = await service.syncSeedOnStartup()
      expect(rerun.dependenciesImported).toBe(0)
      expect(rerun.pluginsImported).toBe(0)
      expect(rerun.skillsImported).toBe(0)
    }

    // Admin uploads v2.0.0 of the same skill.
    const skillV2 = buildSkillTarGz('protected-skill', '2.0.0', { titleZh: '上传2.0技能' })
    const up = await uploadChunksAndReturnId(fixture, 'skill', 'protected-skill-2.0.0.tar.gz', skillV2)
    const previewRes = await fixture.request(`/admin/api/plugin-market/uploads/${up.uploadId}/complete`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'preview' }),
    })
    expect(previewRes.status).toBe(200)
    expect(await previewRes.json()).toMatchObject({
      isUpdate: true,
      defaults: { titleZh: '种子1.0技能' },
    })

    const commitRes = await fixture.request(`/admin/api/plugin-market/uploads/${up.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ titleZh: '上传2.0技能', publishNow: true }),
    })
    expect(commitRes.status).toBe(200)

    // Restarting against the older seed must keep uploaded 2.0.0 untouched.
    {
      using db = new DatabaseSync(fixture.dbPath)
      const service = new PluginMarketService(db, { dir: fixture.marketDir, seedDir }, () => START + 10_000)
      const afterRestart = await service.syncSeedOnStartup()
      expect(afterRestart.skillsImported).toBe(0)
    }

    const skillsRes = await fixture.request('/admin/api/plugin-market/skills', { headers: fixture.adminHeaders })
    const skillsBody: unknown = await skillsRes.json()
    assert(isRecord(skillsBody) && Array.isArray(skillsBody['items']))
    expect(skillsBody['items'].find(item => isRecord(item) && item['skillName'] === 'protected-skill')).toMatchObject({
      version: '2.0.0',
      titleZh: '上传2.0技能',
      sourceOrigin: 'upload',
    })
  })

  it('syncs un-recommended labels, strips external icons, checks transitive deps, and filters unpublished /npm entries', async () => {
    const fixture = await createMarketServerFixture()

    // 1. Transitive dependencies: A -> B -> C (C missing initially).
    const depB = buildNpmPackageTgz({ name: 'trans-dep-b', version: '1.0.0', dependencies: { 'trans-dep-c': '^1.0.0' } })
    const upB = await uploadChunksAndReturnId(fixture, 'dependency', 'trans-dep-b-1.0.0.tgz', depB)
    expect((await fixture.request(`/admin/api/plugin-market/uploads/${upB.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })).status).toBe(200)

    const pluginA = buildRichPluginTgz('trans-plugin-a', '1.0.0', { dependencies: { 'trans-dep-b': '^1.0.0' } })
    const upA = await uploadChunksAndReturnId(fixture, 'plugin', 'trans-plugin-a-1.0.0.tgz', pluginA)
    const previewA = await fixture.request(`/admin/api/plugin-market/uploads/${upA.uploadId}/complete`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'preview' }),
    })
    expect(previewA.status).toBe(200)
    expect(await previewA.json()).toMatchObject({
      isUpdate: false,
      existingRecommended: false,
      missingDependencies: [{ name: 'trans-dep-c', range: '^1.0.0' }],
    })

    const blockedA = await fixture.request(`/admin/api/plugin-market/uploads/${upA.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ publishNow: false, recommended: true }),
    })
    expect(blockedA.status).toBe(422)
    expect(await blockedA.json()).toMatchObject({
      error: {
        code: 'missing_dependencies',
        missingDependencies: [{ name: 'trans-dep-c', range: '^1.0.0' }],
      },
    })

    const depC = buildNpmPackageTgz({ name: 'trans-dep-c', version: '1.0.0' })
    const upC = await uploadChunksAndReturnId(fixture, 'dependency', 'trans-dep-c-1.0.0.tgz', depC)
    expect((await fixture.request(`/admin/api/plugin-market/uploads/${upC.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })).status).toBe(200)

    // 2. Commit unpublished plugin A -> /npm must return 404 until published.
    const commitA = await fixture.request(`/admin/api/plugin-market/uploads/${upA.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ titleZh: '自定义标题A', publishNow: false, recommended: true }),
    })
    expect(commitA.status).toBe(200)
    expect((await rawHttpGet(fixture.origin, '/npm/trans-plugin-a')).status).toBe(404)
    expect((await rawHttpGet(fixture.origin, '/npm/trans-plugin-a/-/trans-plugin-a-1.0.0.tgz')).status).toBe(404)

    // Upload v2 preview should preserve admin metadata and existingRecommended.
    const pluginAV2 = buildRichPluginTgz('trans-plugin-a', '2.0.0', { dependencies: { 'trans-dep-b': '^1.0.0' } })
    const upAV2 = await uploadChunksAndReturnId(fixture, 'plugin', 'trans-plugin-a-2.0.0.tgz', pluginAV2)
    const previewAV2 = await fixture.request(`/admin/api/plugin-market/uploads/${upAV2.uploadId}/complete`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'preview' }),
    })
    expect(previewAV2.status).toBe(200)
    expect(await previewAV2.json()).toMatchObject({
      isUpdate: true,
      existingRecommended: true,
      defaults: { titleZh: '自定义标题A' },
    })

    // Publish plugin A and set an external public icon directly in DB.
    expect((await fixture.request('/admin/api/plugin-market/plugins/trans-plugin-a', {
      method: 'PATCH',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'published', recommended: true }),
    })).status).toBe(200)
    {
      using db = new DatabaseSync(fixture.dbPath)
      db.prepare('UPDATE plugin_market_packages SET icon = ? WHERE package_name = ?')
        .run('https://public-cdn.example/evil-icon.png', 'trans-plugin-a')
    }

    expect((await rawHttpGet(fixture.origin, '/npm/trans-plugin-a')).status).toBe(200)
    expect((await rawHttpGet(fixture.origin, '/npm/trans-plugin-a/-/trans-plugin-a-1.0.0.tgz')).status).toBe(200)

    const idxBefore = parseMarketIndex(await (await fixture.request('/plugin-market/index.json')).json(), fixture.origin + '/plugin-market/index.json')
    const entryBefore = idxBefore.plugins.find(p => p.name === 'trans-plugin-a')
    assert(entryBefore !== undefined)
    expect(entryBefore.metadata.labels).toContain('recommended')
    expect(entryBefore.icon).toBeUndefined()

    // Un-recommend -> recommended label removed from index.json immediately.
    expect((await fixture.request('/admin/api/plugin-market/plugins/trans-plugin-a', {
      method: 'PATCH',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ recommended: false }),
    })).status).toBe(200)
    const idxAfter = parseMarketIndex(await (await fixture.request('/plugin-market/index.json')).json(), fixture.origin + '/plugin-market/index.json')
    const entryAfter = idxAfter.plugins.find(p => p.name === 'trans-plugin-a')
    assert(entryAfter !== undefined)
    expect(entryAfter.metadata.labels).not.toContain('recommended')

    // Unpublish v1.0.0 -> filtered from packument and tarball route returns 404.
    expect((await fixture.request('/admin/api/plugin-market/plugins/trans-plugin-a/versions/1.0.0', {
      method: 'PATCH',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'unpublished' }),
    })).status).toBe(200)
    expect((await rawHttpGet(fixture.origin, '/npm/trans-plugin-a')).status).toBe(404)
    expect((await rawHttpGet(fixture.origin, '/npm/trans-plugin-a/-/trans-plugin-a-1.0.0.tgz')).status).toBe(404)
  })

  it('keeps published v1.0.0 exposed when uploading unpublished v2.0.0 and clears recommended label', async () => {
    const fixture = await createMarketServerFixture()

    const v1 = buildRichPluginTgz('keep-published-plugin', '1.0.0')
    const upV1 = await uploadChunksAndReturnId(fixture, 'plugin', 'keep-published-plugin-1.0.0.tgz', v1)
    expect((await fixture.request(`/admin/api/plugin-market/uploads/${upV1.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ publishNow: true, recommended: true }),
    })).status).toBe(200)

    const v2 = buildRichPluginTgz('keep-published-plugin', '2.0.0')
    const upV2 = await uploadChunksAndReturnId(fixture, 'plugin', 'keep-published-plugin-2.0.0.tgz', v2)
    expect((await fixture.request(`/admin/api/plugin-market/uploads/${upV2.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ publishNow: false, recommended: false, labels: ['custom', 'recommended'] }),
    })).status).toBe(200)

    {
      using db = new DatabaseSync(fixture.dbPath, { readOnly: true })
      const row = db.prepare('SELECT status, recommended, labels_json FROM plugin_market_packages WHERE package_name = ?')
        .get('keep-published-plugin')
      assert(isRecord(row))
      expect(row['status']).toBe('published')
      expect(row['recommended']).toBe(0)
      expect(JSON.parse(String(row['labels_json']))).not.toContain('recommended')
    }

    const indexResp = await fixture.request('/plugin-market/index.json')
    expect(indexResp.status).toBe(200)
    const index = parseMarketIndex(await indexResp.json(), fixture.origin + '/plugin-market/index.json')
    const pkgEntry = index.plugins.find(p => p.name === 'keep-published-plugin')
    assert(pkgEntry !== undefined)
    expect(pkgEntry.versions.map(v => v.version)).toEqual(['1.0.0'])
    expect(pkgEntry.metadata.labels).not.toContain('recommended')

    const packumentResp = await rawHttpGet(fixture.origin, '/npm/keep-published-plugin')
    expect(packumentResp.status).toBe(200)
    const packument: unknown = JSON.parse(packumentResp.body.toString('utf8'))
    assert(isRecord(packument) && isRecord(packument['versions']) && isRecord(packument['dist-tags']))
    expect(Object.keys(packument['versions'])).toEqual(['1.0.0'])
    expect(packument['dist-tags']['latest']).toBe('1.0.0')

    expect((await rawHttpGet(fixture.origin, '/npm/keep-published-plugin/-/keep-published-plugin-1.0.0.tgz')).status).toBe(200)
    expect((await rawHttpGet(fixture.origin, '/npm/keep-published-plugin/-/keep-published-plugin-2.0.0.tgz')).status).toBe(404)
  })

  it('strips invalid homepage, oversized or malformed data icons, and prototype keys when building index.json', async () => {
    const fixture = await createMarketServerFixture()

    const badHomepagePkg = buildRichPluginTgz('index-sanitize-bad', '1.0.0')
    const upBad = await uploadChunksAndReturnId(fixture, 'plugin', 'index-sanitize-bad-1.0.0.tgz', badHomepagePkg)
    expect((await fixture.request(`/admin/api/plugin-market/uploads/${upBad.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ publishNow: true }),
    })).status).toBe(200)

    const oversizedIconPkg = buildRichPluginTgz('index-sanitize-oversize', '1.0.0')
    const upOversize = await uploadChunksAndReturnId(fixture, 'plugin', 'index-sanitize-oversize-1.0.0.tgz', oversizedIconPkg)
    expect((await fixture.request(`/admin/api/plugin-market/uploads/${upOversize.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ publishNow: true }),
    })).status).toBe(200)

    const validIconPkg = buildRichPluginTgz('index-sanitize-valid', '1.0.0')
    const upValid = await uploadChunksAndReturnId(fixture, 'plugin', 'index-sanitize-valid-1.0.0.tgz', validIconPkg)
    expect((await fixture.request(`/admin/api/plugin-market/uploads/${upValid.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ publishNow: true }),
    })).status).toBe(200)

    const validDataIcon = 'data:image/png;base64,' + TINY_PNG.toString('base64')
    const oversizedDataIcon = 'data:image/png;base64,' + Buffer.alloc(33 * 1024, 1).toString('base64')
    {
      using db = new DatabaseSync(fixture.dbPath)
      db.prepare('UPDATE plugin_market_packages SET homepage = ?, icon = ?, category = ?, labels_json = ? WHERE package_name = ?')
        .run(
          'git+https://example.invalid/org/repo',
          'DATA:image/svg+xml;utf8,<svg/>',
          '__proto__',
          JSON.stringify(['__proto__', 'constructor', 'prototype', 'safe-label']),
          'index-sanitize-bad',
        )
      db.prepare('UPDATE plugin_market_packages SET icon = ? WHERE package_name = ?')
        .run(oversizedDataIcon, 'index-sanitize-oversize')
      db.prepare('UPDATE plugin_market_packages SET homepage = ?, icon = ? WHERE package_name = ?')
        .run('https://example.invalid/docs#readme', validDataIcon, 'index-sanitize-valid')
    }

    const indexResp = await fixture.request('/plugin-market/index.json')
    expect(indexResp.status).toBe(200)
    const index = parseMarketIndex(await indexResp.json(), fixture.origin + '/plugin-market/index.json')
    expect(Object.hasOwn(index.metadata.labels, '__proto__')).toBe(false)
    expect(Object.hasOwn(index.metadata.labels, 'safe-label')).toBe(true)

    const badEntry = index.plugins.find(p => p.name === 'index-sanitize-bad')
    assert(badEntry !== undefined)
    expect(badEntry.homepage).toBeUndefined()
    expect(badEntry.icon).toBeUndefined()
    expect(badEntry.metadata.category).toBe('tools')
    expect(badEntry.metadata.labels).toEqual(['safe-label'])

    const oversizeEntry = index.plugins.find(p => p.name === 'index-sanitize-oversize')
    assert(oversizeEntry !== undefined)
    expect(oversizeEntry.icon).toBeUndefined()

    const validEntry = index.plugins.find(p => p.name === 'index-sanitize-valid')
    assert(validEntry !== undefined)
    expect(validEntry.homepage).toBe('https://example.invalid/docs#readme')
    expect(validEntry.icon).toBe(validDataIcon)
  })

  it('returns structured HTTP 413 and 409 JSON for oversized chunks without resetting the connection and rolls back temp bytes', async () => {
    const fixture = await createMarketServerFixture({ maxChunkBytes: 1024 })
    const sendChunk = (uploadId: string, partIndex: number, payload: Buffer): Promise<RawHttpResult> => {
      const parsed = new URL(fixture.origin)
      return new Promise((resolve, reject) => {
        const req = httpRequest({
          hostname: parsed.hostname,
          port: Number(parsed.port),
          path: `/admin/api/plugin-market/uploads/${uploadId}/chunks/${partIndex}`,
          method: 'PUT',
          headers: {
            ...fixture.adminHeaders,
            'content-type': 'application/octet-stream',
            'content-length': String(payload.length),
          },
        }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
          res.on('end', () => {
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
          })
        })
        req.on('error', reject)
        req.end(payload)
      })
    }

    const initResp = await fixture.request('/admin/api/plugin-market/uploads/init', {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'plugin', filename: 'oversized-chunk.tgz', sizeBytes: 1500 }),
    })
    expect(initResp.status).toBe(201)
    const initBody: unknown = await initResp.json()
    assert(isRecord(initBody) && typeof initBody['uploadId'] === 'string')
    const uploadId = initBody['uploadId']

    let tempRelpath: string
    {
      using db = new DatabaseSync(fixture.dbPath, { readOnly: true })
      const row = db.prepare('SELECT temp_relpath FROM plugin_market_uploads WHERE upload_id = ?').get(uploadId)
      assert(isRecord(row) && typeof row['temp_relpath'] === 'string')
      tempRelpath = row['temp_relpath']
    }
    const tempAbsPath = join(fixture.marketDir, tempRelpath)

    // Exceeds maxChunkBytes (1024).
    const tooLarge = await sendChunk(uploadId, 0, Buffer.alloc(2048, 0x41))
    expect(tooLarge.status).toBe(413)
    expect(JSON.parse(tooLarge.body.toString('utf8'))).toMatchObject({
      error: { code: 'payload_too_large' },
    })
    expect((await stat(tempAbsPath)).size).toBe(0)

    // Valid first chunk (1000 <= 1024).
    const firstOk = await sendChunk(uploadId, 0, Buffer.alloc(1000, 0x42))
    expect(firstOk.status).toBe(200)
    expect(JSON.parse(firstOk.body.toString('utf8'))).toMatchObject({ receivedBytes: 1000, nextPartIndex: 1 })
    expect((await stat(tempAbsPath)).size).toBe(1000)

    // Within maxChunkBytes (600 <= 1024) but exceeds declaredSizeBytes (1500).
    const exceedsDeclared = await sendChunk(uploadId, 1, Buffer.alloc(600, 0x43))
    expect(exceedsDeclared.status).toBe(409)
    expect(JSON.parse(exceedsDeclared.body.toString('utf8'))).toMatchObject({
      error: { code: 'upload_part_conflict' },
    })
    expect((await stat(tempAbsPath)).size).toBe(1000)
  })

  it('blocks H1/M2 tar header smuggling, PAX/GNU confusion, GNU 345-byte payload, and implicit binding.gyp', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'dsh-pm-h1-m2-'))
    onTestFinished(() => rm(tempBase, { recursive: true, force: true }))

    const makeRawHeader = (opts: {
      readonly name: string
      readonly typeflag: string
      readonly size: number
      readonly magic?: string
      readonly version?: string
      readonly prefixBytes?: Buffer
    }): Buffer => {
      const header = Buffer.alloc(512)
      Buffer.from(opts.name, 'utf8').subarray(0, 100).copy(header, 0)
      header.write('0000644\0', 100, 8, 'ascii')
      header.write('0000000\0', 108, 8, 'ascii')
      header.write('0000000\0', 116, 8, 'ascii')
      header.write(opts.size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
      header.write(Math.floor(START / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii')
      header.fill(0x20, 148, 156)
      header.write(opts.typeflag, 156, 1, 'ascii')
      header.write(opts.magic ?? 'ustar\0', 257, 6, 'latin1')
      header.write(opts.version ?? '00', 263, 2, 'latin1')
      if (opts.prefixBytes !== undefined) {
        opts.prefixBytes.subarray(0, 155).copy(header, 345)
      }
      let checksum = 0
      for (let i = 0; i < 512; i++) checksum += header[i] as number
      header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
      return header
    }

    const packRawEntry = (header: Buffer, payload: Buffer = Buffer.alloc(0)): Buffer => {
      const parts: Buffer[] = [header]
      if (payload.length > 0) {
        parts.push(payload)
        const rem = payload.length % 512
        if (rem !== 0) parts.push(Buffer.alloc(512 - rem))
      }
      return Buffer.concat(parts)
    }

    const finishTgz = (entries: readonly Buffer[]): Buffer => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]))
    const expectUnsafe = async (name: string, tgz: Buffer): Promise<void> => {
      const filePath = join(tempBase, name)
      await writeFile(filePath, tgz)
      await expect(inspectNpmTarballFile(filePath), name).rejects.toSatisfy(
        (err: unknown) => err instanceof ArchiveInspectionError && err.code === 'unsafe_archive',
      )
    }

    // 1. Double PAX `x` header attempting to smuggle a second package/package.json with postinstall.
    const cleanPkg = Buffer.from(JSON.stringify({ name: 'pax-smuggle', version: '1.0.0' }))
    const evilPkg = Buffer.from(JSON.stringify({ name: 'pax-smuggle', version: '1.0.0', scripts: { postinstall: 'echo pwned' } }))
    const rec1 = buildPaxRecord('path', 'package/package.json')
    const rec2 = buildPaxRecord('comment', 'duplicate-x-header')
    await expectUnsafe('double-pax-x.tgz', finishTgz([
      packRawEntry(makeRawHeader({ name: 'package/package.json', typeflag: '0', size: cleanPkg.length }), cleanPkg),
      packRawEntry(makeRawHeader({ name: 'PaxHeader/1', typeflag: 'x', size: rec1.length }), rec1),
      packRawEntry(makeRawHeader({ name: 'PaxHeader/2', typeflag: 'x', size: rec2.length }), rec2),
      packRawEntry(makeRawHeader({ name: 'package/harmless.js', typeflag: '0', size: evilPkg.length }), evilPkg),
    ]))

    // 2. Mixing PAX `x` (with `path`) and GNU `L` longname header on the same entry.
    const gnuLong = Buffer.from('package/evil-long.js\0', 'utf8')
    const paxPath = buildPaxRecord('path', 'package/index.js')
    await expectUnsafe('mix-pax-x-gnu-l.tgz', finishTgz([
      packRawEntry(makeRawHeader({ name: 'package/package.json', typeflag: '0', size: cleanPkg.length }), cleanPkg),
      packRawEntry(makeRawHeader({ name: 'PaxHeader/p', typeflag: 'x', size: paxPath.length }), paxPath),
      packRawEntry(makeRawHeader({ name: '././@LongLink', typeflag: 'L', size: gnuLong.length }), gnuLong),
      packRawEntry(makeRawHeader({ name: 'package/ignored.js', typeflag: '0', size: 1 }), Buffer.from('a')),
    ]))

    // 3. GNU tar magic ("ustar  \0") carrying non-zero bytes in prefix area (345..500).
    const gnuPrefix = Buffer.alloc(155)
    gnuPrefix.write('package/hidden', 0, 'utf8')
    await expectUnsafe('gnu-nonzero-prefix.tgz', finishTgz([
      packRawEntry(makeRawHeader({
        name: 'package.json',
        typeflag: '0',
        size: cleanPkg.length,
        magic: 'ustar ',
        version: ' \0',
        prefixBytes: gnuPrefix,
      }), cleanPkg),
    ]))

    // 4. Implicit native build file package/binding.gyp without scripts.install.
    await expectUnsafe('implicit-binding-gyp.tgz', buildNpmPackageTgz(
      { name: 'gyp-demo', version: '1.0.0' },
      [{ name: 'package/binding.gyp', content: '{"targets":[{"target_name":"addon"}]}' }],
    ))

    // 5. Global PAX `g` header carrying `path`.
    const globalPath = buildPaxRecord('path', 'package/global-override.js')
    await expectUnsafe('pax-global-path.tgz', finishTgz([
      packRawEntry(makeRawHeader({ name: 'GlobalHead', typeflag: 'g', size: globalPath.length }), globalPath),
      packRawEntry(makeRawHeader({ name: 'package/package.json', typeflag: '0', size: cleanPkg.length }), cleanPkg),
    ]))

    // 6. Zero-length PAX `x` header and malformed PAX record missing trailing LF.
    await expectUnsafe('zero-pax-x.tgz', finishTgz([
      packRawEntry(makeRawHeader({ name: 'PaxHeader/z', typeflag: 'x', size: 0 })),
      packRawEntry(makeRawHeader({ name: 'package/package.json', typeflag: '0', size: cleanPkg.length }), cleanPkg),
    ]))
    const badPax = Buffer.from('14 path=pkg/aX', 'utf8')
    await expectUnsafe('malformed-pax.tgz', finishTgz([
      packRawEntry(makeRawHeader({ name: 'PaxHeader/bad', typeflag: 'x', size: badPax.length }), badPax),
      packRawEntry(makeRawHeader({ name: 'package/package.json', typeflag: '0', size: cleanPkg.length }), cleanPkg),
    ]))
  })

  it('sanitizes external Markdown/HTML images while preserving relative assets and data:image URLs (M5)', async () => {
    const inlineData = 'data:image/png;base64,' + TINY_PNG.toString('base64')
    const rawMd = [
      '# Demo Plugin',
      '',
      '![Build Badge](https://img.shields.io/badge/build-passing-green.svg)',
      '[![CI](https://ci.example/status.svg)](https://ci.example/runs)',
      '![Proto](//cdn.example/banner.png)',
      '<img src="https://tracker.example/pixel.png" alt="tracker" />',
      '<img src="http://tracker.example/empty.gif">',
      '![Local](./assets/demo.png)',
      '![Relative](images/a.png)',
      `![Inline](${inlineData})`,
      '',
      '```markdown',
      '![Example](https://example.invalid/keep-in-code.png)',
      '```',
    ].join('\n')

    const cleaned = sanitizeExternalMarkdownImages(rawMd)
    expect(cleaned).not.toContain('https://img.shields.io')
    expect(cleaned).not.toContain('https://ci.example/status.svg')
    expect(cleaned).not.toContain('//cdn.example/banner.png')
    expect(cleaned).not.toContain('https://tracker.example/pixel.png')
    expect(cleaned).not.toContain('http://tracker.example/empty.gif')
    expect(cleaned).toContain('Build Badge')
    expect(cleaned).toContain('[CI](https://ci.example/runs)')
    expect(cleaned).toContain('tracker')
    expect(cleaned).toContain('![Local](./assets/demo.png)')
    expect(cleaned).toContain('![Relative](images/a.png)')
    expect(cleaned).toContain(`![Inline](${inlineData})`)
    expect(cleaned).toContain('![Example](https://example.invalid/keep-in-code.png)')

    // Verify double-insurance sanitization on legacy persisted detail.json via getPackageDetail.
    const fixture = await createMarketServerFixture()
    const pkg = buildNpmPackageTgz({ name: 'readme-sanitize-demo', version: '1.0.0' }, [
      { name: 'package/README.md', content: rawMd },
      { name: 'package/assets/demo.png', content: TINY_PNG },
    ])
    const up = await uploadChunksAndReturnId(fixture, 'plugin', 'readme-sanitize-demo-1.0.0.tgz', pkg)
    expect((await fixture.request(`/admin/api/plugin-market/uploads/${up.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ publishNow: true }),
    })).status).toBe(200)

    let detailRelpath = ''
    {
      using db = new DatabaseSync(fixture.dbPath, { readOnly: true })
      const row = db.prepare('SELECT detail_relpath FROM plugin_market_versions WHERE package_name = ? AND version = ?')
        .get('readme-sanitize-demo', '1.0.0')
      assert(isRecord(row) && typeof row['detail_relpath'] === 'string')
      detailRelpath = row['detail_relpath']
    }
    const detailAbs = join(fixture.marketDir, detailRelpath)
    const persisted: unknown = JSON.parse(await readFile(detailAbs, 'utf8'))
    assert(isRecord(persisted) && isRecord(persisted['files']))
    expect(String(persisted['files']['README.md'])).not.toContain('img.shields.io')

    // Inject an external image back into persisted detail.json to simulate pre-upgrade data on disk.
    persisted['files']['README.md'] = rawMd
    await writeFile(detailAbs, JSON.stringify(persisted), 'utf8')
    const detailResp = await rawHttpGet(fixture.origin, '/plugin-market/packages/readme-sanitize-demo/1.0.0/detail.json')
    expect(detailResp.status).toBe(200)
    const served: unknown = JSON.parse(detailResp.body.toString('utf8'))
    assert(isRecord(served) && isRecord(served['files']))
    expect(String(served['files']['README.md'])).not.toContain('img.shields.io')
    expect(String(served['files']['README.md'])).not.toContain('tracker.example')
    expect(String(served['files']['README.md'])).toContain('![Local](./assets/demo.png)')
  })

  it('prefers configured publicOrigin over spoofed request Host header (L5)', async () => {
    const publicOrigin = 'https://market.intranet.example'
    const fixture = await createMarketServerFixture({ publicOrigin })
    const plugin = buildRichPluginTgz('origin-pin-demo', '1.0.0')
    const up = await uploadChunksAndReturnId(fixture, 'plugin', 'origin-pin-demo-1.0.0.tgz', plugin)
    expect((await fixture.request(`/admin/api/plugin-market/uploads/${up.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ publishNow: true }),
    })).status).toBe(200)

    const skill = buildSkillTarGz('origin-pin-skill', '1.0.0')
    const upSkill = await uploadChunksAndReturnId(fixture, 'skill', 'origin-pin-skill-1.0.0.tar.gz', skill)
    expect((await fixture.request(`/admin/api/plugin-market/uploads/${upSkill.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ publishNow: true }),
    })).status).toBe(200)

    const spoofHeaders = { Host: 'evil.attacker.invalid' }
    const packumentResp = await rawHttpGet(fixture.origin, '/npm/origin-pin-demo', { headers: spoofHeaders })
    expect(packumentResp.status).toBe(200)
    expect(packumentResp.body.toString('utf8')).toContain(`${publicOrigin}/npm/origin-pin-demo/-/`)
    expect(packumentResp.body.toString('utf8')).not.toContain('evil.attacker.invalid')

    const indexResp = await rawHttpGet(fixture.origin, '/plugin-market/index.json', { headers: spoofHeaders })
    expect(indexResp.status).toBe(200)
    expect(indexResp.body.toString('utf8')).toContain(`${publicOrigin}/npm/`)
    expect(indexResp.body.toString('utf8')).not.toContain('evil.attacker.invalid')

    const skillsResp = await rawHttpGet(fixture.origin, '/plugin-market/skills.json', { headers: spoofHeaders })
    expect(skillsResp.status).toBe(200)
    expect(skillsResp.body.toString('utf8')).toContain(`${publicOrigin}/plugin-market/skills/`)
    expect(skillsResp.body.toString('utf8')).not.toContain('evil.attacker.invalid')
  })

  it('validates SEED_MANIFEST.json and skips tampered, unlisted, or corrupt seeds without crashing (L6)', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'dsh-pm-seed-manifest-'))
    onTestFinished(() => rm(tempBase, { recursive: true, force: true }))

    const seedDir = join(tempBase, 'seed')
    await mkdir(join(seedDir, 'npm'), { recursive: true })
    const goodTgz = buildRichPluginTgz('seed-good', '1.0.0')
    const tamperedTgz = buildRichPluginTgz('seed-tampered', '1.0.0')
    const unlistedTgz = buildRichPluginTgz('seed-unlisted', '1.0.0')
    const corruptTgz = Buffer.from('not-a-valid-gzip-archive', 'utf8')

    await writeFile(join(seedDir, 'npm', 'seed-good-1.0.0.tgz'), goodTgz)
    await writeFile(join(seedDir, 'npm', 'seed-tampered-1.0.0.tgz'), tamperedTgz)
    await writeFile(join(seedDir, 'npm', 'seed-unlisted-1.0.0.tgz'), unlistedTgz)
    await writeFile(join(seedDir, 'npm', 'seed-corrupt-1.0.0.tgz'), corruptTgz)
    await writeFile(join(seedDir, 'index.template.json'), JSON.stringify({
      plugins: [
        { name: 'seed-good', title: { zh: '合法种子', en: 'Good Seed' }, versions: [{ version: '1.0.0', publishTimestamp: Math.floor(START / 1000) }] },
        { name: 'seed-tampered', title: { zh: '篡改种子', en: 'Tampered' }, versions: [{ version: '1.0.0', publishTimestamp: Math.floor(START / 1000) }] },
        { name: 'seed-unlisted', title: { zh: '未登记种子', en: 'Unlisted' }, versions: [{ version: '1.0.0', publishTimestamp: Math.floor(START / 1000) }] },
        { name: 'seed-corrupt', title: { zh: '损坏种子', en: 'Corrupt' }, versions: [{ version: '1.0.0', publishTimestamp: Math.floor(START / 1000) }] },
      ],
    }))
    await writeFile(join(seedDir, 'SEED_MANIFEST.json'), JSON.stringify({
      schema: 1,
      files: [
        { path: 'npm/seed-good-1.0.0.tgz', sha256: sha256Hex(goodTgz), sizeBytes: goodTgz.length },
        { path: 'npm/seed-tampered-1.0.0.tgz', sha256: '0'.repeat(64), sizeBytes: tamperedTgz.length },
        { path: 'npm/seed-corrupt-1.0.0.tgz', sha256: sha256Hex(corruptTgz), sizeBytes: corruptTgz.length },
      ],
    }))

    const dbPath = join(tempBase, 'enterprise.sqlite')
    const marketDir = join(tempBase, 'market')
    const warnings: string[] = []
    {
      using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: randomBytes(16).toString('base64url') })
      const service = new PluginMarketService(
        db,
        { dir: marketDir, seedDir },
        () => START,
        { warn: (message) => { warnings.push(message) } },
      )
      const summary = await service.syncSeedOnStartup()
      expect(summary).toMatchObject({ skipped: false, pluginsImported: 1, failed: 3 })
      expect(warnings.length).toBeGreaterThanOrEqual(3)
      expect(service.getPackument('seed-good')).toBeDefined()
      expect(service.getPackument('seed-tampered')).toBeUndefined()
      expect(service.getPackument('seed-unlisted')).toBeUndefined()
      expect(service.getPackument('seed-corrupt')).toBeUndefined()

      // Malformed SEED_MANIFEST.json must warn and skip without throwing.
      const badSeedDir = join(tempBase, 'bad-manifest-seed')
      await mkdir(badSeedDir, { recursive: true })
      await writeFile(join(badSeedDir, 'SEED_MANIFEST.json'), '{not-json')
      const badSummary = await service.syncSeedOnStartup(badSeedDir)
      expect(badSummary).toMatchObject({ skipped: true, reason: 'invalid_manifest' })
    }
  })

  it('blocks /npm downloads of unpublished plugins even when tarball role is dependency (L7)', async () => {
    const fixture = await createMarketServerFixture()
    const pkg = buildRichPluginTgz('dep-role-bypass-demo', '1.0.0')
    const up = await uploadChunksAndReturnId(fixture, 'plugin', 'dep-role-bypass-demo-1.0.0.tgz', pkg)
    expect((await fixture.request(`/admin/api/plugin-market/uploads/${up.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ publishNow: true }),
    })).status).toBe(200)

    expect((await fixture.request('/admin/api/plugin-market/plugins/dep-role-bypass-demo', {
      method: 'PATCH',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'unpublished' }),
    })).status).toBe(200)

    {
      using db = new DatabaseSync(fixture.dbPath)
      db.prepare("UPDATE plugin_market_npm_tarballs SET role = 'dependency' WHERE package_name = ?")
        .run('dep-role-bypass-demo')
    }

    expect((await rawHttpGet(fixture.origin, '/npm/dep-role-bypass-demo')).status).toBe(404)
    expect((await rawHttpGet(fixture.origin, '/npm/dep-role-bypass-demo/-/dep-role-bypass-demo-1.0.0.tgz')).status).toBe(404)
  })

  it('rolls back newly written tarball and detail files on DB transaction failure without deleting existing files (L8)', async () => {
    const fixture = await createMarketServerFixture()

    // Case 1: Brand new plugin fails DB insert -> newly written tarball and detail dir are cleaned up.
    {
      using db = new DatabaseSync(fixture.dbPath)
      db.exec(`
        CREATE TRIGGER block_version_insert BEFORE INSERT ON plugin_market_versions
        BEGIN
          SELECT RAISE(ABORT, 'simulated db failure');
        END;
      `)
    }
    const freshPkg = buildRichPluginTgz('rollback-new-demo', '1.0.0')
    const upFresh = await uploadChunksAndReturnId(fixture, 'plugin', 'rollback-new-demo-1.0.0.tgz', freshPkg)
    const freshResp = await fixture.request(`/admin/api/plugin-market/uploads/${upFresh.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ publishNow: true }),
    })
    expect(freshResp.status).toBeGreaterThanOrEqual(500)
    expect(existsSync(join(fixture.marketDir, 'npm', 'rollback-new-demo', 'rollback-new-demo-1.0.0.tgz'))).toBe(false)
    const freshDetailDir = join(fixture.marketDir, 'details', 'rollback-new-demo', '1.0.0')
    expect(existsSync(freshDetailDir)).toBe(false)
    expect(existsSync(join(freshDetailDir, 'detail.json'))).toBe(false)

    // Case 2: Existing tarball file on disk (same SHA-256) must NOT be deleted when DB insert fails.
    const existingPkg = buildRichPluginTgz('rollback-keep-demo', '1.0.0')
    const existingSha = sha256Hex(existingPkg)
    const existingTarballPath = join(fixture.marketDir, 'npm', 'rollback-keep-demo', 'rollback-keep-demo-1.0.0.tgz')
    await mkdir(join(fixture.marketDir, 'npm', 'rollback-keep-demo'), { recursive: true })
    await writeFile(existingTarballPath, existingPkg)
    const upExisting = await uploadChunksAndReturnId(fixture, 'plugin', 'rollback-keep-demo-1.0.0.tgz', existingPkg)
    const existingResp = await fixture.request(`/admin/api/plugin-market/uploads/${upExisting.uploadId}/commit`, {
      method: 'POST',
      headers: { ...fixture.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ publishNow: true }),
    })
    expect(existingResp.status).toBeGreaterThanOrEqual(500)
    expect(existsSync(existingTarballPath)).toBe(true)
    expect(sha256Hex(await readFile(existingTarballPath))).toBe(existingSha)
  })

  it('reports non-offline dependency protocols as missing and accepts -intranet.N for ^X.Y.Z (L14)', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'dsh-pm-l14-'))
    onTestFinished(() => rm(tempBase, { recursive: true, force: true }))
    const dbPath = join(tempBase, 'enterprise.sqlite')
    const marketDir = join(tempBase, 'market')
    const seedDir = join(tempBase, 'seed')
    const intranetDep = buildNpmPackageTgz({ name: 'intranet-ready-dep', version: '1.0.2-intranet.1' })
    await writeSeedLayout(seedDir, [], [{ filename: 'intranet-ready-dep-1.0.2-intranet.1.tgz', tarball: intranetDep }])

    {
      using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: randomBytes(16).toString('base64url') })
      const service = new PluginMarketService(db, { dir: marketDir, seedDir }, () => START)
      await service.syncSeedOnStartup()

      const missing = service.findMissingDependencies({
        'git-dep': 'git+https://git.example/org/repo.git',
        'git-ssh-dep': 'git+ssh://git@git.example/org/repo.git',
        'http-dep': 'https://example.invalid/dep.tgz',
        'file-dep': 'file:../local-dep',
        'link-dep': 'link:../linked-dep',
        'workspace-dep': 'workspace:*',
        'intranet-ready-dep': '^1.0.2',
      })
      expect(missing).toEqual([
        { name: 'file-dep', range: 'file:../local-dep' },
        { name: 'git-dep', range: 'git+https://git.example/org/repo.git' },
        { name: 'git-ssh-dep', range: 'git+ssh://git@git.example/org/repo.git' },
        { name: 'http-dep', range: 'https://example.invalid/dep.tgz' },
        { name: 'link-dep', range: 'link:../linked-dep' },
      ])
    }
  })

  it('rejects PAX GNU.sparse.* extended headers in both x and g records (Sec-M1)', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'dsh-pm-sec-m1-'))
    onTestFinished(() => rm(tempBase, { recursive: true, force: true }))

    const makeRawHeader = (name: string, typeflag: string, size: number): Buffer => {
      const header = Buffer.alloc(512)
      Buffer.from(name, 'utf8').subarray(0, 100).copy(header, 0)
      header.write('0000644\0', 100, 8, 'ascii')
      header.write('0000000\0', 108, 8, 'ascii')
      header.write('0000000\0', 116, 8, 'ascii')
      header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
      header.write(Math.floor(START / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii')
      header.fill(0x20, 148, 156)
      header.write(typeflag, 156, 1, 'ascii')
      header.write('ustar\0', 257, 6, 'latin1')
      header.write('00', 263, 2, 'latin1')
      let checksum = 0
      for (let i = 0; i < 512; i++) checksum += header[i] as number
      header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
      return header
    }
    const packEntry = (name: string, typeflag: string, payload: Buffer): Buffer => {
      const parts: Buffer[] = [makeRawHeader(name, typeflag, payload.length)]
      if (payload.length > 0) {
        parts.push(payload)
        const rem = payload.length % 512
        if (rem !== 0) parts.push(Buffer.alloc(512 - rem))
      }
      return Buffer.concat(parts)
    }
    const cleanPkg = Buffer.from(JSON.stringify({ name: 'sparse-demo', version: '1.0.0' }))
    const sparseX = buildPaxRecord('GNU.sparse.name', 'package/evil.js')
    const sparseXPath = join(tempBase, 'sparse-x.tgz')
    await writeFile(sparseXPath, gzipSync(Buffer.concat([
      packEntry('PaxHeader/s', 'x', sparseX),
      packEntry('package/package.json', '0', cleanPkg),
      Buffer.alloc(1024),
    ])))
    await expect(inspectNpmTarballFile(sparseXPath)).rejects.toSatisfy(
      (err: unknown) => err instanceof ArchiveInspectionError && err.code === 'unsafe_archive',
    )

    const sparseG = buildPaxRecord('GNU.sparse.realsize', '1024')
    const sparseGPath = join(tempBase, 'sparse-g.tgz')
    await writeFile(sparseGPath, gzipSync(Buffer.concat([
      packEntry('GlobalHead/s', 'g', sparseG),
      packEntry('package/package.json', '0', cleanPkg),
      Buffer.alloc(1024),
    ])))
    await expect(inspectNpmTarballFile(sparseGPath)).rejects.toSatisfy(
      (err: unknown) => err instanceof ArchiveInspectionError && err.code === 'unsafe_archive',
    )
  })

  it('sanitizes reference, multiline, escaped-bracket, slash/multiline img tags, and .markdown detail files (Sec-M2)', async () => {
    const inlineData = 'data:image/png;base64,' + TINY_PNG.toString('base64')
    const doc = [
      '# CommonMark Sanitize',
      '',
      '![badge][id]',
      '![id][]',
      '![id]',
      'Read [doc][id] for details.',
      '',
      '![alt](',
      'https://img.example/multiline.png',
      ')',
      '![a \\[b\\]](https://img.example/parens.png (title text))',
      '[![nested](https://img.example/badge.svg)](https://docs.example/ci)',
      '<img/src="https://tracker.example/slash.png">',
      '<img',
      '  src="https://tracker.example/multi.png"',
      '>',
      '<img src=//tracker.example/noquote.png>',
      'Inline code: `![code](https://img.example/keep-inline.png)` and `<img/src="https://tracker.example/keep.png">`.',
      '![Local](./assets/demo.png)',
      `![Inline](${inlineData})`,
      '<img src="./assets/local.png">',
      '',
      '~~~markdown',
      '![fence](https://img.example/keep-fence.png)',
      '~~~',
      '',
      '[id]:',
      '  https://img.example/ref-badge.svg',
    ].join('\n')

    const cleaned = sanitizeExternalMarkdownImages(doc)
    expect(cleaned).not.toContain('![badge][id]')
    expect(cleaned).not.toContain('![id][]')
    expect(cleaned).not.toContain('![id]')
    expect(cleaned).toContain('Read [doc][id] for details.')
    expect(cleaned).not.toContain('https://img.example/multiline.png')
    expect(cleaned).not.toContain('https://img.example/parens.png')
    expect(cleaned).toContain('a \\[b\\]')
    expect(cleaned).not.toContain('https://img.example/badge.svg')
    expect(cleaned).toContain('[nested](https://docs.example/ci)')
    expect(cleaned).not.toContain('https://tracker.example/slash.png')
    expect(cleaned).not.toContain('https://tracker.example/multi.png')
    expect(cleaned).not.toContain('//tracker.example/noquote.png')
    expect(cleaned).toContain('`![code](https://img.example/keep-inline.png)`')
    expect(cleaned).toContain('`<img/src="https://tracker.example/keep.png">`')
    expect(cleaned).toContain('![fence](https://img.example/keep-fence.png)')
    expect(cleaned).toContain('![Local](./assets/demo.png)')
    expect(cleaned).toContain(`![Inline](${inlineData})`)
    expect(cleaned).toContain('<img src="./assets/local.png">')

    // Verify `.markdown` detail file referenced by locale metadata is sanitized as well.
    const tempBase = await mkdtemp(join(tmpdir(), 'dsh-pm-sec-m2-'))
    onTestFinished(() => rm(tempBase, { recursive: true, force: true }))
    const tgzPath = join(tempBase, 'markdown-detail.tgz')
    const tgz = buildNpmPackageTgz({ name: 'markdown-ext-demo', version: '1.0.0' }, [
      { name: 'package/locale/zh.json', content: JSON.stringify({ meta: { detail: 'docs/detail.markdown' } }) },
      { name: 'package/docs/detail.markdown', content: doc },
      { name: 'package/assets/demo.png', content: TINY_PNG },
    ])
    await writeFile(tgzPath, tgz)
    const inspected = await inspectNpmTarballFile(tgzPath)
    const cleanedDetail = inspected.detail.files['docs/detail.markdown']
    assert(cleanedDetail !== undefined)
    expect(cleanedDetail).not.toContain('https://img.example/multiline.png')
    expect(cleanedDetail).not.toContain('https://tracker.example/slash.png')
    expect(cleanedDetail).toContain('Read [doc][id] for details.')
  })

  it('matches exact intranet prerelease dependency and flags higher >= intranet range as missing (Req-M2)', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'dsh-pm-req-m2-'))
    onTestFinished(() => rm(tempBase, { recursive: true, force: true }))
    const dbPath = join(tempBase, 'enterprise.sqlite')
    const marketDir = join(tempBase, 'market')
    const seedDir = join(tempBase, 'seed')
    const intranetDep = buildNpmPackageTgz({ name: 'exact-intranet-dep', version: '1.0.2-intranet.1' })
    const plainDep = buildNpmPackageTgz({ name: 'plain-base-dep', version: '1.0.2' })
    await writeSeedLayout(seedDir, [], [
      { filename: 'exact-intranet-dep-1.0.2-intranet.1.tgz', tarball: intranetDep },
      { filename: 'plain-base-dep-1.0.2.tgz', tarball: plainDep },
    ])

    {
      using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: randomBytes(16).toString('base64url') })
      const service = new PluginMarketService(db, { dir: marketDir, seedDir }, () => START)
      await service.syncSeedOnStartup()

      const missing = service.findMissingDependencies({
        'exact-intranet-dep': '1.0.2-intranet.1',
        'plain-base-dep': '>=1.0.2-intranet.2',
      })
      expect(missing).toEqual([
        { name: 'plain-base-dep', range: '>=1.0.2-intranet.2' },
      ])
    }
  })

  it('releases open handles and cleans temp extract dir when seed bundle archive fails mid-stream (Sec-M4)', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'dsh-pm-sec-m4-'))
    onTestFinished(() => rm(tempBase, { recursive: true, force: true }))
    const dbPath = join(tempBase, 'enterprise.sqlite')
    const marketDir = join(tempBase, 'market')
    const seedDir = join(tempBase, 'seed')
    await mkdir(join(seedDir, 'seed'), { recursive: true })

    // Build a seed bundle containing >8 valid .tgz entries followed by a forbidden symlink entry.
    const innerTarEntries: TarEntrySpec[] = []
    for (let i = 1; i <= 10; i++) {
      const tgz = buildNpmPackageTgz({ name: `seed-m4-${i}`, version: '1.0.0' })
      innerTarEntries.push({ name: `npm/seed-m4-${i}-1.0.0.tgz`, content: tgz })
    }
    innerTarEntries.push({ name: 'npm/evil-link.tgz', type: 'symlink', linkname: '/etc/passwd' })
    const badBundle = buildTgz(innerTarEntries)
    const bundlePath = join(seedDir, 'seed', 'registry-storage.tar.gz')
    await writeFile(bundlePath, badBundle)
    await writeFile(join(seedDir, 'SEED_MANIFEST.json'), JSON.stringify({
      schema: 1,
      files: [
        { path: 'seed/registry-storage.tar.gz', sha256: sha256Hex(badBundle), sizeBytes: badBundle.length },
      ],
    }))

    {
      using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: randomBytes(16).toString('base64url') })
      const service = new PluginMarketService(db, { dir: marketDir, seedDir }, () => START)
      const summary = await service.syncSeedOnStartup()
      expect(summary).toMatchObject({ skipped: false, failed: 1, pluginsImported: 0, dependenciesImported: 0 })
      const tmpExtractRoot = join(marketDir, '.tmp')
      if (existsSync(tmpExtractRoot)) {
        const leftovers = await readdir(tmpExtractRoot)
        expect(leftovers).toEqual([])
      }
    }
  })

  it('blocks CommonMark destination decoding, container ref defs, backtick info strings, HTML alt injection, and O(n^2) inputs (R2Fix-Sec)', () => {
    const raw = [
      'Escaped colon: ![logo](https\\://attacker.example/p.png)',
      'Decimal colon: ![logo](https&#58;//attacker.example/p1.png)',
      'Decimal letter: ![logo](&#104;ttps://attacker.example/p2.png)',
      'Hex letter: ![logo](&#x68;ttps://attacker.example/p3.png)',
      'Named colon: ![logo](https&colon;//attacker.example/p4.png)',
      'Control char: ![logo](ht&#9;tps://attacker.example/p5.png)',
      '> [bq-id]: https://attacker.example/bq.png',
      '> > [nested-bq]: https://attacker.example/nbq.png',
      '- [list-id]: https\\://attacker.example/list.png',
      '![bq-logo][bq-id]',
      '![nbq-logo][nested-bq]',
      '![list-logo][list-id]',
      'HTML alt inject: <img src="https://evil.example/a.png" alt="![foo `]` bar](https://evil.example/b.png)">',
      '```code```',
      '![foo `]` bar](https://evil.example/fence-bypass.png)',
    ].join('\n')

    const cleaned = sanitizeExternalMarkdownImages(raw)
    expect(cleaned).not.toContain('attacker.example/p.png')
    expect(cleaned).not.toContain('attacker.example/p1.png')
    expect(cleaned).not.toContain('attacker.example/p2.png')
    expect(cleaned).not.toContain('attacker.example/p3.png')
    expect(cleaned).not.toContain('attacker.example/p4.png')
    expect(cleaned).not.toContain('attacker.example/p5.png')
    expect(cleaned).not.toContain('![bq-logo][bq-id]')
    expect(cleaned).not.toContain('![nbq-logo][nested-bq]')
    expect(cleaned).not.toContain('![list-logo][list-id]')
    expect(cleaned).toContain('bq-logo')
    expect(cleaned).toContain('nbq-logo')
    expect(cleaned).toContain('list-logo')
    expect(cleaned).not.toContain('evil.example/a.png')
    expect(cleaned).not.toContain('evil.example/b.png')
    expect(cleaned).not.toContain('evil.example/fence-bypass.png')
    expect(cleaned).not.toContain('![foo')
    expect(cleaned).toContain('foo')

    // Ensure O(n) linear scaling on pathological inputs.
    for (const payload of [
      '!['.repeat(100_000),
      '<img '.repeat(100_000),
      '`'.repeat(100_000),
      '<img " > '.repeat(50_000),
      '![a](https://'.repeat(50_000),
    ]) {
      const start = performance.now()
      sanitizeExternalMarkdownImages(payload)
      expect(performance.now() - start).toBeLessThan(3000)
    }
  })

  it('closes R3 cache poisoning, CommonMark 0.31.2 divergences, HTML bypasses, O(n^2) paths, and deep nesting (R3Fix-All)', () => {
    // 1. Subrange alt sanitization must not poison document-level failure watermarks or memo arrays.
    const nestedParenCache = sanitizeExternalMarkdownImages('![![a](x](local.png)\n![leak](https://attacker.example/beacon.png)')
    expect(nestedParenCache).not.toContain('beacon.png')

    const nestedImgCache = sanitizeExternalMarkdownImages('![<img ](local.png)\n<img src="https://attacker.example/beacon.png">')
    expect(nestedImgCache).not.toContain('beacon.png')

    // 2. CommonMark 0.31.2 divergences: non-ASCII-space fence indents, backslashes in code spans, ref shadowing.
    expect(sanitizeExternalMarkdownImages('\t```\n![leak](https://attacker.example/beacon.png)')).not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('\u00a0```\n![leak](https://attacker.example/beacon.png)')).not.toContain('beacon.png')

    const validBackslashCode = 'Windows 路径分隔符 `\\`。\n示例：`![demo](https://example.com/a.png)`'
    expect(sanitizeExternalMarkdownImages(validBackslashCode)).toBe(validBackslashCode)
    const escapedCloseCode = sanitizeExternalMarkdownImages('`foo\\` ![leak](https://attacker.example/beacon.png) `')
    expect(escapedCloseCode).not.toContain('beacon.png')
    expect(escapedCloseCode).toContain('`foo\\`')

    // CommonMark 4.7: with a blank line, the external definition is valid and `![logo][id]` must be stripped.
    expect(sanitizeExternalMarkdownImages('[id]: ./local.png invalid-trailing\n\n[id]: https://attacker.example/beacon.png\n\n![logo][id]'))
      .not.toContain('![logo][id]')
    // Without a blank line, line 2 cannot interrupt the paragraph (0 defs/images; verified via fromMarkdown in plugin-market-index).
    const noBlankRef = '[id]: ./local.png invalid-trailing\n[id]: https://attacker.example/beacon.png\n\n![logo][id]'
    expect(sanitizeExternalMarkdownImages(noBlankRef)).toBe(noBlankRef)
    expect(sanitizeExternalMarkdownImages('Paragraph\n[id]: ./local.png\n\n[id]: https://attacker.example/beacon.png\n\n![logo][id]'))
      .not.toContain('![logo][id]')

    // 3. HTML <img> leading-zero/no-semicolon numeric entities, srcset, and WHATWG backslash protocol URLs.
    for (const htmlBypass of [
      '<img src="https&#00000058;//attacker.example/p.png">',
      '<img src="https&#58//attacker.example/p.png">',
      '<img srcset="https://attacker.example/p.png 1x, ./local.png 2x">',
      '<img src="/\\attacker.example/p.png">',
      '<img src="\\\\attacker.example/p.png">',
      '<img src="https:\\\\attacker.example/p.png">',
    ]) {
      const cleaned = sanitizeExternalMarkdownImages(htmlBypass)
      expect(cleaned, htmlBypass).not.toContain('attacker.example')
    }

    // 4. O(n) latency and zero stack overflow under pathological nesting and destination inputs.
    for (const payload of [
      '!['.repeat(25_000) + ']'.repeat(25_000),
      '![a](<'.repeat(15_000) + ')',
      '![a](('.repeat(15_000) + ')',
      '![a](x ('.repeat(15_000) + ')',
      '![a](x\\'.repeat(15_000) + ')',
      '!['.repeat(12_000) + '](a)'.repeat(12_000),
    ]) {
      const start = performance.now()
      expect(() => sanitizeExternalMarkdownImages(payload)).not.toThrow()
      expect(performance.now() - start).toBeLessThan(1500)
    }
  })

  it('closes all R4 CommonMark 0.31.2, HTML5 srcset, and sub-slice O(n) regressions (R4Fix-Ultimate)', () => {
    expect(sanitizeExternalMarkdownImages('\\``a` ![leak](https://attacker.example/beacon.png) `'))
      .not.toContain('beacon.png')
    const validEscapedBacktick = '示例：\\``a` 与 `![demo](https://example.com/a.png)`'
    expect(sanitizeExternalMarkdownImages(validEscapedBacktick)).toBe(validEscapedBacktick)
    expect(sanitizeExternalMarkdownImages('```\n```\u00a0\n```\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('~~~info\r~~~\r\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('<!--\n```\n-->\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('`unclosed\n\n![leak](https://attacker.example/beacon.png)\n\n`'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('![id](x\n\n[id]: https://attacker.example/beacon.png'))
      .not.toContain('![id]')
    expect(sanitizeExternalMarkdownImages('![<!-- [ -->](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('foo\r\r[id]: https://attacker.example/beacon.png\r\r![id]'))
      .not.toContain('![id]')
    expect(sanitizeExternalMarkdownImages('[![![leak](https://attacker.example/beacon.png)\n\n](./local.png)](https://example.com)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('[![![leak](https://attacker.example/beacon.png)](<local.png>"t")](https://example.com)'))
      .not.toContain('beacon.png')
    for (const srcsetBypass of [
      '<img srcset="&#44;https://attacker.example/p.png">',
      '<img srcset="local.png 1x&#44;https://attacker.example/p.png 2x">',
      '<img srcset="local.png 1x&#x2c;https://attacker.example/p.png 2x">',
      '<img srcset="local.png 1x&comma;https://attacker.example/p.png 2x">',
    ]) {
      expect(sanitizeExternalMarkdownImages(srcsetBypass), srcsetBypass)
        .not.toContain('attacker.example')
    }
    const subSliceStart = performance.now()
    expect(() => sanitizeExternalMarkdownImages('![' + '<img '.repeat(50_000) + '](local.png)>')).not.toThrow()
    expect(performance.now() - subSliceStart).toBeLessThan(1500)
  })

  it('closes all R5 footnote, contentType:string, blockquote, KaTeX math, first-def-wins, and 150K DoS regressions (R5Fix-Final)', () => {
    expect(sanitizeExternalMarkdownImages('See[^1].\n\n[^1]: ![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('See[^1].\n\n[^1]: note\n\n    ![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('![leak](https://attacker.example/beacon.png "a `t`")'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('![leak](https://attacker.example/`a`.png)'))
      .not.toContain('attacker.example')
    expect(sanitizeExternalMarkdownImages('![leak](<https://attacker.example/`a`.png>)'))
      .not.toContain('attacker.example')
    expect(sanitizeExternalMarkdownImages('[x](https://example.com "a `") ![leak](https://attacker.example/beacon.png) `'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('[x](https://example.com "<!--") ![leak](https://attacker.example/beacon.png) -->'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('[`x`]: https://attacker.example/beacon.png\n\n![leak][`x`]'))
      .not.toContain('![leak]')
    expect(sanitizeExternalMarkdownImages('[<a>]: https://attacker.example/beacon.png\n\n![leak][<a>]'))
      .not.toContain('![leak]')
    expect(sanitizeExternalMarkdownImages('![leak](https://attacker.example/beacon.png (a(b))'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('[ext ref]: https://attacker.example/beacon.png\n\n> ![logo][ext\n> ref]'))
      .not.toContain('![logo]')
    expect(sanitizeExternalMarkdownImages('[ext ref]: https://attacker.example/beacon.png\n\n> ![ext\n> ref]'))
      .not.toContain('![ext')
    expect(sanitizeExternalMarkdownImages('> <img\n> src="https://attacker.example/beacon.png">'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$$\n```\n$$\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$$\n~~~\n$$\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$`$ ![leak](https://attacker.example/beacon.png) `'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$$`$$ ![leak](https://attacker.example/beacon.png) $$`$$'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('![logo][logo]\n\n[logo]: ./assets/logo.png\n[logo]: https://example.com/ignored.png'))
      .toContain('![logo][logo]')
    const start = performance.now()
    expect(() => sanitizeExternalMarkdownImages(
      '[x]: https://portal.intra.test/ok\n\n' + '!['.repeat(150_000) + ']'.repeat(150_000),
    )).not.toThrow()
    expect(performance.now() - start).toBeLessThan(1500)
  })

  it('closes all R6 math non-exemption, bracket/paren math, lazy continuation, contentType:string, and nested-list blockquote regressions (R6Fix-Final)', () => {
    expect(sanitizeExternalMarkdownImages('$\\undef ![leak](https://attacker.example/beacon.png)$'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$ { ![leak](https://attacker.example/beacon.png) $'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$ ![leak](https://attacker.example/beacon.png?a=1&b=2) $'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('$$\n\\undef\n![leak](https://attacker.example/beacon.png)\n$$'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('\\[\n~~~\n\\]\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('\\(<!--\\) ![leak](https://attacker.example/beacon.png) -->'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('\\(`\\) ![leak](https://attacker.example/beacon.png) `'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('\\(\\text{`}\\) ![leak](https://attacker.example/beacon.png) `'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('> $$ x\n![leak](https://attacker.example/beacon.png)\n$$'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('[a`]: https://example.com\n\n[x][a`] ![leak](https://attacker.example/beacon.png) `'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('[x](' + '('.repeat(33) + '![leak](https://attacker.example/beacon.png)' + ')'.repeat(33) + ')'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('[x](https://example.com "a `") <img src="https://attacker.example/beacon.png"> `'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('- item\n  - > ![logo][ext\n    > ref]\n\n[ext ref]: https://attacker.example/beacon.png'))
      .not.toContain('![logo]')
    expect(sanitizeExternalMarkdownImages('- item\n  - > <img\n    > src="https://attacker.example/beacon.png">'))
      .not.toContain('beacon.png')
    const validMath = '$\\alpha + \\beta = 1$\n\n$$\\sum_{i=1}^n x_i$$'
    expect(sanitizeExternalMarkdownImages(validMath)).toBe(validMath)
    for (const payload of ['\\('.repeat(100_000), '\\['.repeat(100_000)]) {
      const start = performance.now()
      expect(() => sanitizeExternalMarkdownImages(payload)).not.toThrow()
      expect(performance.now() - start).toBeLessThan(500)
    }
  })

  it('closes all R7 dual-view math and CommonMark link parity regressions (R7Fix-Final)', () => {
    expect(sanitizeExternalMarkdownImages('![leak][x]\n\n$$\n\\undef\n\n[x]: https://evil.example/leak.png\n$$'))
      .not.toContain('![leak][x]')
    expect(sanitizeExternalMarkdownImages('![leak][x]\n\n\\[\na\n\\[\n\n[x]: https://evil.example/leak.png\n\\]'))
      .not.toContain('![leak][x]')
    expect(sanitizeExternalMarkdownImages('\\(a \\( ` \\) `foo` ![leak](https://attacker.example/beacon.png) `'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('> $$\n> \\undef\n>> $$\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('\\[\\]\n![leak](https://attacker.example/beacon.png)'))
      .not.toContain('beacon.png')
    expect(sanitizeExternalMarkdownImages('[](https://ok.example "`") <img src="https://evil.example/leak.png"> `'))
      .not.toContain('leak.png')
    expect(sanitizeExternalMarkdownImages('[inner]: https://ok.example\n\n[outer [inner]](https://ok.example "![leak](https://evil.example/leak.png)")'))
      .not.toContain('leak.png')
    expect(sanitizeExternalMarkdownImages('[inner]: https://ok.example\n\n[outer [inner][]](https://ok.example \'<img src="https://evil.example/leak.png">\')'))
      .not.toContain('leak.png')
    for (const payload of [
      '[x](https://example.com "a `") `foo` ![leak](https://attacker.example/beacon.png) `',
      '[a`]: https://example.com\n\n[x][a`] `foo` ![leak](https://attacker.example/beacon.png) `',
      '[x](https://example.com "a `") `foo` <img src="https://attacker.example/beacon.png"> `',
    ]) {
      const cleaned = sanitizeExternalMarkdownImages(payload)
      expect(cleaned, payload).not.toContain('beacon.png')
      expect(cleaned, payload).toContain('`foo`')
    }
  })

  it('prefers latest stable/intranet version over prerelease for dist-tags.latest and latestVersion (R2)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-pm-r2-'))
    const seedDir = join(root, 'seed')
    const marketDir = join(root, 'market')
    const dbPath = join(root, 'enterprise.sqlite')
    const adminPassword = randomBytes(24).toString('base64url')
    onTestFinished(() => rm(root, { recursive: true, force: true }))

    await writeSeedLayout(seedDir, [
      {
        name: 'r2-mixed-demo',
        version: '1.0.0',
        titleZh: '混排版本演示',
        descriptionZh: '稳定版优先验证',
        tarball: buildRichPluginTgz('r2-mixed-demo', '1.0.0'),
        publishTimestamp: START,
      },
      {
        name: 'r2-mixed-demo',
        version: '1.0.0-intranet.1',
        titleZh: '混排版本演示',
        descriptionZh: '稳定版优先验证',
        tarball: buildRichPluginTgz('r2-mixed-demo', '1.0.0-intranet.1'),
        publishTimestamp: START + 1000,
      },
      {
        name: 'r2-mixed-demo',
        version: '1.1.0-rc.1',
        titleZh: '混排版本演示',
        descriptionZh: '稳定版优先验证',
        tarball: buildRichPluginTgz('r2-mixed-demo', '1.1.0-rc.1'),
        publishTimestamp: START + 2000,
      },
      {
        name: 'r2-pre-only-demo',
        version: '1.1.0-rc.1',
        titleZh: '纯预发布演示',
        descriptionZh: '无稳定版时回退预发布',
        tarball: buildRichPluginTgz('r2-pre-only-demo', '1.1.0-rc.1'),
        publishTimestamp: START + 2000,
      },
    ])

    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: adminPassword })
    const service = new PluginMarketService(db, { dir: marketDir, seedDir }, () => START)
    await service.syncSeedOnStartup()

    const mixedPackument = service.getPackument('r2-mixed-demo')
    assert(mixedPackument !== undefined)
    const mixedJson = JSON.parse(mixedPackument.body.toString('utf8')) as { 'dist-tags': { latest: string } }
    expect(mixedJson['dist-tags'].latest).toBe('1.0.0-intranet.1')

    const plugins = service.listAdminPlugins()
    const mixedDto = plugins.find(p => p.packageName === 'r2-mixed-demo')
    const preOnlyDto = plugins.find(p => p.packageName === 'r2-pre-only-demo')
    expect(mixedDto?.latestVersion).toBe('1.0.0-intranet.1')
    expect(mixedDto?.versions.map(v => v.version)).toEqual(['1.1.0-rc.1', '1.0.0-intranet.1', '1.0.0'])

    const prePackument = service.getPackument('r2-pre-only-demo')
    assert(prePackument !== undefined)
    const preJson = JSON.parse(prePackument.body.toString('utf8')) as { 'dist-tags': { latest: string } }
    expect(preJson['dist-tags'].latest).toBe('1.1.0-rc.1')
    expect(preOnlyDto?.latestVersion).toBe('1.1.0-rc.1')
  })

  it('fails fast on invalid configured publicOrigin in PluginMarketService constructor (R5)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-pm-r5-'))
    const dbPath = join(root, 'enterprise.sqlite')
    const marketDir = join(root, 'market')
    const adminPassword = randomBytes(24).toString('base64url')
    onTestFinished(() => rm(root, { recursive: true, force: true }))

    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: adminPassword })
    for (const badOrigin of ['', '   ', '10.0.0.5:18088', 'ftp://10.0.0.5:21', 'https://user:pass@10.0.0.5:18088']) {
      expect(() => new PluginMarketService(db, { dir: marketDir, publicOrigin: badOrigin }, () => START), badOrigin)
        .toThrow(/publicOrigin/u)
    }
    expect(() => new PluginMarketService(db, { dir: marketDir, publicOrigin: 'https://market.intranet.example:8443/prefix' }, () => START))
      .not.toThrow()
  })

  it('rolls back newly written tarball when persistDetailFiles fails during upload commit (R7)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-pm-r7-'))
    const marketDir = join(root, 'market')
    const dbPath = join(root, 'enterprise.sqlite')
    const adminPassword = randomBytes(24).toString('base64url')
    onTestFinished(() => rm(root, { recursive: true, force: true }))

    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: adminPassword })
    const service = new PluginMarketService(db, { dir: marketDir }, () => START)
    const tgz = buildRichPluginTgz('r7-rollback-demo', '1.0.0')
    const init = await service.initUpload({
      kind: 'plugin',
      filename: 'r7-rollback-demo-1.0.0.tgz',
      sizeBytes: tgz.length,
      expectedSha256: sha256Hex(tgz),
    }, 'usr_admin')
    assert(init.ok)
    const uploadId = init.value.uploadId
    const write = await service.writeChunk(uploadId, '0', (async function* () { yield tgz })())
    assert(write.ok)

    // Block details/r7-rollback-demo with a regular file so persistDetailFiles fails deterministically.
    await mkdir(join(marketDir, 'details'), { recursive: true })
    await writeFile(join(marketDir, 'details', 'r7-rollback-demo'), 'blocking-file')

    await expect(service.commitUpload(uploadId, { publishNow: true })).rejects.toThrow()

    const npmPkgDir = join(marketDir, 'npm', 'r7-rollback-demo')
    const remaining = existsSync(npmPkgDir) ? await readdir(npmPkgDir) : []
    expect(remaining).toEqual([])
  })

  it('logs unexpected admin route exceptions while returning sanitized 500 internal_error (L4)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-pm-l4-'))
    const marketDir = join(root, 'market')
    const dbPath = join(root, 'enterprise.sqlite')
    const adminPassword = randomBytes(24).toString('base64url')
    onTestFinished(() => rm(root, { recursive: true, force: true }))

    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: adminPassword })
    const auth = new AuthService(db, () => START)
    const audit = new AdminAuditRecorder(undefined, new AuditLogService(db, () => START))
    const service = new PluginMarketService(db, { dir: marketDir }, () => START)
    const warnSpy = vi.fn()
    const boom = new Error('secret internal boom')

    vi.spyOn(auth, 'authorizeAdmin').mockReturnValue({ kind: 'authorized', userId: 'usr_admin' as EnterpriseUserId })
    vi.spyOn(service, 'commitUpload').mockRejectedValue(boom)

    const routes = pluginMarketRoutes(auth, service, 1_048_576, audit, { logger: { warn: warnSpy } })
    const adminRoute = routes.find(route => route.path === '/admin/api/plugin-market')
    assert(adminRoute !== undefined)

    const server = createServer((req, res) => {
      void adminRoute.handler(req, res)
    })
    await new Promise<void>((resolveListen) => { server.listen(0, '127.0.0.1', resolveListen) })
    try {
      const addr = server.address()
      assert(addr !== null && typeof addr === 'object')
      const resp = await fetch(`http://127.0.0.1:${String(addr.port)}/admin/api/plugin-market/uploads/pmupl_deadbeef/commit`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-token',
          'content-type': 'application/json',
        },
        body: '{}',
      })
      expect(resp.status).toBe(500)
      const text = await resp.text()
      expect(text).toContain('internal_error')
      expect(text).not.toContain('secret internal boom')
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith('plugin-market admin route failed', {
        action: 'plugin_market.upload_commit',
        uploadId: 'pmupl_deadbeef',
        adminUserId: 'usr_admin',
        error: boom,
      })
    } finally {
      await new Promise<void>((resolveClose) => { server.close(() => { resolveClose() }) })
    }
  })
})
