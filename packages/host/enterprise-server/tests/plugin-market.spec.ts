/** Unit and integration tests for enterprise plugin market, read-only npm registry, skills, chunked uploads, and security gates. */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { gzipSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'
import { assert, describe, expect, it, onTestFinished } from 'vitest'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer, { renderHostedWebPatchYaml } from '../src/index.ts'
import { ArchiveInspectionError, inspectNpmTarballFile, inspectSkillArchiveFile } from '../src/services/plugin-archive-inspector.ts'
import { PLUGIN_MARKET_PREFERRED_CHUNK_BYTES, PluginMarketService } from '../src/services/plugin-market-service.ts'

const START = 1_763_600_000_000
const ASSET_CSP = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'"
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable'
const SAMPLE_ROOT = 'D:\\Application\\Antigravity\\Download\\jz-harness-v0.2.1-intranet-plugins-import'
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
        { name: 'package/docs/DETAIL.zh.md', content: '# 详细文档\n\n![架构](./arch.png)\n' },
        { name: 'package/docs/arch.png', content: TINY_PNG },
        { name: 'package/locale/zh.json', content: JSON.stringify({ meta: { detail: 'docs/DETAIL.zh.md' } }) },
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
    expect(doc['files']['docs/DETAIL.zh.md']).toContain('详细文档')
    expect(doc['assets']).toContain('docs/arch.png')

    const imgRes = await rawHttpGet(fixture.origin, '/plugin-market/assets/meta-detail-demo/1.0.0/docs/arch.png')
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
})
