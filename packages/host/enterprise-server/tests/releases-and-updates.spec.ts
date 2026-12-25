/** Integration and unit tests for schema v8 client release storage, chunked uploads, publishing, and updates. */
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { describe, expect, it, onTestFinished } from 'vitest'
import { openEnterpriseDb } from '../src/db/schema.ts'
import { createAdminStatic } from '../src/http/admin-static.ts'
import { downloadRoutes } from '../src/http/download-routes.ts'
import { serializeEnterpriseError } from '../src/http/errors.ts'
import { contentDisposition } from '../src/http/range-stream.ts'
import EnterpriseServer from '../src/index.ts'
import {
  compareEnterpriseVersion, parseEnterpriseVersion, ReleaseService, sanitizeUploadFilename, targetDefinition,
  type ReleaseServiceConfig,
} from '../src/services/release-service.ts'

const START = 1_763_600_000_000
const NSIS = 'win-x64-nsis'
const PORTABLE_ZIP = 'win-x64-portable-zip'
const DEB_X64 = 'kylin-x64-deb'
const APPIMAGE_X64 = 'kylin-x64-appimage'
const DEB_ARM = 'kylin-arm64-deb'
const APPIMAGE_ARM = 'kylin-arm64-appimage'
const ALL_TARGETS = [NSIS, PORTABLE_ZIP, DEB_X64, APPIMAGE_X64, DEB_ARM, APPIMAGE_ARM] as const

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function makeArtifact(targetKey: string, length = 40, seed = 1): Buffer {
  const definition = targetDefinition(targetKey)
  if (definition === undefined) throw new Error('unknown target ' + targetKey)
  const buffer = Buffer.alloc(length)
  for (let index = 0; index < length; index++) buffer[index] = (index * 7 + seed) % 251
  definition.magic.copy(buffer)
  return buffer
}

function extFor(targetKey: string): string {
  const definition = targetDefinition(targetKey)
  if (definition === undefined) throw new Error('unknown target ' + targetKey)
  return definition.extension
}

function filenameFor(targetKey: string, version = '0.1.1-kylin.18'): string {
  if (targetKey === NSIS) return 'jizai-harness-windows-' + version + '-setup-x64.exe'
  if (targetKey === PORTABLE_ZIP) return 'jizai-harness-windows-' + version + '-portable-x64.zip'
  if (targetKey === DEB_X64) return 'jz-harness_' + version + '_amd64.deb'
  if (targetKey === APPIMAGE_X64) return 'jz-harness-' + version + '-x86_64.AppImage'
  if (targetKey === DEB_ARM) return 'jz-harness_' + version + '_arm64.deb'
  return 'jz-harness-' + version + '-arm64.AppImage'
}

interface FixtureOptions {
  maxArtifactBytes?: number
  maxChunkBytes?: number
  uploadTtlMs?: number
  defaultReleases?: boolean
}

async function createFixture(options: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-releases-'))
  const dbPath = join(root, 'data', 'enterprise.sqlite')
  const releasesDir = join(root, 'releases')
  const adminPassword = randomBytes(24).toString('base64url')
  const clientKey = 'dsh_ck_' + randomBytes(24).toString('base64url')
  const disabledKey = 'dsh_ck_' + randomBytes(24).toString('base64url')
  const maxChunkBytes = options.maxChunkBytes ?? 16
  {
    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: adminPassword })
    db.exec("UPDATE users SET must_change_password = 0 WHERE username = 'admin'")
    const insertKey = db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at, last_used_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    insertKey.run('ck_active', 'Active', sha256(Buffer.from(clientKey)), clientKey.slice(-4), 'active', START, null)
    insertKey.run('ck_disabled', 'Disabled', sha256(Buffer.from(disabledKey)), disabledKey.slice(-4), 'disabled', START, null)
  }

  let now = START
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
  const releases = options.defaultReleases === true
    ? { dir: releasesDir }
    : {
      dir: releasesDir,
      maxArtifactBytes: options.maxArtifactBytes ?? 4096,
      maxChunkBytes,
      uploadTtlMs: options.uploadTtlMs ?? 1000,
    }
  await ctx.plugin(EnterpriseServer, EnterpriseServer.Config({
    dbPath,
    bootstrapAdminUsername: 'admin',
    bootstrapAdminPassword: adminPassword,
    upstreamTimeoutMs: 30_000,
    maxJsonBodyBytes: 2_097_152,
    maxCsvBodyBytes: 10_485_760,
    cleanupIntervalMs: 3_600_000,
    releases,
    hostedWeb: { enabled: false },
    clock: () => now,
  }))
  const origin = ctx.webServer.getOrigin()

  async function request(
    path: string, method = 'GET', token?: string, body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const requestHeaders = new Headers(headers)
    if (token !== undefined) requestHeaders.set('authorization', 'Bearer ' + token)
    if (body !== undefined) {
      requestHeaders.set('content-type', 'application/json')
      return fetch(origin + path, { method, headers: requestHeaders, body: JSON.stringify(body) })
    }
    return fetch(origin + path, { method, headers: requestHeaders })
  }

  function rawRequest(
    path: string, options: { method?: string; headers?: Record<string, string>; body?: Buffer } = {},
  ): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: Number(new URL(origin).port),
        path,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
      }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
        })
      })
      req.on('error', reject)
      req.end(options.body)
    })
  }

  async function putPart(uploadId: string, partIndex: string, bytes: Buffer, token: string): Promise<Response> {
    return fetch(origin + '/admin/api/releases/uploads/' + uploadId + '/parts/' + partIndex, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/octet-stream' },
      body: new Uint8Array(bytes),
    })
  }

  const login = await fetch(origin + '/admin/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: adminPassword }),
  })
  expect(login.status).toBe(200)
  const loginBody = await login.json() as { accessToken: string }
  const adminToken = loginBody.accessToken

  async function uploadArtifact(
    releaseId: string, targetKey: string, filename: string, bytes: Buffer,
    expected: { initSha?: string; completeSha?: string; chunkBytes?: number } = {},
  ): Promise<{ artifact: Record<string, unknown>; release: Record<string, unknown> }> {
    const initBody: Record<string, unknown> = { targetKey, filename, sizeBytes: bytes.length }
    if (expected.initSha !== undefined) initBody['expectedSha256'] = expected.initSha
    const init = await request('/admin/api/releases/' + releaseId + '/uploads', 'POST', adminToken, initBody)
    const initText = await init.text()
    expect(init.status, initText).toBe(201)
    const session = JSON.parse(initText) as { uploadId: string; chunkBytes: number }
    const chunkBytes = expected.chunkBytes ?? session.chunkBytes
    for (let offset = 0, partIndex = 0; offset < bytes.length; offset += chunkBytes, partIndex++) {
      const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + chunkBytes))
      const part = await putPart(session.uploadId, String(partIndex), chunk, adminToken)
      const partText = await part.text()
      expect(part.status, partText).toBe(200)
    }
    const completeBody = expected.completeSha === undefined ? {} : { expectedSha256: expected.completeSha }
    const complete = await request('/admin/api/releases/uploads/' + session.uploadId + '/complete', 'POST', adminToken, completeBody)
    const completeText = await complete.text()
    expect(complete.status, completeText).toBe(200)
    return JSON.parse(completeText) as { artifact: Record<string, unknown>; release: Record<string, unknown> }
  }

  return {
    root, dbPath, releasesDir, origin, adminToken, clientKey, disabledKey, maxChunkBytes,
    request, rawRequest, putPart, uploadArtifact,
    keyHeaders(key = clientKey): Record<string, string> { return { 'x-dsh-client-key': key } },
    advance(ms: number) { now += ms },
    readDb<T>(sql: string, ...params: Array<string | number | null>): T[] {
      using db = new DatabaseSync(dbPath, { readOnly: true })
      return db.prepare(sql).all(...params) as T[]
    },
    writeDb(sql: string, ...params: Array<string | number | null>): void {
      using db = new DatabaseSync(dbPath)
      db.prepare(sql).run(...params)
    },
  }
}

type Fixture = Awaited<ReturnType<typeof createFixture>>

interface ErrorInfo {
  status: number
  code: string
  field?: string
  message: string
  allow: string | null
}

async function errorCode(response: Response): Promise<ErrorInfo> {
  const status = response.status
  const body = await response.json() as { error: { code: string; message: string; field?: string } }
  return { status, code: body.error.code, message: body.error.message, ...(body.error.field === undefined ? {} : { field: body.error.field }), allow: response.headers.get('allow') }
}

async function createRelease(fixture: Fixture, version: string, releaseNotes = '说明', revision?: number): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = { version, releaseNotes }
  if (revision !== undefined) body['revision'] = revision
  const response = await fixture.request('/admin/api/releases', 'POST', fixture.adminToken, body)
  const text = await response.text()
  expect(response.status, text).toBe(201)
  return JSON.parse(text) as Record<string, unknown>
}

describe('release version parsing and target rules', () => {
  it('normalizes base, composite, prerelease, and explicit revisions and rejects invalid input', () => {
    expect(parseEnterpriseVersion('0.1.1')).toEqual({ appVersion: '0.1.1', revision: 0, displayVersion: '0.1.1' })
    expect(parseEnterpriseVersion('0.1.2')).toEqual({ appVersion: '0.1.2', revision: 0, displayVersion: '0.1.2' })
    expect(parseEnterpriseVersion('0.1.1-kylin.19')).toEqual({
      appVersion: '0.1.1', revision: 19, displayVersion: '0.1.1-kylin.19',
    })
    expect(parseEnterpriseVersion('0.2.1-rc.5-kylin.1')).toEqual({
      appVersion: '0.2.1-rc.5', revision: 1, displayVersion: '0.2.1-rc.5-kylin.1',
    })
    expect(parseEnterpriseVersion('0.1.1-rc.1')).toEqual({
      appVersion: '0.1.1-rc.1', revision: 0, displayVersion: '0.1.1-rc.1',
    })
    expect(parseEnterpriseVersion('0.1.1', 18)).toEqual({
      appVersion: '0.1.1', revision: 18, displayVersion: '0.1.1-kylin.18',
    })
    expect(parseEnterpriseVersion('0.1.1-kylin.19', 19)).toEqual({
      appVersion: '0.1.1', revision: 19, displayVersion: '0.1.1-kylin.19',
    })
    expect(parseEnterpriseVersion('0.1.1-kylin.19', 20)).toBeUndefined()
    expect(parseEnterpriseVersion('0.1.1-kylin.1-kylin.2')).toBeUndefined()
    expect(parseEnterpriseVersion('0.1.2-kylin')).toBeUndefined()
    expect(parseEnterpriseVersion('0.1.2-KYLIN')).toBeUndefined()
    expect(parseEnterpriseVersion('0.1.2-kylin.')).toBeUndefined()
    expect(parseEnterpriseVersion('0.1.2-kylin.abc')).toBeUndefined()
    expect(parseEnterpriseVersion('0.1.2-kylin-1')).toBeUndefined()
    expect(parseEnterpriseVersion('0.1.2-KYLIN.1')).toBeUndefined()
    expect(parseEnterpriseVersion('0.1.2-rc.1-kylin')).toBeUndefined()
    expect(parseEnterpriseVersion('0.1.1', -1)).toBeUndefined()
    expect(parseEnterpriseVersion('bad')).toBeUndefined()
    expect(parseEnterpriseVersion('0.1.1-kylin.999999999999999999999')).toBeUndefined()
    expect(parseEnterpriseVersion('0.1.1', 1.5)).toBeUndefined()
  })

  it('orders semantic versions and revisions across core, prerelease, and numeric identifier rules', () => {
    const v = (appVersion: string, revision = 0) => parseEnterpriseVersion(appVersion, revision)!
    expect(compareEnterpriseVersion(v('0.1.1'), v('0.1.1', 18))).toBeLessThan(0)
    expect(compareEnterpriseVersion(v('0.1.1', 18), v('0.1.1', 19))).toBeLessThan(0)
    expect(compareEnterpriseVersion(v('0.1.1', 19), v('0.1.2'))).toBeLessThan(0)
    expect(compareEnterpriseVersion(v('0.1.2'), v('0.1.2', 1))).toBeLessThan(0)
    expect(compareEnterpriseVersion(v('0.0.9'), v('1.0.0'))).toBeLessThan(0)
    expect(compareEnterpriseVersion(v('0.1.1'), v('0.2.0'))).toBeLessThan(0)
    expect(compareEnterpriseVersion(v('0.1.1'), v('0.1.2'))).toBeLessThan(0)
    expect(compareEnterpriseVersion(v('0.1.1-rc.1'), v('0.1.1'))).toBeLessThan(0)
    expect(compareEnterpriseVersion(v('0.1.1'), v('0.1.1-rc.1'))).toBeGreaterThan(0)
    expect(compareEnterpriseVersion(v('0.1.1'), v('0.1.1'))).toBe(0)
    expect(compareEnterpriseVersion(v('0.1.1-rc'), v('0.1.1-rc'))).toBe(0)
    expect(compareEnterpriseVersion(v('0.1.1-rc.2'), v('0.1.1-rc.10'))).toBeLessThan(0)
    expect(compareEnterpriseVersion(v('0.1.1-1'), v('0.1.1-alpha'))).toBeLessThan(0)
    expect(compareEnterpriseVersion(v('0.1.1-alpha'), v('0.1.1-1'))).toBeGreaterThan(0)
    expect(compareEnterpriseVersion(v('0.1.1-alpha'), v('0.1.1-beta'))).toBeLessThan(0)
    expect(compareEnterpriseVersion(v('0.1.1-beta'), v('0.1.1-alpha'))).toBeGreaterThan(0)
    expect(compareEnterpriseVersion(v('0.1.1-rc'), v('0.1.1-rc.1'))).toBeLessThan(0)
    expect(compareEnterpriseVersion(v('0.1.1-rc.1'), v('0.1.1-rc'))).toBeGreaterThan(0)
  })

  it('sanitizes upload filenames and resolves controlled targets', () => {
    expect(sanitizeUploadFilename('C:\\tmp\\foo.AppImage')).toBe('foo.AppImage')
    expect(sanitizeUploadFilename('dir/foo.deb')).toBe('foo.deb')
    for (const invalid of ['', 'foo/', '.', '..', 'a..b.deb', 'bad\x01.deb', 'bad\x7f.deb']) {
      expect(sanitizeUploadFilename(invalid), invalid).toBeUndefined()
    }
    expect(targetDefinition(APPIMAGE_X64)?.packageType).toBe('appimage')
    expect(targetDefinition('unknown-key')).toBeUndefined()
    expect(extFor(NSIS)).toBe('.exe')
    expect(contentDisposition("中文\"\\'()*.AppImage")).toContain("filename*=UTF-8''")
  })

  it('serializes the seven release error codes with their frozen statuses and messages', async () => {
    const expected = [
      ['release_exists', 409, '该版本号已存在'],
      ['release_not_editable', 409, '已作废的版本不可编辑或发布'],
      ['release_has_no_artifacts', 409, '请至少上传一个客户端安装包后再发布'],
      ['release_currently_active', 409, '该版本当前正处于生效状态，请先切换到其他版本后再下线或删除'],
      ['upload_part_conflict', 409, '分片序号或大小与当前上传进度不匹配'],
      ['checksum_mismatch', 400, '安装包完整性校验失败（SHA-256 不匹配）'],
      ['payload_too_large', 413, '上传文件或分片超过大小限制'],
    ] as const
    for (const [code, status, message] of expected) {
      const response = serializeEnterpriseError(code)
      expect(response.status).toBe(status)
      expect(await response.json()).toEqual({ error: { code, message } })
    }
  })
})

describe('release administration, publishing, rollback, and update checks', () => {
  it('runs the complete release lifecycle with six artifacts, per-target pointers, rollback, deprecation, and deletion', async () => {
    const fixture = await createFixture()
    const listEmpty = await fixture.request('/admin/api/releases', 'GET', fixture.adminToken)
    expect(listEmpty.status).toBe(200)
    expect(await listEmpty.json()).toEqual({ pointers: [], releases: [] })

    const malformedKylin = await fixture.request('/admin/api/releases', 'POST', fixture.adminToken, { version: '0.1.2-kylin' })
    expect(malformedKylin.status).toBe(400)

    const release18 = await createRelease(fixture, '0.1.1-kylin.18', '初始版本')
    expect(release18).toMatchObject({
      appVersion: '0.1.1', revision: 18, displayVersion: '0.1.1-kylin.18',
      releaseNotes: '初始版本', status: 'draft', createdBy: expect.any(String) as string,
      createdAt: START, updatedAt: START, publishedAt: null, activeTargets: [], artifacts: [],
    })
    const releaseId18 = release18['id'] as string

    const duplicate = await fixture.request('/admin/api/releases', 'POST', fixture.adminToken, { version: '0.1.1', revision: 18 })
    expect(await errorCode(duplicate)).toMatchObject({ status: 409, code: 'release_exists' })

    const patched = await fixture.request('/admin/api/releases/' + releaseId18, 'PATCH', fixture.adminToken, { releaseNotes: '更新说明' })
    expect(patched.status).toBe(200)
    expect(await patched.json()).toMatchObject({ releaseNotes: '更新说明', updatedAt: START })

    const emptyPublish = await fixture.request('/admin/api/releases/' + releaseId18 + '/publish', 'POST', fixture.adminToken, {})
    expect(await errorCode(emptyPublish)).toMatchObject({ status: 409, code: 'release_has_no_artifacts' })

    const artifactsByTarget = new Map<string, { artifactId: string; sha256: string; bytes: Buffer }>()
    for (const targetKey of ALL_TARGETS) {
      const bytes = makeArtifact(targetKey, 40, targetKey.length)
      const artifact = await fixture.uploadArtifact(
        releaseId18, targetKey, filenameFor(targetKey), bytes,
        targetKey === DEB_X64 ? { initSha: sha256(bytes), completeSha: sha256(bytes) } : {},
      )
      expect(artifact.artifact).toMatchObject({
        releaseId: releaseId18, targetKey, filename: filenameFor(targetKey), sizeBytes: 40, sha256: sha256(bytes),
      })
      artifactsByTarget.set(targetKey, { artifactId: artifact.artifact['artifactId'] as string, sha256: sha256(bytes), bytes })
    }

    const listed = await fixture.request('/admin/api/releases', 'GET', fixture.adminToken)
    const listedBody = await listed.json() as { pointers: unknown[]; releases: Array<Record<string, unknown>> }
    expect(listedBody.pointers).toEqual([])
    expect(listedBody.releases[0]?.['artifacts']).toHaveLength(6)

    const beforePublishCheck = await fixture.request(
      '/updates/check?targetKey=' + APPIMAGE_X64 + '&appVersion=0.1.1', 'GET', undefined, undefined, fixture.keyHeaders(),
    )
    expect(beforePublishCheck.status).toBe(200)
    expect(await beforePublishCheck.json()).toEqual({
      updateAvailable: false, targetKey: APPIMAGE_X64,
      currentVersion: { appVersion: '0.1.1', revision: 0, displayVersion: '0.1.1' }, release: null,
    })

    const published18 = await fixture.request('/admin/api/releases/' + releaseId18 + '/publish', 'POST', fixture.adminToken, {})
    expect(published18.status).toBe(200)
    const published18Body = await published18.json() as { release: Record<string, unknown>; pointers: Array<Record<string, unknown>> }
    expect(published18Body.release).toMatchObject({ status: 'published', publishedAt: START })
    expect(published18Body.release['activeTargets']).toEqual([...ALL_TARGETS].sort())
    expect(published18Body.pointers).toHaveLength(6)
    expect(published18Body.pointers.find(pointer => pointer['targetKey'] === APPIMAGE_X64)).toMatchObject({
      releaseId: releaseId18, displayVersion: '0.1.1-kylin.18', filename: filenameFor(APPIMAGE_X64),
      sizeBytes: 40, sha256: artifactsByTarget.get(APPIMAGE_X64)?.sha256, isRollback: false,
      updatedBy: expect.any(String) as string, updatedAt: START,
    })

    const sameVersionCheck = await fixture.request(
      '/updates/check?targetKey=' + APPIMAGE_X64 + '&appVersion=0.1.1&revision=18', 'GET', undefined, undefined, fixture.keyHeaders(),
    )
    expect(await sameVersionCheck.json()).toEqual({
      updateAvailable: false, targetKey: APPIMAGE_X64,
      currentVersion: { appVersion: '0.1.1', revision: 18, displayVersion: '0.1.1-kylin.18' }, release: null,
    })
    const compositeCheck = await fixture.request(
      '/updates/check?targetKey=' + APPIMAGE_X64 + '&appVersion=' + encodeURIComponent('0.1.1-kylin.18'), 'GET',
      undefined, undefined, fixture.keyHeaders(),
    )
    expect(await compositeCheck.json()).toMatchObject({
      updateAvailable: false,
      currentVersion: { appVersion: '0.1.1', revision: 18, displayVersion: '0.1.1-kylin.18' },
    })
    const updateCheck = await fixture.request(
      '/updates/check?targetKey=' + APPIMAGE_X64 + '&appVersion=0.0.9', 'GET', undefined, undefined, fixture.keyHeaders(),
    )
    const appImageArtifact = artifactsByTarget.get(APPIMAGE_X64)
    if (appImageArtifact === undefined) throw new Error('missing appimage artifact')
    expect(await updateCheck.json()).toEqual({
      updateAvailable: true, isRollback: false, targetKey: APPIMAGE_X64,
      currentVersion: { appVersion: '0.0.9', revision: 0, displayVersion: '0.0.9' },
      release: {
        releaseId: releaseId18, appVersion: '0.1.1', revision: 18,
        displayVersion: '0.1.1-kylin.18', releaseNotes: '更新说明', publishedAt: START,
        artifact: {
          artifactId: appImageArtifact.artifactId, targetKey: APPIMAGE_X64,
          filename: filenameFor(APPIMAGE_X64), sizeBytes: 40, sha256: appImageArtifact.sha256,
          downloadPath: '/updates/artifacts/' + appImageArtifact.artifactId + '/download',
        },
      },
    })

    const release19 = await createRelease(fixture, '0.1.1', '信创修订 19', 19)
    const releaseId19 = release19['id'] as string
    const bytes19 = makeArtifact(APPIMAGE_X64, 48, 9)
    await fixture.uploadArtifact(
      releaseId19, APPIMAGE_X64, filenameFor(APPIMAGE_X64, '0.1.1-kylin.19'), bytes19,
    )
    const publish19 = await fixture.request('/admin/api/releases/' + releaseId19 + '/publish', 'POST', fixture.adminToken, {})
    expect(publish19.status).toBe(200)
    const publish19Body = await publish19.json() as { release: Record<string, unknown>; pointers: Array<Record<string, unknown>> }
    expect(publish19Body.release['activeTargets']).toEqual([APPIMAGE_X64])
    expect(publish19Body.pointers).toHaveLength(6)
    expect(publish19Body.pointers.find(pointer => pointer['targetKey'] === APPIMAGE_X64)?.['releaseId']).toBe(releaseId19)
    expect(publish19Body.pointers.find(pointer => pointer['targetKey'] === NSIS)?.['releaseId']).toBe(releaseId18)

    const upgrade19 = await fixture.request(
      '/updates/check?targetKey=' + APPIMAGE_X64 + '&appVersion=0.1.1&revision=18', 'GET', undefined, undefined, fixture.keyHeaders(),
    )
    expect(await upgrade19.json()).toMatchObject({
      updateAvailable: true, isRollback: false,
      release: { releaseId: releaseId19, revision: 19, releaseNotes: '信创修订 19' },
    })

    const activeDeprecate = await fixture.request(
      '/admin/api/releases/' + releaseId19 + '/deprecate', 'POST', fixture.adminToken, {},
    )
    expect(await errorCode(activeDeprecate)).toMatchObject({ status: 409, code: 'release_currently_active' })
    const invalidDetach = await fixture.request(
      '/admin/api/releases/' + releaseId19 + '/deprecate', 'POST', fixture.adminToken, { detachActivePointers: 'yes' },
    )
    expect(await errorCode(invalidDetach)).toMatchObject({ status: 400, code: 'invalid_request', field: 'detachActivePointers' })
    const detachedDeprecate = await fixture.request(
      '/admin/api/releases/' + releaseId19 + '/deprecate', 'POST', fixture.adminToken, { detachActivePointers: true },
    )
    expect(detachedDeprecate.status).toBe(200)
    const detachedBody = await detachedDeprecate.json() as { release: Record<string, unknown>; pointers: Array<Record<string, unknown>> }
    expect(detachedBody.release['status']).toBe('deprecated')
    expect(detachedBody.pointers).toHaveLength(5)
    expect(detachedBody.pointers.some(pointer => pointer['targetKey'] === APPIMAGE_X64)).toBe(false)

    const detachedCheck = await fixture.request(
      '/updates/check?targetKey=' + APPIMAGE_X64 + '&appVersion=0.1.1&revision=18', 'GET', undefined, undefined, fixture.keyHeaders(),
    )
    expect(await detachedCheck.json()).toMatchObject({ updateAvailable: false, release: null })

    const rollback18 = await fixture.request(
      '/admin/api/releases/' + releaseId18 + '/rollback', 'POST', fixture.adminToken,
      { targetKeys: [APPIMAGE_X64], reason: '回退验证' },
    )
    expect(rollback18.status).toBe(200)
    const rollbackBody = await rollback18.json() as { release: Record<string, unknown>; pointers: Array<Record<string, unknown>> }
    expect(rollbackBody.release['activeTargets']).toHaveLength(6)
    expect(rollbackBody.pointers.find(pointer => pointer['targetKey'] === APPIMAGE_X64)).toMatchObject({
      releaseId: releaseId18, isRollback: true,
    })

    const rollbackSame = await fixture.request(
      '/updates/check?targetKey=' + APPIMAGE_X64 + '&appVersion=0.1.1&revision=18', 'GET', undefined, undefined, fixture.keyHeaders(),
    )
    expect(await rollbackSame.json()).toMatchObject({ updateAvailable: false, release: null })
    const rollbackBroken = await fixture.request(
      '/updates/check?targetKey=' + APPIMAGE_X64 + '&appVersion=0.1.1&revision=19', 'GET', undefined, undefined, fixture.keyHeaders(),
    )
    expect(await rollbackBroken.json()).toMatchObject({
      updateAvailable: true, isRollback: true, release: { releaseId: releaseId18, revision: 18 },
    })
    const rollbackOlderClient = await fixture.request(
      '/updates/check?targetKey=' + APPIMAGE_X64 + '&appVersion=0.0.9', 'GET', undefined, undefined, fixture.keyHeaders(),
    )
    expect(await rollbackOlderClient.json()).toMatchObject({ updateAvailable: true, isRollback: false })

    const rollbackNoReason = await fixture.request(
      '/admin/api/releases/' + releaseId18 + '/rollback', 'POST', fixture.adminToken, {},
    )
    expect(rollbackNoReason.status).toBe(200)
    const deprecatedRollback = await fixture.request(
      '/admin/api/releases/' + releaseId19 + '/rollback', 'POST', fixture.adminToken, {},
    )
    expect(await errorCode(deprecatedRollback)).toMatchObject({ status: 409, code: 'release_not_editable' })
    const deprecatedPublish = await fixture.request(
      '/admin/api/releases/' + releaseId19 + '/publish', 'POST', fixture.adminToken, {},
    )
    expect(await errorCode(deprecatedPublish)).toMatchObject({ status: 409, code: 'release_not_editable' })
    const deprecatedPatch = await fixture.request(
      '/admin/api/releases/' + releaseId19, 'PATCH', fixture.adminToken, { releaseNotes: '不可改' },
    )
    expect(await errorCode(deprecatedPatch)).toMatchObject({ status: 409, code: 'release_not_editable' })
    const deprecatedUpload = await fixture.request(
      '/admin/api/releases/' + releaseId19 + '/uploads', 'POST', fixture.adminToken,
      { targetKey: APPIMAGE_X64, filename: filenameFor(APPIMAGE_X64), sizeBytes: 40 },
    )
    expect(await errorCode(deprecatedUpload)).toMatchObject({ status: 409, code: 'release_not_editable' })

    const invalidRollbackReason = await fixture.request(
      '/admin/api/releases/' + releaseId18 + '/rollback', 'POST', fixture.adminToken, { reason: 7 },
    )
    expect(await errorCode(invalidRollbackReason)).toMatchObject({ status: 400, code: 'invalid_request', field: 'reason' })
    const invalidTargetKeys = await fixture.request(
      '/admin/api/releases/' + releaseId18 + '/publish', 'POST', fixture.adminToken, { targetKeys: 'bad' },
    )
    expect(await errorCode(invalidTargetKeys)).toMatchObject({ status: 400, code: 'invalid_request', field: 'targetKeys' })
    const emptyTargetKeys = await fixture.request(
      '/admin/api/releases/' + releaseId18 + '/publish', 'POST', fixture.adminToken, { targetKeys: [] },
    )
    expect(await errorCode(emptyTargetKeys)).toMatchObject({ status: 400, code: 'invalid_request', field: 'targetKeys' })
    const invalidTargetItem = await fixture.request(
      '/admin/api/releases/' + releaseId18 + '/publish', 'POST', fixture.adminToken, { targetKeys: [7] },
    )
    expect(await errorCode(invalidTargetItem)).toMatchObject({ status: 400, code: 'invalid_request', field: 'targetKeys' })
    const unknownTargetItem = await fixture.request(
      '/admin/api/releases/' + releaseId18 + '/publish', 'POST', fixture.adminToken, { targetKeys: ['nope'] },
    )
    expect(await errorCode(unknownTargetItem)).toMatchObject({ status: 400, code: 'invalid_request', field: 'targetKeys' })

    const activeDelete = await fixture.request('/admin/api/releases/' + releaseId18, 'DELETE', fixture.adminToken)
    expect(await errorCode(activeDelete)).toMatchObject({ status: 409, code: 'release_currently_active' })
    const delete19 = await fixture.request('/admin/api/releases/' + releaseId19, 'DELETE', fixture.adminToken)
    expect(delete19.status).toBe(200)
    expect(await delete19.json()).toEqual({ deleted: true })
    const deleteMissing = await fixture.request('/admin/api/releases/' + releaseId19, 'DELETE', fixture.adminToken)
    expect(await errorCode(deleteMissing)).toMatchObject({ status: 404, code: 'not_found' })

    const release20 = await createRelease(fixture, '0.1.2', '空版本')
    const releaseId20 = release20['id'] as string
    const rollbackEmpty = await fixture.request('/admin/api/releases/' + releaseId20 + '/rollback', 'POST', fixture.adminToken, {})
    expect(await errorCode(rollbackEmpty)).toMatchObject({ status: 409, code: 'release_has_no_artifacts' })
    const deprecate20 = await fixture.request('/admin/api/releases/' + releaseId20 + '/deprecate', 'POST', fixture.adminToken, {})
    expect(deprecate20.status).toBe(200)
    const delete20 = await fixture.request('/admin/api/releases/' + releaseId20, 'DELETE', fixture.adminToken)
    expect(delete20.status).toBe(200)

    const release21 = await createRelease(fixture, '0.1.3', '草稿替换')
    const releaseId21 = release21['id'] as string
    const artifact21a = await fixture.uploadArtifact(releaseId21, NSIS, filenameFor(NSIS, '0.1.3'), makeArtifact(NSIS, 20, 3))
    const artifact21aId = artifact21a.artifact['artifactId'] as string
    const artifact21b = await fixture.uploadArtifact(releaseId21, NSIS, filenameFor(NSIS, '0.1.3'), makeArtifact(NSIS, 24, 4))
    const artifact21bId = artifact21b.artifact['artifactId'] as string
    expect(artifact21bId).not.toBe(artifact21aId)
    await expect(stat(join(fixture.releasesDir, 'artifacts', artifact21aId))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(fixture.releasesDir, 'artifacts', artifact21bId))).resolves.toBeTruthy()

    const missingTargetArtifact = await fixture.request(
      '/admin/api/releases/' + releaseId21 + '/publish', 'POST', fixture.adminToken, { targetKeys: [APPIMAGE_X64] },
    )
    expect(await errorCode(missingTargetArtifact)).toMatchObject({ status: 400, code: 'invalid_request', field: 'targetKeys' })
    const wrongReleaseArtifact = await fixture.request(
      '/admin/api/releases/' + releaseId18 + '/artifacts/' + artifact21bId + '?x=1', 'DELETE', fixture.adminToken,
    )
    expect(await errorCode(wrongReleaseArtifact)).toMatchObject({ status: 404, code: 'not_found' })
    const rollbackMissingTarget = await fixture.request(
      '/admin/api/releases/' + releaseId21 + '/rollback', 'POST', fixture.adminToken, { targetKeys: [APPIMAGE_X64] },
    )
    expect(await errorCode(rollbackMissingTarget)).toMatchObject({ status: 400, code: 'invalid_request', field: 'targetKeys' })
    const deleteArtifact = await fixture.request(
      '/admin/api/releases/' + releaseId21 + '/artifacts/' + artifact21bId, 'DELETE', fixture.adminToken,
    )
    expect(deleteArtifact.status).toBe(200)
    expect(await deleteArtifact.json()).toMatchObject({ deleted: true, release: { artifacts: [] } })
    const deleteArtifactAgain = await fixture.request(
      '/admin/api/releases/' + releaseId21 + '/artifacts/' + artifact21bId, 'DELETE', fixture.adminToken,
    )
    expect(await errorCode(deleteArtifactAgain)).toMatchObject({ status: 404, code: 'not_found' })
    const deleteArtifactMissingRelease = await fixture.request(
      '/admin/api/releases/rel_missing/artifacts/art_missing', 'DELETE', fixture.adminToken,
    )
    expect(await errorCode(deleteArtifactMissingRelease)).toMatchObject({ status: 404, code: 'not_found' })
    const publishMissingRelease = await fixture.request('/admin/api/releases/rel_missing/publish', 'POST', fixture.adminToken, {})
    expect(await errorCode(publishMissingRelease)).toMatchObject({ status: 404, code: 'not_found' })
    const rollbackMissingRelease = await fixture.request('/admin/api/releases/rel_missing/rollback', 'POST', fixture.adminToken, {})
    expect(await errorCode(rollbackMissingRelease)).toMatchObject({ status: 404, code: 'not_found' })
    const deprecateMissingRelease = await fixture.request('/admin/api/releases/rel_missing/deprecate', 'POST', fixture.adminToken, {})
    expect(await errorCode(deprecateMissingRelease)).toMatchObject({ status: 404, code: 'not_found' })
    const rollbackInvalidKeys = await fixture.request(
      '/admin/api/releases/' + releaseId18 + '/rollback', 'POST', fixture.adminToken, { targetKeys: ['nope'] },
    )
    expect(await errorCode(rollbackInvalidKeys)).toMatchObject({ status: 400, code: 'invalid_request', field: 'targetKeys' })
    const cancelForAudit = await fixture.request('/admin/api/releases/' + releaseId21 + '/uploads', 'POST', fixture.adminToken, {
      targetKey: NSIS, filename: 'cancel.exe', sizeBytes: 8,
    })
    const cancelForAuditId = (await cancelForAudit.json() as { uploadId: string }).uploadId
    expect((await fixture.request('/admin/api/releases/uploads/' + cancelForAuditId, 'DELETE', fixture.adminToken)).status).toBe(200)
    const deleteRelease21 = await fixture.request('/admin/api/releases/' + releaseId21, 'DELETE', fixture.adminToken)
    expect(deleteRelease21.status).toBe(200)

    const audits = fixture.readDb<{ action: string; result: string; summary: string | null }>(
      'SELECT action, result, summary FROM admin_audit_logs ORDER BY id',
    )
    expect(audits.some(row => row.action === 'release.create' && row.result === 'ok')).toBe(true)
    expect(audits.some(row => row.action === 'release.publish' && row.result === 'ok')).toBe(true)
    expect(audits.some(row => row.action === 'release.rollback' && row.summary?.includes('回退验证') === true)).toBe(true)
    expect(audits.some(row => row.action === 'release.update' && row.result === 'ok')).toBe(true)
    expect(audits.some(row => row.action === 'release.upload_init' && row.result === 'ok')).toBe(true)
    expect(audits.some(row => row.action === 'release.upload_complete' && row.result === 'ok')).toBe(true)
    expect(audits.some(row => row.action === 'release.upload_cancel' && row.result === 'ok')).toBe(true)
    expect(audits.some(row => row.action === 'release.artifact_delete' && row.result === 'ok')).toBe(true)
    expect(audits.some(row => row.action === 'release.deprecate' && row.result === 'ok')).toBe(true)
    expect(audits.some(row => row.action === 'release.delete' && row.result === 'ok')).toBe(true)
    expect(audits.some(row => row.action === 'release.create' && row.result === 'rejected')).toBe(true)
  })

  it('validates release creation and update payloads and handles authentication and route boundaries', async () => {
    const fixture = await createFixture()
    const created = await createRelease(fixture, '0.1.1', undefined, 0)
    expect(created['displayVersion']).toBe('0.1.1')

    const bodies: Array<[Record<string, unknown>, string]> = [
      [{ version: 7 }, 'version'],
      [{ version: '   ' }, 'version'],
      [{ version: '0.1.1', revision: '1' }, 'revision'],
      [{ version: '0.1.1', revision: -1 }, 'revision'],
      [{ version: '0.1.1', revision: 1.5 }, 'revision'],
      [{ version: '0.1.1', releaseNotes: 3 }, 'releaseNotes'],
      [{ version: '0.1.2', releaseNotes: 'a'.repeat(10_001) }, 'releaseNotes'],
      [{ version: 'not-a-version' }, 'version'],
    ]
    for (const [body, field] of bodies) {
      const response = await fixture.request('/admin/api/releases', 'POST', fixture.adminToken, body)
      expect(await errorCode(response), JSON.stringify(body)).toMatchObject({ status: 400, code: 'invalid_request', field })
    }
    const maxNotesCreate = await fixture.request('/admin/api/releases', 'POST', fixture.adminToken, {
      version: '0.1.3',
      releaseNotes: 'a'.repeat(10_000),
    })
    expect(maxNotesCreate.status).toBe(201)
    expect(((await maxNotesCreate.json()) as { releaseNotes: string }).releaseNotes).toHaveLength(10_000)

    const releaseId = created['id'] as string
    const patchMissing = await fixture.request('/admin/api/releases/' + releaseId, 'PATCH', fixture.adminToken, {})
    expect(await errorCode(patchMissing)).toMatchObject({ status: 400, code: 'invalid_request', field: 'releaseNotes' })
    const patchTooLong = await fixture.request('/admin/api/releases/' + releaseId, 'PATCH', fixture.adminToken, {
      releaseNotes: 'a'.repeat(10_001),
    })
    expect(await errorCode(patchTooLong)).toMatchObject({ status: 400, code: 'invalid_request', field: 'releaseNotes' })
    const patchMaxLength = await fixture.request('/admin/api/releases/' + releaseId, 'PATCH', fixture.adminToken, {
      releaseNotes: 'b'.repeat(10_000),
    })
    expect(patchMaxLength.status).toBe(200)
    expect(((await patchMaxLength.json()) as { releaseNotes: string }).releaseNotes).toHaveLength(10_000)
    const patchUnknown = await fixture.request('/admin/api/releases/rel_missing', 'PATCH', fixture.adminToken, { releaseNotes: 'x' })
    expect(await errorCode(patchUnknown)).toMatchObject({ status: 404, code: 'not_found' })

    const noAuth = await fixture.request('/admin/api/releases')
    expect(await errorCode(noAuth)).toMatchObject({ status: 401, code: 'unauthorized' })
    const badAuth = await fixture.request('/admin/api/releases', 'GET', 'bad-token')
    expect(await errorCode(badAuth)).toMatchObject({ status: 401, code: 'unauthorized' })

    const collectionMethod = await fixture.request('/admin/api/releases', 'DELETE', fixture.adminToken)
    expect(await errorCode(collectionMethod)).toMatchObject({ status: 405, code: 'method_not_allowed', allow: 'GET, POST' })
    const releaseMethod = await fixture.request('/admin/api/releases/' + releaseId, 'GET', fixture.adminToken)
    expect(await errorCode(releaseMethod)).toMatchObject({ status: 405, code: 'method_not_allowed', allow: 'PATCH, DELETE' })
    const initMethod = await fixture.request('/admin/api/releases/' + releaseId + '/uploads', 'GET', fixture.adminToken)
    expect(await errorCode(initMethod)).toMatchObject({ status: 405, code: 'method_not_allowed', allow: 'POST' })
    const completeMethod = await fixture.request('/admin/api/releases/uploads/upl_x/complete', 'GET', fixture.adminToken)
    expect(await errorCode(completeMethod)).toMatchObject({ status: 405, code: 'method_not_allowed', allow: 'POST' })
    const cancelMethod = await fixture.request('/admin/api/releases/uploads/upl_x', 'POST', fixture.adminToken)
    expect(await errorCode(cancelMethod)).toMatchObject({ status: 405, code: 'method_not_allowed', allow: 'DELETE' })
    const partMethod = await fixture.request('/admin/api/releases/uploads/upl_x/parts/0', 'POST', fixture.adminToken)
    expect(await errorCode(partMethod)).toMatchObject({ status: 405, code: 'method_not_allowed', allow: 'PUT' })
    const actionMethod = await fixture.request('/admin/api/releases/' + releaseId + '/publish', 'GET', fixture.adminToken)
    expect(await errorCode(actionMethod)).toMatchObject({ status: 405, code: 'method_not_allowed', allow: 'POST' })
    const artifactMethod = await fixture.request('/admin/api/releases/' + releaseId + '/artifacts/art_x', 'GET', fixture.adminToken)
    expect(await errorCode(artifactMethod)).toMatchObject({ status: 405, code: 'method_not_allowed', allow: 'DELETE' })

    const unknownPaths: Array<[string, string]> = [
      ['/admin/api/releases/uploads/upl_x/other', 'GET'],
      ['/admin/api/releases/uploads/upl_x/parts/0/extra', 'GET'],
      ['/admin/api/releases/' + releaseId + '/other', 'POST'],
      ['/admin/api/releases/' + releaseId + '/x/y', 'GET'],
    ]
    for (const [path, method] of unknownPaths) {
      const response = await fixture.request(path, method, fixture.adminToken, method === 'POST' ? {} : undefined)
      expect(await errorCode(response), path).toMatchObject({ status: 404, code: 'not_found' })
    }
    const malformedAdminPath = await fixture.rawRequest('/admin/api/releases/%E0%A4%A', {
      method: 'PATCH', headers: { authorization: 'Bearer ' + fixture.adminToken, 'content-type': 'application/json' }, body: Buffer.from('{}'),
    })
    expect(JSON.parse(malformedAdminPath.body.toString('utf8'))).toMatchObject({ error: { code: 'not_found' } })

    const invalidJsonPaths: Array<[string, string]> = [
      ['/admin/api/releases', 'POST'],
      ['/admin/api/releases/' + releaseId, 'PATCH'],
      ['/admin/api/releases/' + releaseId + '/uploads', 'POST'],
      ['/admin/api/releases/uploads/upl_x/complete', 'POST'],
      ['/admin/api/releases/' + releaseId + '/publish', 'POST'],
      ['/admin/api/releases/' + releaseId + '/rollback', 'POST'],
      ['/admin/api/releases/' + releaseId + '/deprecate', 'POST'],
    ]
    for (const [path, method] of invalidJsonPaths) {
      const response = await fixture.request(path, method, fixture.adminToken, undefined, { 'content-type': 'application/json' })
      expect(await errorCode(response), path).toMatchObject({ status: 400, code: 'invalid_request' })
    }

    const uploadMissingRelease = await fixture.request(
      '/admin/api/releases/rel_missing/uploads', 'POST', fixture.adminToken,
      { targetKey: APPIMAGE_X64, filename: filenameFor(APPIMAGE_X64), sizeBytes: 10 },
    )
    expect(await errorCode(uploadMissingRelease)).toMatchObject({ status: 404, code: 'not_found' })

    const initCases: Array<[Record<string, unknown>, number, string, string?]> = [
      [{ targetKey: 7, filename: 'a.AppImage', sizeBytes: 10 }, 400, 'invalid_request', 'targetKey'],
      [{ targetKey: 'nope', filename: 'a.AppImage', sizeBytes: 10 }, 400, 'invalid_request', 'targetKey'],
      [{ targetKey: APPIMAGE_X64, filename: 7, sizeBytes: 10 }, 400, 'invalid_request', 'filename'],
      [{ targetKey: APPIMAGE_X64, filename: 'a.tar.gz', sizeBytes: 10 }, 400, 'invalid_request', 'filename'],
      [{ targetKey: APPIMAGE_X64, filename: 'a..AppImage', sizeBytes: 10 }, 400, 'invalid_request', 'filename'],
      [{ targetKey: APPIMAGE_X64, filename: 'a\x01.AppImage', sizeBytes: 10 }, 400, 'invalid_request', 'filename'],
      [{ targetKey: APPIMAGE_X64, filename: 'a.AppImage', sizeBytes: '10' }, 400, 'invalid_request', 'sizeBytes'],
      [{ targetKey: APPIMAGE_X64, filename: 'a.AppImage', sizeBytes: 0 }, 400, 'invalid_request', 'sizeBytes'],
      [{ targetKey: APPIMAGE_X64, filename: 'a.AppImage', sizeBytes: 1.5 }, 400, 'invalid_request', 'sizeBytes'],
      [{ targetKey: APPIMAGE_X64, filename: 'a.AppImage', sizeBytes: 5000 }, 413, 'payload_too_large'],
      [{ targetKey: APPIMAGE_X64, filename: 'a.AppImage', sizeBytes: 10, expectedSha256: 'ABC' }, 400, 'invalid_request', 'expectedSha256'],
    ]
    for (const [body, status, code, field] of initCases) {
      const response = await fixture.request('/admin/api/releases/' + releaseId + '/uploads', 'POST', fixture.adminToken, body)
      expect(await errorCode(response), JSON.stringify(body)).toMatchObject({ status, code, ...(field === undefined ? {} : { field }) })
    }

    const pathStripped = await fixture.request('/admin/api/releases/' + releaseId + '/uploads', 'POST', fixture.adminToken, {
      targetKey: DEB_X64, filename: 'nested/path/file.deb', sizeBytes: 12,
    })
    expect(pathStripped.status).toBe(201)
    const pathStrippedBody = await pathStripped.json() as { uploadId: string; chunkBytes: number; expiresAt: number }
    expect(pathStrippedBody).toMatchObject({ chunkBytes: 16, expiresAt: START + 1000 })
    const uploadRow = fixture.readDb<{ filename: string }>('SELECT filename FROM client_release_uploads WHERE id = ?', pathStrippedBody.uploadId)
    expect(uploadRow[0]?.filename).toBe('file.deb')
    const cancelOne = await fixture.request('/admin/api/releases/uploads/' + pathStrippedBody.uploadId, 'DELETE', fixture.adminToken)
    expect(cancelOne.status).toBe(200)
    expect(await cancelOne.json()).toEqual({ cancelled: true })
    const cancelMissing = await fixture.request('/admin/api/releases/uploads/upl_missing', 'DELETE', fixture.adminToken)
    expect(await errorCode(cancelMissing)).toMatchObject({ status: 404, code: 'not_found' })
    const completeMissing = await fixture.request('/admin/api/releases/uploads/upl_missing/complete', 'POST', fixture.adminToken, {})
    expect(await errorCode(completeMissing)).toMatchObject({ status: 404, code: 'not_found' })
    const deprecateRelease = await fixture.request('/admin/api/releases/' + releaseId + '/deprecate', 'POST', fixture.adminToken, {})
    expect(deprecateRelease.status).toBe(200)
  })

  it('publishes 0.1.2 with fixed -kylin filenames across all six targets and upgrades 0.1.1-kylin.20 and 0.1.1 clients', async () => {
    const fixture = await createFixture()
    const release = await createRelease(fixture, '0.1.2', 'V0.1.2 固定 -kylin 发行版')
    expect(release).toMatchObject({
      appVersion: '0.1.2',
      revision: 0,
      displayVersion: '0.1.2',
      status: 'draft',
    })
    const releaseId = release['id'] as string

    const targetFiles: ReadonlyArray<readonly [typeof ALL_TARGETS[number], string]> = [
      [NSIS, 'jizai-harness-windows-0.1.2-setup-x64.exe'],
      [PORTABLE_ZIP, 'jizai-harness-windows-0.1.2-portable-x64.zip'],
      [DEB_X64, 'jz-harness_0.1.2-kylin_amd64.deb'],
      [APPIMAGE_X64, 'jz-harness-0.1.2-kylin-x86_64.AppImage'],
      [DEB_ARM, 'jz-harness_0.1.2-kylin_arm64.deb'],
      [APPIMAGE_ARM, 'jz-harness-0.1.2-kylin-arm64.AppImage'],
    ]
    const uploadedByTarget = new Map<string, { artifactId: string; filename: string; sha256: string }>()
    for (const [targetKey, filename] of targetFiles) {
      const bytes = makeArtifact(targetKey, 44, filename.length)
      const uploaded = await fixture.uploadArtifact(releaseId, targetKey, filename, bytes)
      expect(uploaded.artifact).toMatchObject({
        releaseId,
        targetKey,
        filename,
        sizeBytes: 44,
        sha256: sha256(bytes),
      })
      uploadedByTarget.set(targetKey, {
        artifactId: uploaded.artifact['artifactId'] as string,
        filename,
        sha256: sha256(bytes),
      })
    }

    const published = await fixture.request('/admin/api/releases/' + releaseId + '/publish', 'POST', fixture.adminToken, {})
    expect(published.status).toBe(200)
    const publishedBody = await published.json() as { release: Record<string, unknown>; pointers: Array<Record<string, unknown>> }
    expect(publishedBody.release).toMatchObject({ status: 'published', displayVersion: '0.1.2' })
    expect(publishedBody.pointers).toHaveLength(6)

    for (const targetKey of [APPIMAGE_X64, APPIMAGE_ARM, DEB_X64, NSIS] as const) {
      const expectedArtifact = uploadedByTarget.get(targetKey)
      if (expectedArtifact === undefined) throw new Error('missing artifact for ' + targetKey)

      const fromKylin20 = await fixture.request(
        '/updates/check?targetKey=' + targetKey + '&appVersion=' + encodeURIComponent('0.1.1-kylin.20'),
        'GET', undefined, undefined, fixture.keyHeaders(),
      )
      expect(fromKylin20.status).toBe(200)
      expect(await fromKylin20.json()).toMatchObject({
        updateAvailable: true,
        isRollback: false,
        targetKey,
        currentVersion: { appVersion: '0.1.1', revision: 20, displayVersion: '0.1.1-kylin.20' },
        release: {
          releaseId,
          appVersion: '0.1.2',
          revision: 0,
          displayVersion: '0.1.2',
          artifact: {
            artifactId: expectedArtifact.artifactId,
            targetKey,
            filename: expectedArtifact.filename,
            sha256: expectedArtifact.sha256,
          },
        },
      })

      const fromBare011 = await fixture.request(
        '/updates/check?targetKey=' + targetKey + '&appVersion=0.1.1',
        'GET', undefined, undefined, fixture.keyHeaders(),
      )
      expect(fromBare011.status).toBe(200)
      expect(await fromBare011.json()).toMatchObject({
        updateAvailable: true,
        isRollback: false,
        targetKey,
        currentVersion: { appVersion: '0.1.1', revision: 0, displayVersion: '0.1.1' },
        release: {
          releaseId,
          appVersion: '0.1.2',
          revision: 0,
          displayVersion: '0.1.2',
        },
      })

      const from012 = await fixture.request(
        '/updates/check?targetKey=' + targetKey + '&appVersion=0.1.2',
        'GET', undefined, undefined, fixture.keyHeaders(),
      )
      expect(from012.status).toBe(200)
      expect(await from012.json()).toEqual({
        updateAvailable: false,
        targetKey,
        currentVersion: { appVersion: '0.1.2', revision: 0, displayVersion: '0.1.2' },
        release: null,
      })
    }
  })

  it('validates part ordering, size limits, magic bytes, checksums, replacement guards, expiry cleanup, and deprecation', async () => {
    const fixture = await createFixture()
    const release = await createRelease(fixture, '0.2.0', '上传验证')
    const releaseId = release['id'] as string

    const initUpload = async (body: Record<string, unknown>): Promise<string> => {
      const response = await fixture.request('/admin/api/releases/' + releaseId + '/uploads', 'POST', fixture.adminToken, body)
      const text = await response.text()
      expect(response.status, text).toBe(201)
      return (JSON.parse(text) as { uploadId: string }).uploadId
    }

    const uploadId = await initUpload({ targetKey: NSIS, filename: 'setup.exe', sizeBytes: 24 })
    const unknownPart = await fixture.putPart('upl_missing', '0', Buffer.from('x'), fixture.adminToken)
    expect(await errorCode(unknownPart)).toMatchObject({ status: 404, code: 'not_found' })
    for (const index of ['abc', '01', '9'.repeat(400)]) {
      const response = await fixture.putPart(uploadId, index, Buffer.from('x'), fixture.adminToken)
      expect(await errorCode(response), index).toMatchObject({ status: 400, code: 'invalid_request', field: 'partIndex' })
    }
    const wrongOrder = await fixture.putPart(uploadId, '1', Buffer.from('x'), fixture.adminToken)
    expect(await errorCode(wrongOrder)).toMatchObject({ status: 409, code: 'upload_part_conflict' })
    const emptyPart = await fixture.putPart(uploadId, '0', Buffer.alloc(0), fixture.adminToken)
    expect(await errorCode(emptyPart)).toMatchObject({ status: 409, code: 'upload_part_conflict' })
    const tooLarge = await fixture.putPart(uploadId, '0', Buffer.alloc(17), fixture.adminToken)
    expect(await errorCode(tooLarge)).toMatchObject({ status: 413, code: 'payload_too_large' })
    await expect(stat(join(fixture.releasesDir, '.tmp', uploadId + '.part'))).resolves.toBeTruthy()
    const goodPart = await fixture.putPart(uploadId, '0', Buffer.alloc(16, 1), fixture.adminToken)
    expect(goodPart.status).toBe(200)
    expect(await goodPart.json()).toEqual({ uploadId, partIndex: 0, receivedBytes: 16, nextPartIndex: 1 })

    const smallUpload = await initUpload({ targetKey: NSIS, filename: 'small.exe', sizeBytes: 8 })
    const overflowPart = await fixture.putPart(smallUpload, '0', Buffer.alloc(12), fixture.adminToken)
    expect(await errorCode(overflowPart)).toMatchObject({ status: 409, code: 'upload_part_conflict' })
    const incomplete = await fixture.request('/admin/api/releases/uploads/' + smallUpload + '/complete', 'POST', fixture.adminToken, {})
    expect(await errorCode(incomplete)).toMatchObject({ status: 409, code: 'upload_part_conflict' })
    const cancelSmall = await fixture.request('/admin/api/releases/uploads/' + smallUpload, 'DELETE', fixture.adminToken)
    expect(cancelSmall.status).toBe(200)

    const expectedBytes = makeArtifact(NSIS, 24, 5)
    const expectedUpload = await initUpload({
      targetKey: NSIS, filename: 'expected.exe', sizeBytes: expectedBytes.length, expectedSha256: sha256(expectedBytes),
    })
    expect((await fixture.putPart(expectedUpload, '0', expectedBytes.subarray(0, 16), fixture.adminToken)).status).toBe(200)
    expect((await fixture.putPart(expectedUpload, '1', expectedBytes.subarray(16), fixture.adminToken)).status).toBe(200)
    const badCompleteSha = await fixture.request(
      '/admin/api/releases/uploads/' + expectedUpload + '/complete', 'POST', fixture.adminToken, { expectedSha256: 'bad' },
    )
    expect(await errorCode(badCompleteSha)).toMatchObject({ status: 400, code: 'invalid_request', field: 'expectedSha256' })
    const completeWithOtherSha = await fixture.request(
      '/admin/api/releases/uploads/' + expectedUpload + '/complete', 'POST', fixture.adminToken, { expectedSha256: 'a'.repeat(64) },
    )
    expect(await errorCode(completeWithOtherSha)).toMatchObject({ status: 400, code: 'checksum_mismatch' })

    const mismatchBytes = makeArtifact(NSIS, 16, 6)
    const mismatchUpload = await initUpload({
      targetKey: NSIS, filename: 'mismatch.exe', sizeBytes: 16, expectedSha256: 'b'.repeat(64),
    })
    expect((await fixture.putPart(mismatchUpload, '0', mismatchBytes, fixture.adminToken)).status).toBe(200)
    const mismatchComplete = await fixture.request('/admin/api/releases/uploads/' + mismatchUpload + '/complete', 'POST', fixture.adminToken, {})
    expect(await errorCode(mismatchComplete)).toMatchObject({ status: 400, code: 'checksum_mismatch' })
    expect((await fixture.request('/admin/api/releases/uploads/' + mismatchUpload, 'DELETE', fixture.adminToken)).status).toBe(200)

    const bodyMismatchUpload = await initUpload({ targetKey: NSIS, filename: 'bodymismatch.exe', sizeBytes: 16 })
    expect((await fixture.putPart(bodyMismatchUpload, '0', mismatchBytes, fixture.adminToken)).status).toBe(200)
    const bodyMismatchComplete = await fixture.request(
      '/admin/api/releases/uploads/' + bodyMismatchUpload + '/complete', 'POST', fixture.adminToken, { expectedSha256: 'c'.repeat(64) },
    )
    expect(await errorCode(bodyMismatchComplete)).toMatchObject({ status: 400, code: 'checksum_mismatch' })
    expect((await fixture.request('/admin/api/releases/uploads/' + bodyMismatchUpload, 'DELETE', fixture.adminToken)).status).toBe(200)

    const badMagicBytes = Buffer.from('NOT-MZ-BYTES-16')
    const badMagicUpload = await initUpload({ targetKey: NSIS, filename: 'badmagic.exe', sizeBytes: badMagicBytes.length })
    expect((await fixture.putPart(badMagicUpload, '0', badMagicBytes, fixture.adminToken)).status).toBe(200)
    const badMagicComplete = await fixture.request('/admin/api/releases/uploads/' + badMagicUpload + '/complete', 'POST', fixture.adminToken, {})
    expect(await errorCode(badMagicComplete)).toMatchObject({ status: 400, code: 'checksum_mismatch' })

    const shortDebBytes = Buffer.from('!<ar')
    const shortDebUpload = await initUpload({ targetKey: DEB_X64, filename: 'short.deb', sizeBytes: shortDebBytes.length })
    expect((await fixture.putPart(shortDebUpload, '0', shortDebBytes, fixture.adminToken)).status).toBe(200)
    const shortDebComplete = await fixture.request('/admin/api/releases/uploads/' + shortDebUpload + '/complete', 'POST', fixture.adminToken, {})
    expect(await errorCode(shortDebComplete)).toMatchObject({ status: 400, code: 'checksum_mismatch' })

    const replaceBytes = makeArtifact(NSIS, 24, 7)
    await fixture.uploadArtifact(releaseId, NSIS, 'replace.exe', replaceBytes)
    const replaceUpload = await fixture.request('/admin/api/releases/' + releaseId + '/uploads', 'POST', fixture.adminToken, {
      targetKey: NSIS, filename: 'replace2.exe', sizeBytes: 24,
    })
    expect(replaceUpload.status).toBe(201)
    const replaceUploadId = (await replaceUpload.json() as { uploadId: string }).uploadId
    expect((await fixture.putPart(replaceUploadId, '0', makeArtifact(NSIS, 16, 8).subarray(0, 16), fixture.adminToken)).status).toBe(200)
    expect((await fixture.putPart(replaceUploadId, '1', makeArtifact(NSIS, 24, 8).subarray(16), fixture.adminToken)).status).toBe(200)
    const replaced = await fixture.request('/admin/api/releases/uploads/' + replaceUploadId + '/complete', 'POST', fixture.adminToken, {})
    expect(replaced.status).toBe(200)

    const draft = await createRelease(fixture, '0.2.1', '作废上传')
    const draftId = draft['id'] as string
    const initDraft = await fixture.request('/admin/api/releases/' + draftId + '/uploads', 'POST', fixture.adminToken, {
      targetKey: NSIS, filename: 'draft.exe', sizeBytes: 12,
    })
    const draftUploadId = (await initDraft.json() as { uploadId: string }).uploadId
    await fixture.request('/admin/api/releases/' + draftId + '/deprecate', 'POST', fixture.adminToken, {})
    const deprecatedComplete = await fixture.request('/admin/api/releases/uploads/' + draftUploadId + '/complete', 'POST', fixture.adminToken, {})
    expect(await errorCode(deprecatedComplete)).toMatchObject({ status: 409, code: 'release_not_editable' })
    expect((await fixture.request('/admin/api/releases/' + draftId, 'DELETE', fixture.adminToken)).status).toBe(200)
    await expect(stat(join(fixture.releasesDir, '.tmp', draftUploadId + '.part'))).rejects.toMatchObject({ code: 'ENOENT' })

    const orphanBytes = makeArtifact(NSIS, 16, 9)
    const expiringUpload = await initUpload({ targetKey: NSIS, filename: 'expire.exe', sizeBytes: 16 })
    expect((await fixture.putPart(expiringUpload, '0', orphanBytes, fixture.adminToken)).status).toBe(200)
    await expect(stat(join(fixture.releasesDir, '.tmp', expiringUpload + '.part'))).resolves.toBeTruthy()
    fixture.advance(1001)
    await initUpload({ targetKey: NSIS, filename: 'fresh.exe', sizeBytes: 16 })
    expect(fixture.readDb('SELECT id FROM client_release_uploads WHERE id = ?', expiringUpload)).toEqual([])
    await expect(stat(join(fixture.releasesDir, '.tmp', expiringUpload + '.part'))).rejects.toMatchObject({ code: 'ENOENT' })

    const publishForActiveGuard = await fixture.request('/admin/api/releases/' + releaseId + '/publish', 'POST', fixture.adminToken, {})
    expect(publishForActiveGuard.status).toBe(200)
    const replacementInit = await fixture.request('/admin/api/releases/' + releaseId + '/uploads', 'POST', fixture.adminToken, {
      targetKey: NSIS, filename: 'active-replace.exe', sizeBytes: 24,
    })
    const replacementUploadId = (await replacementInit.json() as { uploadId: string }).uploadId
    const replacementBytes = makeArtifact(NSIS, 24, 10)
    expect((await fixture.putPart(replacementUploadId, '0', replacementBytes.subarray(0, 16), fixture.adminToken)).status).toBe(200)
    expect((await fixture.putPart(replacementUploadId, '1', replacementBytes.subarray(16), fixture.adminToken)).status).toBe(200)
    const activeReplaceComplete = await fixture.request(
      '/admin/api/releases/uploads/' + replacementUploadId + '/complete', 'POST', fixture.adminToken, {},
    )
    expect(await errorCode(activeReplaceComplete)).toMatchObject({ status: 409, code: 'release_currently_active' })
    expect((await fixture.request('/admin/api/releases/uploads/' + replacementUploadId, 'DELETE', fixture.adminToken)).status).toBe(200)

    const artifactId = fixture.readDb<{ id: string }>(
      'SELECT id FROM client_release_artifacts WHERE release_id = ? AND target_key = ?', releaseId, NSIS,
    )[0]?.id
    const activeArtifactDelete = await fixture.request(
      '/admin/api/releases/' + releaseId + '/artifacts/' + String(artifactId), 'DELETE', fixture.adminToken,
    )
    expect(await errorCode(activeArtifactDelete)).toMatchObject({ status: 409, code: 'release_currently_active' })
  })

  it('rejects and cleans up expired upload sessions on part writes and completion', async () => {
    const fixture = await createFixture()
    const release = await createRelease(fixture, '0.2.2', 'TTL 校验')
    const releaseId = release['id'] as string
    const initUpload = async (filename: string): Promise<string> => {
      const response = await fixture.request('/admin/api/releases/' + releaseId + '/uploads', 'POST', fixture.adminToken, {
        targetKey: NSIS, filename, sizeBytes: 16,
      })
      expect(response.status).toBe(201)
      return (await response.json() as { uploadId: string }).uploadId
    }

    const writeUploadId = await initUpload('expired-part.exe')
    const writeTemp = join(fixture.releasesDir, '.tmp', writeUploadId + '.part')
    expect((await fixture.putPart(writeUploadId, '0', makeArtifact(NSIS, 12, 11), fixture.adminToken)).status).toBe(200)
    await expect(stat(writeTemp)).resolves.toBeTruthy()
    fixture.advance(1001)
    const expiredPart = await fixture.putPart(writeUploadId, '1', makeArtifact(NSIS, 4, 12), fixture.adminToken)
    expect(await errorCode(expiredPart)).toMatchObject({ status: 404, code: 'not_found' })
    expect(fixture.readDb('SELECT id FROM client_release_uploads WHERE id = ?', writeUploadId)).toEqual([])
    await expect(stat(writeTemp)).rejects.toMatchObject({ code: 'ENOENT' })

    const completeUploadId = await initUpload('expired-complete.exe')
    const completeTemp = join(fixture.releasesDir, '.tmp', completeUploadId + '.part')
    expect((await fixture.putPart(completeUploadId, '0', makeArtifact(NSIS, 16, 13), fixture.adminToken)).status).toBe(200)
    await expect(stat(completeTemp)).resolves.toBeTruthy()
    fixture.advance(1001)
    const expiredComplete = await fixture.request(
      '/admin/api/releases/uploads/' + completeUploadId + '/complete', 'POST', fixture.adminToken, {},
    )
    expect(await errorCode(expiredComplete)).toMatchObject({ status: 404, code: 'not_found' })
    expect(fixture.readDb('SELECT id FROM client_release_uploads WHERE id = ?', completeUploadId)).toEqual([])
    await expect(stat(completeTemp)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('cleans up temporary state when a transactional pointer write fails and enforces the four-part concurrency cap', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-release-service-'))
    onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
    const releasesDir = join(root, 'releases')
    await mkdir(releasesDir, { recursive: true })
    const db = await openEnterpriseDb({
      dbPath: ':memory:',
      bootstrapAdminUsername: 'admin',
      bootstrapAdminPassword: randomBytes(24).toString('base64url'),
    })
    onTestFinished(() => { db.close() })
    let now = START
    const config: ReleaseServiceConfig = {
      dir: releasesDir, maxArtifactBytes: 1024, maxChunkBytes: 4, uploadTtlMs: 1000,
    }
    const service = new ReleaseService(db, config, () => now)
    const release = service.createRelease({ version: '0.3.0', releaseNotes: 'direct' }, 'usr_admin')
    expect(release.ok).toBe(true)
    if (!release.ok) return
    const init = await service.initUpload(release.value.id, {
      targetKey: NSIS, filename: 'direct.exe', sizeBytes: 4,
    }, 'usr_admin')
    expect(init.ok).toBe(true)
    if (!init.ok) return
    const stream = (bytes: Buffer, gate?: Promise<void>) => (async function* () {
      yield bytes
      if (gate !== undefined) await gate
    })()

    const gates: Array<() => void> = []
    const parallelUploads: Array<{ uploadId: string; gate: Promise<void> }> = []
    for (let index = 0; index < 4; index += 1) {
      const uploaded = await service.initUpload(release.value.id, {
        targetKey: NSIS, filename: 'parallel-' + String(index) + '.exe', sizeBytes: 4,
      }, 'usr_admin')
      expect(uploaded.ok).toBe(true)
      if (!uploaded.ok) return
      let releaseGate: () => void = () => {}
      const gate = new Promise<void>((resolve) => { releaseGate = resolve })
      gates.push(releaseGate)
      parallelUploads.push({ uploadId: uploaded.value.uploadId, gate })
    }
    const promises = parallelUploads.map(({ uploadId, gate }) =>
      service.writePart(uploadId, '0', stream(Buffer.from('ab'), gate)))
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    const fifthUpload = await service.initUpload(release.value.id, {
      targetKey: NSIS, filename: 'fifth.exe', sizeBytes: 4,
    }, 'usr_admin')
    expect(fifthUpload.ok).toBe(true)
    if (!fifthUpload.ok) return
    const fifth = await service.writePart(fifthUpload.value.uploadId, '0', stream(Buffer.from('ab')))
    expect(fifth).toMatchObject({ ok: false, error: 'service_unavailable' })
    for (const releaseGate of gates) releaseGate()
    const results = await Promise.all(promises)
    expect(results.filter(result => result.ok)).toHaveLength(4)

    const shared = await service.initUpload(release.value.id, {
      targetKey: NSIS, filename: 'shared.exe', sizeBytes: 4,
    }, 'usr_admin')
    expect(shared.ok).toBe(true)
    if (!shared.ok) return
    let sharedGateResolve: () => void = () => {}
    const sharedGate = new Promise<void>((resolve) => { sharedGateResolve = resolve })
    const firstShared = service.writePart(shared.value.uploadId, '0', stream(Buffer.from('MZ'), sharedGate))
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    const secondShared = service.writePart(shared.value.uploadId, '0', stream(Buffer.from('MZ')))
    sharedGateResolve()
    const sharedResults = await Promise.all([firstShared, secondShared])
    expect(sharedResults.filter(result => result.ok)).toHaveLength(1)
    expect(sharedResults.filter(result => !result.ok && result.error === 'upload_part_conflict')).toHaveLength(1)
    expect((await stat(join(releasesDir, '.tmp', shared.value.uploadId + '.part'))).size).toBe(2)

    now += 600
    const ttlInit = await service.initUpload(release.value.id, {
      targetKey: NSIS, filename: 'ttl.exe', sizeBytes: 4,
    }, 'usr_admin')
    expect(ttlInit.ok).toBe(true)
    if (!ttlInit.ok) return
    expect((await service.writePart(ttlInit.value.uploadId, '0', stream(Buffer.from('ab')))).ok).toBe(true)
    expect(db.prepare('SELECT expires_at AS expiresAt FROM client_release_uploads WHERE id = ?')
      .get(ttlInit.value.uploadId)).toEqual({ expiresAt: START + 1_600 })
    now += 600
    expect((await service.writePart(ttlInit.value.uploadId, '1', stream(Buffer.from('cd')))).ok).toBe(true)
    expect(db.prepare('SELECT expires_at AS expiresAt FROM client_release_uploads WHERE id = ?')
      .get(ttlInit.value.uploadId)).toEqual({ expiresAt: START + 2_200 })

    const secondInit = await service.initUpload(release.value.id, {
      targetKey: NSIS, filename: 'direct2.exe', sizeBytes: 4,
    }, 'usr_admin')
    expect(secondInit.ok).toBe(true)
    if (!secondInit.ok) return
    const continued = await service.writePart(
      secondInit.value.uploadId, '0',
      (async function* () {
        yield Buffer.alloc(5)
        yield Buffer.from('x')
      })(),
    )
    expect(continued).toMatchObject({ ok: false, error: 'payload_too_large' })
    const empty = await service.writePart(secondInit.value.uploadId, '0', stream(Buffer.alloc(0)))
    expect(empty).toMatchObject({ ok: false, error: 'upload_part_conflict' })
    const valid = await service.writePart(secondInit.value.uploadId, '0', stream(Buffer.from('MZ00')))
    expect(valid.ok).toBe(true)
    const completed = await service.completeUpload(secondInit.value.uploadId, {}, 'usr_admin')
    expect(completed.ok).toBe(true)
    const artifact = completed.ok ? completed.value.artifact : undefined

    now = START + 2_200
    const missingInit = await service.initUpload(release.value.id, {
      targetKey: NSIS, filename: 'missing-temp.exe', sizeBytes: 4,
    }, 'usr_admin')
    expect(missingInit.ok).toBe(true)
    if (missingInit.ok) {
      expect((await service.writePart(missingInit.value.uploadId, '0', stream(Buffer.from('MZ00')))).ok).toBe(true)
      await rm(join(releasesDir, '.tmp', missingInit.value.uploadId + '.part'))
      expect(await service.completeUpload(missingInit.value.uploadId, {}, 'usr_admin'))
        .toMatchObject({ ok: false, error: 'upload_part_conflict' })
    }
    const shortInit = await service.initUpload(release.value.id, {
      targetKey: NSIS, filename: 'short-temp.exe', sizeBytes: 4,
    }, 'usr_admin')
    expect(shortInit.ok).toBe(true)
    if (shortInit.ok) {
      expect((await service.writePart(shortInit.value.uploadId, '0', stream(Buffer.from('MZ00')))).ok).toBe(true)
      await writeFile(join(releasesDir, '.tmp', shortInit.value.uploadId + '.part'), Buffer.from('MZ'))
      expect(await service.completeUpload(shortInit.value.uploadId, {}, 'usr_admin'))
        .toMatchObject({ ok: false, error: 'upload_part_conflict' })
    }
    const dirInit = await service.initUpload(release.value.id, {
      targetKey: NSIS, filename: 'dir-temp.exe', sizeBytes: 4,
    }, 'usr_admin')
    expect(dirInit.ok).toBe(true)
    if (dirInit.ok) {
      expect((await service.writePart(dirInit.value.uploadId, '0', stream(Buffer.from('MZ00')))).ok).toBe(true)
      const directoryTemp = join(releasesDir, '.tmp', dirInit.value.uploadId + '.part')
      await rm(directoryTemp)
      await mkdir(directoryTemp)
      expect(await service.completeUpload(dirInit.value.uploadId, {}, 'usr_admin'))
        .toMatchObject({ ok: false, error: 'upload_part_conflict' })
    }
    const casInit = await service.initUpload(release.value.id, {
      targetKey: NSIS, filename: 'cas-fail.exe', sizeBytes: 4,
    }, 'usr_admin')
    expect(casInit.ok).toBe(true)
    if (casInit.ok) {
      const casUploadId = casInit.value.uploadId
      const racing = (async function* () {
        yield Buffer.from('MZ')
        db.prepare('UPDATE client_release_uploads SET next_part_index = 9 WHERE id = ?').run(casUploadId)
      })()
      expect(await service.writePart(casUploadId, '0', racing))
        .toMatchObject({ ok: false, error: 'upload_part_conflict' })
    }

    const streamInit = await service.initUpload(release.value.id, {
      targetKey: NSIS, filename: 'stream-error.exe', sizeBytes: 10,
    }, 'usr_admin')
    expect(streamInit.ok).toBe(true)
    if (streamInit.ok) {
      const brokenStream = (async function* () {
        yield Buffer.from('MZ')
        throw new Error('stream broken')
      })()
      await expect(service.writePart(streamInit.value.uploadId, '0', brokenStream)).rejects.toThrow('stream broken')
      const streamTemp = join(releasesDir, '.tmp', streamInit.value.uploadId + '.part')
      expect((await stat(streamTemp)).size).toBe(0)
      const nonErrorStream = (async function* () {
        yield Buffer.from('MZ')
        await {
          then(_resolve: (value: undefined) => void, reject: (reason: unknown) => void) {
            reject('non-error failure')
          },
        }
      })()
      await expect(service.writePart(streamInit.value.uploadId, '0', nonErrorStream)).rejects.toThrow('non-error failure')
      expect((await stat(streamTemp)).size).toBe(0)
    }
    db.exec("CREATE TRIGGER fail_publish BEFORE UPDATE ON client_releases BEGIN SELECT RAISE(ABORT, 'boom'); END")
    expect(() => service.publishRelease(release.value.id, {}, 'usr_admin')).toThrow(/boom/u)
    db.exec('DROP TRIGGER fail_publish')
    const publish = service.publishRelease(release.value.id, {}, 'usr_admin')
    expect(publish.ok).toBe(true)
    if (publish.ok && artifact !== undefined) {
      expect(publish.value.pointers[0]?.artifactId).toBe(artifact.artifactId)
    }
  })
})

describe('client update routes and artifact downloads', () => {
  async function publishedFixture(bytes?: Buffer, targetKey = APPIMAGE_X64) {
    const fixture = await createFixture()
    const release = await createRelease(fixture, '0.1.1-kylin.18', '下载测试')
    const releaseId = release['id'] as string
    const content = bytes ?? makeArtifact(targetKey, 64, 2)
    const artifact = await fixture.uploadArtifact(releaseId, targetKey, filenameFor(targetKey), content)
    const publish = await fixture.request('/admin/api/releases/' + releaseId + '/publish', 'POST', fixture.adminToken, {})
    expect(publish.status).toBe(200)
    return { fixture, releaseId, content, artifactId: artifact.artifact['artifactId'] as string }
  }

  it('authenticates with client key only, updates usage, validates queries, and reports authoritative update states', async () => {
    const fixture = await createFixture()
    const release = await createRelease(fixture, '0.1.1-kylin.19', '查询验证')
    const releaseId = release['id'] as string
    await fixture.request('/admin/api/releases/' + releaseId + '/publish', 'POST', fixture.adminToken, {})

    const path = '/updates/check?targetKey=' + APPIMAGE_X64 + '&appVersion=0.1.1&revision=18'
    const noKey = await fixture.request(path)
    expect(await errorCode(noKey)).toMatchObject({ status: 401, code: 'client_key_invalid' })
    const badKey = await fixture.request(path, 'GET', undefined, undefined, fixture.keyHeaders('wrong'))
    expect(await errorCode(badKey)).toMatchObject({ status: 401, code: 'client_key_invalid' })
    const disabledKey = await fixture.request(path, 'GET', undefined, undefined, fixture.keyHeaders(fixture.disabledKey))
    expect(await errorCode(disabledKey)).toMatchObject({ status: 401, code: 'client_key_invalid' })
    const postMethod = await fixture.request(path, 'POST', undefined, undefined, fixture.keyHeaders())
    expect(await errorCode(postMethod)).toMatchObject({ status: 405, code: 'method_not_allowed', allow: 'GET' })

    const ok = await fixture.request(path, 'GET', undefined, undefined, fixture.keyHeaders())
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ updateAvailable: false, release: null })
    const usage = fixture.readDb<{ last_used_at: number }>("SELECT last_used_at FROM client_keys WHERE id = 'ck_active'")
    expect(usage[0]?.last_used_at).toBe(START)

    const missingTarget = await fixture.request('/updates/check?appVersion=0.1.1', 'GET', undefined, undefined, fixture.keyHeaders())
    expect(await errorCode(missingTarget)).toMatchObject({ status: 400, code: 'invalid_request', field: 'targetKey' })
    const unknownTarget = await fixture.request('/updates/check?targetKey=nope&appVersion=0.1.1', 'GET', undefined, undefined, fixture.keyHeaders())
    expect(await errorCode(unknownTarget)).toMatchObject({ status: 400, code: 'invalid_request', field: 'targetKey' })
    const missingVersion = await fixture.request('/updates/check?targetKey=' + APPIMAGE_X64, 'GET', undefined, undefined, fixture.keyHeaders())
    expect(await errorCode(missingVersion)).toMatchObject({ status: 400, code: 'invalid_request', field: 'appVersion' })
    const badVersion = await fixture.request('/updates/check?targetKey=' + APPIMAGE_X64 + '&appVersion=bad', 'GET', undefined, undefined, fixture.keyHeaders())
    expect(await errorCode(badVersion)).toMatchObject({ status: 400, code: 'invalid_request', field: 'appVersion' })
    const badRevision = await fixture.request(
      '/updates/check?targetKey=' + APPIMAGE_X64 + '&appVersion=0.1.1&revision=abc', 'GET', undefined, undefined, fixture.keyHeaders(),
    )
    expect(await errorCode(badRevision)).toMatchObject({ status: 400, code: 'invalid_request', field: 'revision' })
    const hugeRevision = await fixture.request(
      '/updates/check?targetKey=' + APPIMAGE_X64 + '&appVersion=0.1.1&revision=' + '9'.repeat(400), 'GET',
      undefined, undefined, fixture.keyHeaders(),
    )
    expect(await errorCode(hugeRevision)).toMatchObject({ status: 400, code: 'invalid_request', field: 'revision' })

    const noPointer = await fixture.request(
      '/updates/check?targetKey=' + NSIS + '&appVersion=0.1.1', 'GET', undefined, undefined, fixture.keyHeaders(),
    )
    expect(await noPointer.json()).toEqual({
      updateAvailable: false, targetKey: NSIS,
      currentVersion: { appVersion: '0.1.1', revision: 0, displayVersion: '0.1.1' }, release: null,
    })
  })

  it('defends /updates/check against legacy malformed -kylin rows and allows superseding and deprecating them', async () => {
    const fixture = await createFixture()
    const legacyReleaseId = 'rel_legacy_kylin'
    const legacyArtifactId = 'art_legacy_kylin'
    const legacyFilename = 'jz-harness_0.1.1-kylin_amd64.deb'
    const legacyBytes = makeArtifact(DEB_X64, 40, 11)
    const legacySha = sha256(legacyBytes)
    {
      using db = await openEnterpriseDb({ dbPath: fixture.dbPath, bootstrapAdminUsername: 'admin' })
      db.prepare(`
        INSERT INTO client_releases (
          id, app_version, revision, display_version, release_notes, status, created_by, created_at, updated_at, published_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(legacyReleaseId, '0.1.1-kylin', 0, '0.1.1-kylin', '历史遗留记录', 'published', 'usr_admin', START, START, START)
      db.prepare(`
        INSERT INTO client_release_artifacts (
          id, release_id, target_key, platform, arch, package_type, filename, relative_path,
          size_bytes, sha256, uploaded_by, uploaded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        legacyArtifactId, legacyReleaseId, DEB_X64, 'linux', 'x64', 'deb', legacyFilename,
        'artifacts/' + legacyArtifactId + '/' + legacyFilename, legacyBytes.length, legacySha, 'usr_admin', START,
      )
      db.prepare(`
        INSERT INTO client_release_pointers (target_key, release_id, artifact_id, is_rollback, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(DEB_X64, legacyReleaseId, legacyArtifactId, 0, 'usr_admin', START)
    }

    const legacyCheck = await fixture.request(
      '/updates/check?targetKey=' + DEB_X64 + '&appVersion=0.1.1', 'GET', undefined, undefined, fixture.keyHeaders(),
    )
    expect(legacyCheck.status).toBe(200)
    expect(await legacyCheck.json()).toEqual({
      updateAvailable: false, isRollback: false, targetKey: DEB_X64,
      currentVersion: { appVersion: '0.1.1', revision: 0, displayVersion: '0.1.1' }, release: null,
    })

    const listed = await fixture.request('/admin/api/releases', 'GET', fixture.adminToken)
    expect(listed.status).toBe(200)
    const listedBody = await listed.json() as { releases: Array<Record<string, unknown>> }
    expect(listedBody.releases).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: legacyReleaseId, appVersion: '0.1.1-kylin', revision: 0, displayVersion: '0.1.1-kylin', status: 'published',
      }),
    ]))

    const created = await createRelease(fixture, '0.1.2', '正式版')
    const nextReleaseId = created['id'] as string
    await fixture.uploadArtifact(nextReleaseId, DEB_X64, filenameFor(DEB_X64, '0.1.2'), makeArtifact(DEB_X64, 40, 12))
    const published = await fixture.request('/admin/api/releases/' + nextReleaseId + '/publish', 'POST', fixture.adminToken, {})
    expect(published.status).toBe(200)

    const nextCheck = await fixture.request(
      '/updates/check?targetKey=' + DEB_X64 + '&appVersion=0.1.1', 'GET', undefined, undefined, fixture.keyHeaders(),
    )
    expect(nextCheck.status).toBe(200)
    const nextBody = await nextCheck.json() as {
      updateAvailable: boolean
      release: { displayVersion: string } | null
    }
    expect(nextBody.updateAvailable).toBe(true)
    expect(nextBody.release?.displayVersion).toBe('0.1.2')

    const deprecated = await fixture.request('/admin/api/releases/' + legacyReleaseId + '/deprecate', 'POST', fixture.adminToken, {})
    expect(deprecated.status).toBe(200)
    expect(await deprecated.json()).toMatchObject({
      release: { id: legacyReleaseId, status: 'deprecated' },
    })
  })

  it('serves GET/HEAD download streaming with range, etag, if-range, and rejects unpublished or unsafe artifacts', async () => {
    const { fixture, artifactId, content } = await publishedFixture()
    const url = '/updates/artifacts/' + artifactId + '/download'
    const missingKey = await fixture.request(url)
    expect(await errorCode(missingKey)).toMatchObject({ status: 401, code: 'client_key_invalid' })
    const wrongMethod = await fixture.request(url, 'POST', undefined, undefined, fixture.keyHeaders())
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.get('allow')).toBe('GET, HEAD')
    const unknownPath = await fixture.request('/updates/unknown', 'GET', undefined, undefined, fixture.keyHeaders())
    expect(unknownPath.status).toBe(404)
    const malformed = await fixture.rawRequest('/updates/artifacts/%E0%A4%A/download', { headers: fixture.keyHeaders() })
    expect(malformed.status).toBe(404)
    expect(JSON.parse(malformed.body.toString('utf8'))).toMatchObject({ error: { code: 'not_found' } })
    const missingArtifact = await fixture.request(
      '/updates/artifacts/art_missing/download', 'GET', undefined, undefined, fixture.keyHeaders(),
    )
    expect(await errorCode(missingArtifact)).toMatchObject({ status: 404, code: 'not_found' })

    const full = await fetch(fixture.origin + url, { headers: fixture.keyHeaders() })
    expect(full.status).toBe(200)
    expect(full.headers.get('content-type')).toBe('application/octet-stream')
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(full.headers.get('x-content-type-options')).toBe('nosniff')
    expect(full.headers.get('content-disposition')).toContain('attachment;')
    const etag = full.headers.get('etag')
    const lastModified = full.headers.get('last-modified')
    expect(etag).toMatch(/^"[0-9]+-[0-9.]+"$/u)
    expect(lastModified).not.toBeNull()
    expect(Buffer.from(await full.arrayBuffer())).toEqual(content)

    const head = await fetch(fixture.origin + url, { method: 'HEAD', headers: fixture.keyHeaders() })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe(String(content.length))
    expect(await head.text()).toBe('')

    const cases: Array<[string, number, number | undefined]> = [
      ['bytes=0-9', 206, 10],
      ['bytes=-10', 206, 10],
      ['bytes=0-99999', 206, content.length],
      ['bytes=10-', 206, content.length - 10],
      ['bytes=-', 200, content.length],
      ['bytes=0-1,4-5', 200, content.length],
      ['bytes=5-2', 200, content.length],
      ['bytes=' + '9'.repeat(400) + '-', 200, content.length],
      ['bytes=0-' + '9'.repeat(400), 200, content.length],
    ]
    for (const [range, status, length] of cases) {
      const response = await fetch(fixture.origin + url, { headers: { ...fixture.keyHeaders(), range } })
      expect(response.status, range).toBe(status)
      expect(response.headers.get('content-length'), range).toBe(String(length))
      const body = Buffer.from(await response.arrayBuffer())
      expect(body.length, range).toBe(length)
      if (range === 'bytes=0-9') expect(response.headers.get('content-range')).toBe('bytes 0-9/' + String(content.length))
      if (range === 'bytes=-10') expect(response.headers.get('content-range')).toBe('bytes ' + String(content.length - 10) + '-' + String(content.length - 1) + '/' + String(content.length))
      if (range === 'bytes=0-99999') expect(response.headers.get('content-range')).toBe('bytes 0-' + String(content.length - 1) + '/' + String(content.length))
    }
    for (const range of ['bytes=-0', 'bytes=-' + '9'.repeat(400), 'bytes=' + String(content.length) + '-']) {
      const response = await fetch(fixture.origin + url, { headers: { ...fixture.keyHeaders(), range } })
      expect(response.status, range).toBe(416)
      expect(response.headers.get('content-range')).toBe('bytes */' + String(content.length))
    }

    const ifRangeCases: Array<[string, number]> = [
      [etag as string, 206],
      ['W/"stale"', 200],
      ['   ', 200],
      ['not-a-date', 200],
      ['Wed, 21 Oct 2015 07:28:00 GMT', 200],
      [lastModified as string, 206],
    ]
    for (const [ifRange, status] of ifRangeCases) {
      const response = await fetch(fixture.origin + url, { headers: { ...fixture.keyHeaders(), range: 'bytes=0-3', 'if-range': ifRange } })
      expect(response.status, ifRange).toBe(status)
      await response.arrayBuffer()
    }

    const artifactPath = join(fixture.releasesDir, 'artifacts', artifactId, filenameFor(APPIMAGE_X64))
    await writeFile(artifactPath, Buffer.alloc(0))
    const empty = await fetch(fixture.origin + url, { headers: fixture.keyHeaders() })
    expect(empty.status).toBe(200)
    expect(empty.headers.get('content-length')).toBe('0')
    expect((await empty.arrayBuffer()).byteLength).toBe(0)
    const emptyRange = await fetch(fixture.origin + url, { headers: { ...fixture.keyHeaders(), range: 'bytes=0-' } })
    expect(emptyRange.status).toBe(416)

    await writeFile(artifactPath, makeArtifact(APPIMAGE_X64, 2 * 1024 * 1024))
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1', port: Number(new URL(fixture.origin).port), path: url, method: 'GET',
        headers: fixture.keyHeaders(),
      }, (res) => {
        res.once('data', () => {
          res.destroy()
          resolve()
        })
      })
      req.on('error', () => { resolve() })
      req.on('error', (error) => { reject(error) })
      req.end()
    })

    await rm(artifactPath)
    const missingFile = await fixture.request(url, 'GET', undefined, undefined, fixture.keyHeaders())
    expect(await errorCode(missingFile)).toMatchObject({ status: 404, code: 'not_found' })
    const outside = join(fixture.root, 'outside.bin')
    await writeFile(outside, 'outside')
    fixture.writeDb('UPDATE client_release_artifacts SET relative_path = ? WHERE id = ?', '../outside.bin', artifactId)
    const escaped = await fixture.request(url, 'GET', undefined, undefined, fixture.keyHeaders())
    expect(await errorCode(escaped)).toMatchObject({ status: 404, code: 'not_found' })
    fixture.writeDb('UPDATE client_release_artifacts SET relative_path = ? WHERE id = ?', '.', artifactId)
    const directory = await fixture.request(url, 'GET', undefined, undefined, fixture.keyHeaders())
    expect(await errorCode(directory)).toMatchObject({ status: 404, code: 'not_found' })
  })

  it('rejects draft artifacts, updates large package magic types, and supports default release limits and memory storage', async () => {
    const fixture = await createFixture({ defaultReleases: true })
    const release = await createRelease(fixture, '0.4.0', '默认配置')
    const releaseId = release['id'] as string
    const bytes = makeArtifact(PORTABLE_ZIP, 32, 4)
    const init = await fixture.request('/admin/api/releases/' + releaseId + '/uploads', 'POST', fixture.adminToken, {
      targetKey: PORTABLE_ZIP, filename: filenameFor(PORTABLE_ZIP, '0.4.0'), sizeBytes: bytes.length,
    })
    expect(init.status).toBe(201)
    const initBody = await init.json() as { uploadId: string; chunkBytes: number; expiresAt: number }
    expect(initBody.chunkBytes).toBe(8_388_608)
    expect(initBody.expiresAt).toBe(START + 3_600_000)
    const part = await fixture.putPart(initBody.uploadId, '0', bytes, fixture.adminToken)
    expect(part.status).toBe(200)
    const complete = await fixture.request('/admin/api/releases/uploads/' + initBody.uploadId + '/complete', 'POST', fixture.adminToken, {})
    expect(complete.status).toBe(200)
    const artifactId = (await complete.json() as { artifact: { artifactId: string } }).artifact.artifactId
    const draftDownload = await fixture.request(
      '/updates/artifacts/' + artifactId + '/download', 'GET', undefined, undefined, fixture.keyHeaders(),
    )
    expect(await errorCode(draftDownload)).toMatchObject({ status: 404, code: 'not_found' })

    const publish = await fixture.request('/admin/api/releases/' + releaseId + '/publish', 'POST', fixture.adminToken, {})
    expect(publish.status).toBe(200)
    const published = await fixture.request(
      '/updates/artifacts/' + artifactId + '/download', 'GET', undefined, undefined, fixture.keyHeaders(),
    )
    expect(published.status).toBe(200)
    expect(Buffer.from(await published.arrayBuffer())).toEqual(bytes)

    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
    })
    await ctx.plugin(Timer)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(EnterpriseServer, EnterpriseServer.Config({
      dbPath: ':memory:',
      bootstrapAdminUsername: 'admin',
      bootstrapAdminPassword: randomBytes(24).toString('base64url'),
      upstreamTimeoutMs: 30_000,
      maxJsonBodyBytes: 2_097_152,
      maxCsvBodyBytes: 10_485_760,
      cleanupIntervalMs: 3_600_000,
      hostedWeb: { enabled: false },
    }))
    const health = await fetch(ctx.webServer.getOrigin() + '/healthz')
    expect(health.status).toBe(200)
    await ctx.fiber.dispose()
  })

  it('wires the default releases directory next to the database file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-default-releases-'))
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
    const dbPath = join(root, 'data', 'enterprise.sqlite')
    await ctx.plugin(EnterpriseServer, EnterpriseServer.Config({
      dbPath,
      bootstrapAdminUsername: 'admin',
      bootstrapAdminPassword: randomBytes(24).toString('base64url'),
      upstreamTimeoutMs: 30_000,
      maxJsonBodyBytes: 2_097_152,
      maxCsvBodyBytes: 10_485_760,
      cleanupIntervalMs: 3_600_000,
      hostedWeb: { enabled: false },
    }))
    expect((await stat(join(dirname(dbPath), 'releases'))).isDirectory()).toBe(true)
    const health = await fetch(ctx.webServer.getOrigin() + '/healthz')
    expect(health.status).toBe(200)
  })
})

describe('shared range streaming and static fallback edge coverage', () => {
  async function serve(
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  ): Promise<{ origin: string; port: number }> {
    const server = createServer((req, res) => { void Promise.resolve(handler(req, res)) })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    onTestFinished(() => new Promise<void>((resolve) => { server.close(() => { resolve() }) }))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    return { origin: 'http://127.0.0.1:' + String(address.port), port: address.port }
  }

  it('serves every download content type and zero-byte range behavior through the public route', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-download-edge-'))
    onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
    const specs: Array<[string, Buffer]> = [
      ['sample.deb', Buffer.from('deb-bytes')],
      ['sample.exe', Buffer.from('exe-bytes')],
      ['sample.zip', Buffer.from('zip-bytes')],
      ['sample.tar.gz', Buffer.from('tar-gz-bytes')],
      ['sample.bin', Buffer.from('bin-bytes')],
      ['zero.bin', Buffer.alloc(0)],
    ]
    const files = new Map<string, {
      id: 'windows-x64-setup'
      filename: string
      physicalFilename: string
      path: string
      size: number
      mtimeMs: number
    }>()
    for (const [name, content] of specs) {
      const path = join(root, name)
      await writeFile(path, content)
      files.set(name, {
        id: 'windows-x64-setup', filename: name, physicalFilename: name, path, size: content.length,
        mtimeMs: 1_763_600_000_000,
      })
    }
    const catalog = {
      snapshot: async () => ({ version: '0.1.1', generatedAt: new Date(0).toISOString(), packages: [] }),
      resolveDownload: async (filename: string) => files.get(filename),
    }
    const route = downloadRoutes(catalog)[1]
    if (route === undefined) throw new Error('missing route')
    const { origin, port } = await serve(route.handler)
    const expectedTypes: Array<[string, string]> = [
      ['sample.deb', 'application/vnd.debian.binary-package'],
      ['sample.exe', 'application/vnd.microsoft.portable-executable'],
      ['sample.zip', 'application/zip'],
      ['sample.tar.gz', 'application/gzip'],
      ['sample.bin', 'application/octet-stream'],
      ['zero.bin', 'application/octet-stream'],
    ]
    for (const [name, type] of expectedTypes) {
      const response = await fetch(origin + '/downloads/' + name)
      expect(response.status, name).toBe(200)
      expect(response.headers.get('content-type'), name).toBe(type)
      await response.arrayBuffer()
    }
    const zeroRange = await fetch(origin + '/downloads/zero.bin', { headers: { range: 'bytes=0-' } })
    expect(zeroRange.status).toBe(416)
    const malformed = await new Promise<number>((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port, path: '/downloads/%E0%A4%A', method: 'GET' }, (res) => {
        res.resume()
        res.on('end', () => { resolve(res.statusCode ?? 0) })
      })
      request.on('error', reject)
      request.end()
    })
    expect(malformed).toBe(404)
  })

  it('serves admin static root and nested aliases, SPA fallback, 403, 404, and 405 responses', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-admin-static-edge-'))
    onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
    await writeFile(join(root, 'index.html'), '<!doctype html><title>admin</title>')
    await writeFile(join(root, 'root.js'), 'console.log("root")')
    await mkdir(join(root, 'assets'))
    await writeFile(join(root, 'assets', 'app.js'), 'console.log("app")')
    const handler = await createAdminStatic(root)
    const { origin, port } = await serve(handler)
    const rootPage = await fetch(origin + '/')
    expect(rootPage.status).toBe(200)
    expect(await rootPage.text()).toContain('admin')
    const rootAlias = await fetch(origin + '/assets/root.js')
    expect(rootAlias.status).toBe(200)
    expect(rootAlias.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    const nested = await fetch(origin + '/admin/some-page')
    expect(nested.status).toBe(200)
    expect(await nested.text()).toContain('admin')
    const reserved = await fetch(origin + '/updates/unknown')
    expect(reserved.status).toBe(404)
    const downloadsReserved = await fetch(origin + '/downloads/anything')
    expect(downloadsReserved.status).toBe(404)
    const missingAsset = await fetch(origin + '/missing.js')
    expect(missingAsset.status).toBe(404)
    const method = await fetch(origin + '/admin', { method: 'POST' })
    expect(method.status).toBe(405)
    expect(method.headers.get('allow')).toBe('GET, HEAD')
    const malformed = await new Promise<number>((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port, path: '/%E0%A4%A', method: 'GET' }, (res) => {
        res.resume()
        res.on('end', () => { resolve(res.statusCode ?? 0) })
      })
      request.on('error', reject)
      request.end()
    })
    expect(malformed).toBe(403)
  })
})
