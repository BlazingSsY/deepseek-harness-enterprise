/**
 * Unit tests for the enterprise admin plugin market console:
 * 8 MiB chunked streaming upload engine, forced session keepalive, error code translations,
 * overview normalization, endpoint wrappers, audit labels, and metadata/filter helpers.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

interface AccessBody {
  userId: string
  username: string
  displayName: string
  accessToken: string
  accessExpiresAt: number
  mustChangePassword: boolean
  sessionExpiresAt?: number
}

interface SessionModule {
  startSession: (body: AccessBody) => void
  endSession: (message?: string, token?: string) => void
  getSession: () => { accessToken: string } | undefined
  setLastActivityAtForTest: (value: number) => void
}

interface MissingDependency {
  name: string
  range: string
}

interface SliceableFile {
  readonly name: string
  readonly size: number
  slice(start?: number, end?: number): Blob
}

interface UploadProgress {
  receivedBytes: number
  totalBytes: number
}

interface UploadPreview {
  mode: 'preview'
  uploadId: string
  kind: 'plugin' | 'dependency' | 'skill'
  name: string
  version: string
  sha256: string
  shasum: string
  integrity: string
  sizeBytes: number
  defaults: {
    titleZh: string | null
    titleEn: string | null
    descriptionZh: string | null
    descriptionEn: string | null
    category: string
    labels: string[]
    tags: string[]
    architectures: string[]
    runtimeCondition: string | null
    prerequisites: string | null
  }
  missingDependencies: MissingDependency[]
  compatibility: {
    compatible: boolean
    enginesDsh: string | null
    supportedKernels: string[]
    message: string
  }
  readonly isUpdate?: boolean
  readonly existingRecommended?: boolean
}

interface UploadClient {
  init: (input: { kind: string; filename: string; sizeBytes: number; expectedSha256?: string }) => Promise<{
    uploadId: string
    chunkBytes: number
    expiresAt: number
  }>
  chunk: (uploadId: string, index: number, chunk: Blob, signal?: AbortSignal) => Promise<{
    uploadId: string
    partIndex: number
    receivedBytes: number
    nextPartIndex: number
  }>
  complete: (uploadId: string, input?: { mode: 'preview'; expectedSha256?: string }) => Promise<UploadPreview>
  cancel: (uploadId: string) => Promise<{ cancelled: boolean }>
}

interface ApiErrorLike extends Error {
  readonly status: number
  readonly code: string
  readonly field?: string
  readonly missingDependencies?: readonly MissingDependency[]
  readonly lifecycleScripts?: readonly string[]
  readonly reason?: string
}

interface ApiModule {
  PLUGIN_MARKET_CHUNK_BYTES: number
  ApiError: new (
    status: number,
    code: string,
    message: string,
    field?: string,
    retryAfterSeconds?: number,
    missingDependencies?: readonly MissingDependency[],
    lifecycleScripts?: readonly string[],
    reason?: string,
  ) => ApiErrorLike
  normalizePluginMarketOverview: (raw: Record<string, number | null | undefined>) => {
    pluginsTotal: number
    pluginsPublished: number
    versionsTotal: number
    versionsPublished: number
    skillsTotal: number
    skillsPublished: number
    dependenciesTotal: number
    npmTarballsTotal: number
    updatedAt: number | null
  }
  getPluginMarketOverview: () => Promise<Record<string, number | null>>
  listAdminPlugins: (filter?: { q?: string; category?: string; status?: 'published' | 'unpublished'; recommended?: boolean }) => Promise<object[]>
  updateAdminPlugin: (packageName: string, input: Record<string, object | string | boolean | null | string[]>) => Promise<object>
  updateAdminPluginVersion: (packageName: string, version: string, input: { status: 'published' | 'unpublished' }) => Promise<object>
  listAdminSkills: (filter?: { q?: string; category?: string; status?: 'published' | 'unpublished'; recommended?: boolean }) => Promise<object[]>
  updateAdminSkill: (skillName: string, input: Record<string, object | string | boolean | null | string[]>) => Promise<object>
  listAdminDependencies: (query?: string) => Promise<object[]>
  commitPluginMarketUpload: (uploadId: string, input?: Record<string, string | boolean | string[]>) => Promise<object>
  cancelPluginMarketUpload: (uploadId: string) => Promise<{ cancelled: boolean }>
  uploadPluginMarketArchive: (
    options: {
      kind: 'plugin' | 'dependency' | 'skill'
      file: SliceableFile
      expectedSha256?: string
      signal?: AbortSignal
      onProgress?: (progress: UploadProgress) => void
    },
    client?: UploadClient,
  ) => Promise<UploadPreview>
  fieldLabel: (field: string) => string
}

interface AuditLabelsModule {
  actionLabel: (action: string) => string
  errorLabel: (code: string | null) => string
  ACTION_OPTIONS: { label: string; options: { value: string; label: string }[] }[]
}

interface HelpersModule {
  parsePluginMarketTab: (search: string) => 'plugins' | 'skills' | 'dependencies'
  categoryLabel: (category: string) => string
  buildCategoryOptions: (extra?: readonly string[]) => { value: string; label: string }[]
  sourceOriginLabel: (origin: 'seed' | 'upload') => string
  formatMarketBytes: (bytes: number) => string
  shortHash: (hash: string, prefix?: number) => string
  marketUploadPercent: (received: number, total: number) => number
  normalizeOptionalSha256: (input: string | undefined) => string | undefined | null
  pluginMarketFilenameError: (kind: 'plugin' | 'dependency' | 'skill', filename: string) => string | undefined
  parseTagList: (input: string | readonly string[] | undefined) => string[]
  filterAdminPlugins: (
    items: readonly object[],
    filter: { q?: string; category?: string; status?: string; recommended?: string },
  ) => object[]
  filterAdminSkills: (
    items: readonly object[],
    filter: { q?: string; category?: string; status?: string; recommended?: string },
  ) => object[]
  filterAdminDependencies: (items: readonly object[], query: string) => object[]
  buildUploadCommitFormDefaults: (preview: UploadPreview) => Record<string, string | boolean | string[]>
  buildUploadCommitPayload: (kind: 'plugin' | 'dependency' | 'skill', values: Record<string, string | boolean | string[]>) => Record<string, string | boolean | string[]>
  buildPluginEditPayload: (values: Record<string, string | string[]>) => Record<string, string | null | string[]>
  buildSkillEditPayload: (values: Record<string, string | string[]>) => Record<string, string | null | string[]>
  formatMissingDependency: (dep: MissingDependency) => string
  extractMissingDependencies: (error: Error | ApiErrorLike) => readonly MissingDependency[]
  extractLifecycleScripts: (error: Error | ApiErrorLike) => readonly string[]
}

// Computed paths keep browser-only sources outside the Host TypeScript program.
const source = (name: string): string => new URL('../admin-ui/src/' + name, import.meta.url).href

const SHA256 = 'a'.repeat(64)
const SHA1 = 'b'.repeat(40)

let session: SessionModule
let client: ApiModule
let auditLabels: AuditLabelsModule
let helpers: HelpersModule

beforeAll(async () => {
  session = await import(source('session.ts')) as SessionModule
  client = await import(source('api.ts')) as ApiModule
  auditLabels = await import(source('audit-labels.ts')) as AuditLabelsModule
  helpers = await import(source('pages/plugin-market-helpers.ts')) as HelpersModule
})

interface RecordedCall {
  url: string
  method: string
  authorization: string | null
  contentType: string | null
  body: BodyInit | null | undefined
}

const calls: RecordedCall[] = []

function jsonResponse(status: number, body: object): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function stubFetch(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    calls.push({
      url,
      method: init?.method ?? 'GET',
      authorization: headers.get('authorization'),
      contentType: headers.get('content-type'),
      body: init?.body,
    })
    return await handler(url, init)
  }))
}

function signIn(overrides: Partial<AccessBody> = {}): void {
  session.startSession({
    userId: 'u_admin',
    username: 'admin',
    displayName: '管理员',
    accessToken: 'tok_0',
    accessExpiresAt: Date.now() + 60_000,
    mustChangePassword: false,
    sessionExpiresAt: Date.now() + 8 * 3_600_000,
    ...overrides,
  })
}

function fakeFile(size: number, name = 'dsh-plugin-voice-1.2.0.tgz') {
  const slice = vi.fn((start = 0, end = size): Blob => new Blob([new Uint8Array(Math.max(0, end - start))]))
  const arrayBuffer = vi.fn((): never => { throw new Error('whole-file read is forbidden') })
  return { name, size, slice, arrayBuffer }
}

function makePreview(overrides: Partial<UploadPreview> = {}): UploadPreview {
  return {
    mode: 'preview',
    uploadId: 'pm_upl_1',
    kind: 'plugin',
    name: '@deepseek-ai/dsh-plugin-voice',
    version: '1.2.0',
    sha256: SHA256,
    shasum: SHA1,
    integrity: 'sha512-abc',
    sizeBytes: 161_480_704,
    defaults: {
      titleZh: '语音助手插件',
      titleEn: 'Voice Assistant',
      descriptionZh: '离线语音转文字',
      descriptionEn: 'Offline speech recognition',
      category: 'tools',
      labels: ['admin-uploaded'],
      tags: [],
      architectures: ['amd64'],
      runtimeCondition: null,
      prerequisites: null,
    },
    missingDependencies: [],
    compatibility: {
      compatible: true,
      enginesDsh: '>=0.2.0',
      supportedKernels: ['0.2.1', '0.3.0-rc.5'],
      message: '与当前企业客户端内核版本兼容',
    },
    ...overrides,
  }
}

function makeMockUploadClient(overrides: Partial<UploadClient> = {}) {
  let received = 0
  const init = vi.fn<UploadClient['init']>(overrides.init ?? (async () => ({
    uploadId: 'pm_upl_1',
    chunkBytes: client.PLUGIN_MARKET_CHUNK_BYTES,
    expiresAt: Date.now() + 3_600_000,
  })))
  const chunk = vi.fn<UploadClient['chunk']>(overrides.chunk ?? (async (uploadId: string, index: number, blob: Blob) => {
    received += blob.size
    return { uploadId, partIndex: index, receivedBytes: received, nextPartIndex: index + 1 }
  }))
  const complete = vi.fn<UploadClient['complete']>(overrides.complete ?? (async () => makePreview()))
  const cancel = vi.fn<UploadClient['cancel']>(overrides.cancel ?? (async () => ({ cancelled: true })))
  return {
    init,
    chunk,
    complete,
    cancel,
  }
}

beforeEach(() => {
  calls.length = 0
  session.setLastActivityAtForTest(Date.now())
})

afterEach(() => {
  session.endSession()
  vi.unstubAllGlobals()
})

describe('uploadPluginMarketArchive (8 MiB streaming chunk engine)', () => {
  it('streams sequential <= 8 MiB File.slice chunks without calling arrayBuffer and reports progress', async () => {
    const chunkSize = client.PLUGIN_MARKET_CHUNK_BYTES
    expect(chunkSize).toBe(8 * 1024 * 1024)
    const total = chunkSize * 2 + 123
    const file = fakeFile(total)
    const mockClient = makeMockUploadClient()
    const progressEvents: UploadProgress[] = []

    const preview = await client.uploadPluginMarketArchive(
      {
        kind: 'plugin',
        file,
        expectedSha256: SHA256,
        onProgress: (p) => { progressEvents.push(p) },
      },
      mockClient,
    )

    expect(preview.uploadId).toBe('pm_upl_1')
    expect(file.arrayBuffer).not.toHaveBeenCalled()
    expect(mockClient.init).toHaveBeenCalledWith({
      kind: 'plugin',
      filename: 'dsh-plugin-voice-1.2.0.tgz',
      sizeBytes: total,
      expectedSha256: SHA256,
    })
    expect(file.slice.mock.calls).toEqual([
      [0, chunkSize],
      [chunkSize, chunkSize * 2],
      [chunkSize * 2, total],
    ])
    expect(mockClient.chunk.mock.calls.map((c: Parameters<UploadClient['chunk']>) => [c[0], c[1], c[2].size])).toEqual([
      ['pm_upl_1', 0, chunkSize],
      ['pm_upl_1', 1, chunkSize],
      ['pm_upl_1', 2, 123],
    ])
    expect(progressEvents).toEqual([
      { receivedBytes: 0, totalBytes: total },
      { receivedBytes: chunkSize, totalBytes: total },
      { receivedBytes: chunkSize * 2, totalBytes: total },
      { receivedBytes: total, totalBytes: total },
    ])
    expect(mockClient.complete).toHaveBeenCalledWith('pm_upl_1', { mode: 'preview', expectedSha256: SHA256 })
    expect(mockClient.cancel).not.toHaveBeenCalled()
  })

  it('clamps chunk size to 8 MiB even when the server advertises a larger chunkBytes', async () => {
    const chunkSize = client.PLUGIN_MARKET_CHUNK_BYTES
    const file = fakeFile(chunkSize + 7)
    const mockClient = makeMockUploadClient({
      init: vi.fn(async () => ({ uploadId: 'pm_upl_big', chunkBytes: chunkSize * 4, expiresAt: 0 })),
    })

    await client.uploadPluginMarketArchive({ kind: 'dependency', file }, mockClient)

    expect(file.slice.mock.calls).toEqual([
      [0, chunkSize],
      [chunkSize, chunkSize + 7],
    ])
    expect(mockClient.complete).toHaveBeenCalledWith('pm_upl_big', { mode: 'preview' })
  })

  it('forces refreshAdminSession before every chunk even when the admin is idle', async () => {
    signIn({ accessToken: 'tok_0', accessExpiresAt: Date.now() + 60_000 })
    session.setLastActivityAtForTest(Date.now() - 60 * 60_000)
    let issued = 0
    stubFetch((url) => {
      if (url === '/admin/api/plugin-market/uploads/init') {
        return jsonResponse(201, { uploadId: 'pm_upl_keep', chunkBytes: 4, expiresAt: 0 })
      }
      if (url === '/admin/api/auth/refresh') {
        issued += 1
        const nextExp = Date.now() + 60_000
        return jsonResponse(200, {
          accessToken: 'tok_' + String(issued),
          expiresIn: 60,
          accessExpiresAt: nextExp,
          expiresAt: nextExp,
          sessionExpiresAt: Date.now() + 7 * 3_600_000,
        })
      }
      if (url.startsWith('/admin/api/plugin-market/uploads/pm_upl_keep/chunks/')) {
        const index = Number(url.slice(url.lastIndexOf('/') + 1))
        return jsonResponse(200, {
          uploadId: 'pm_upl_keep',
          partIndex: index,
          receivedBytes: Math.min((index + 1) * 4, 10),
          nextPartIndex: index + 1,
        })
      }
      if (url === '/admin/api/plugin-market/uploads/pm_upl_keep/complete') {
        return jsonResponse(200, makePreview({ uploadId: 'pm_upl_keep' }))
      }
      return jsonResponse(404, { error: { code: 'not_found' } })
    })

    const file = fakeFile(10, 'voice-1.0.0.tgz')
    await client.uploadPluginMarketArchive({ kind: 'plugin', file })

    expect(file.arrayBuffer).not.toHaveBeenCalled()
    expect(calls.map(c => [c.method, c.url, c.authorization])).toEqual([
      ['POST', '/admin/api/plugin-market/uploads/init', 'Bearer tok_0'],
      ['POST', '/admin/api/auth/refresh', 'Bearer tok_0'],
      ['PUT', '/admin/api/plugin-market/uploads/pm_upl_keep/chunks/0', 'Bearer tok_1'],
      ['POST', '/admin/api/auth/refresh', 'Bearer tok_1'],
      ['PUT', '/admin/api/plugin-market/uploads/pm_upl_keep/chunks/1', 'Bearer tok_2'],
      ['POST', '/admin/api/auth/refresh', 'Bearer tok_2'],
      ['PUT', '/admin/api/plugin-market/uploads/pm_upl_keep/chunks/2', 'Bearer tok_3'],
      ['POST', '/admin/api/plugin-market/uploads/pm_upl_keep/complete', 'Bearer tok_3'],
    ])
    expect(calls[2]?.contentType).toBe('application/octet-stream')
  })

  it('calls DELETE cancel automatically when aborted mid-upload and maps AbortError to upload_cancelled', async () => {
    const controller = new AbortController()
    const mockClient = makeMockUploadClient()
    mockClient.chunk.mockImplementation(async (uploadId: string, index: number) => {
      if (index === 0) {
        controller.abort()
        throw new DOMException('aborted', 'AbortError')
      }
      return { uploadId, partIndex: index, receivedBytes: 10, nextPartIndex: index + 1 }
    })

    await expect(client.uploadPluginMarketArchive(
      { kind: 'skill', file: fakeFile(client.PLUGIN_MARKET_CHUNK_BYTES * 2, 'skill.tar.gz'), signal: controller.signal },
      mockClient,
    )).rejects.toMatchObject({ code: 'upload_cancelled', message: '上传已取消' })

    expect(mockClient.cancel).toHaveBeenCalledWith('pm_upl_1')
    expect(mockClient.complete).not.toHaveBeenCalled()
  })

  it('rejects empty files and pre-aborted signals without calling init', async () => {
    const mockClient = makeMockUploadClient()
    const controller = new AbortController()
    controller.abort()

    await expect(client.uploadPluginMarketArchive(
      { kind: 'plugin', file: fakeFile(0, 'empty.tgz') }, mockClient,
    )).rejects.toMatchObject({ code: 'invalid_request', field: 'sizeBytes' })

    await expect(client.uploadPluginMarketArchive(
      { kind: 'plugin', file: fakeFile(16, 'ok.tgz'), signal: controller.signal }, mockClient,
    )).rejects.toMatchObject({ code: 'upload_cancelled' })

    expect(mockClient.init).not.toHaveBeenCalled()
  })

  it('cleans up server temp session and preserves original error when complete fails or cancel also fails', async () => {
    const unsafeErr = new client.ApiError(
      400,
      'unsafe_archive',
      '归档包含不安全路径、链接、重复条目或禁止的生命周期脚本：blocked postinstall',
      undefined,
      undefined,
      undefined,
      ['postinstall'],
      'blocked postinstall',
    )
    const mockClient = makeMockUploadClient({
      complete: vi.fn(async () => { throw unsafeErr }),
      cancel: vi.fn(async () => { throw new Error('network down') }),
    })

    await expect(client.uploadPluginMarketArchive(
      { kind: 'plugin', file: fakeFile(64, 'bad.tgz') }, mockClient,
    )).rejects.toBe(unsafeErr)
    expect(mockClient.cancel).toHaveBeenCalledWith('pm_upl_1')
  })
})

describe('plugin market API wrappers and error translations', () => {
  it('normalizes overview counts from both canonical server keys and alias keys', () => {
    expect(client.normalizePluginMarketOverview({
      totalPlugins: 12,
      publishedPlugins: 10,
      totalPluginVersions: 25,
      publishedPluginVersions: 20,
      totalSkills: 8,
      publishedSkills: 6,
      totalDependencies: 19,
      totalNpmTarballs: 44,
      lastUpdatedAt: 1_700_000_000_000,
    })).toEqual({
      pluginsTotal: 12,
      pluginsPublished: 10,
      versionsTotal: 25,
      versionsPublished: 20,
      skillsTotal: 8,
      skillsPublished: 6,
      dependenciesTotal: 19,
      npmTarballsTotal: 44,
      updatedAt: 1_700_000_000_000,
    })

    expect(client.normalizePluginMarketOverview({
      pluginsTotal: 3,
      pluginsPublished: 2,
      versionsTotal: 5,
      skillsTotal: 4,
      skillsPublished: 4,
      dependenciesTotal: 7,
      updatedAt: 1_710_000_000_000,
    })).toEqual({
      pluginsTotal: 3,
      pluginsPublished: 2,
      versionsTotal: 5,
      versionsPublished: 0,
      skillsTotal: 4,
      skillsPublished: 4,
      dependenciesTotal: 7,
      npmTarballsTotal: 0,
      updatedAt: 1_710_000_000_000,
    })
  })

  it('calls exact admin plugin market routes with URL-encoded scoped package names', async () => {
    signIn()
    stubFetch((url) => {
      if (url.includes('/overview')) return jsonResponse(200, { totalPlugins: 1, publishedPlugins: 1, totalPluginVersions: 2, totalSkills: 1, publishedSkills: 1, totalDependencies: 3, lastUpdatedAt: null })
      if (url.includes('/plugins') && !url.includes('%40')) return jsonResponse(200, { items: [] })
      if (url.includes('/skills')) return jsonResponse(200, { items: [] })
      if (url.includes('/dependencies')) return jsonResponse(200, { items: [] })
      return jsonResponse(200, { ok: true })
    })

    await client.getPluginMarketOverview()
    await client.listAdminPlugins({ q: 'voice', category: 'tools', status: 'published', recommended: true })
    await client.updateAdminPlugin('@deepseek-ai/dsh-plugin-voice', { status: 'unpublished', recommended: true })
    await client.updateAdminPluginVersion('@deepseek-ai/dsh-plugin-voice', '1.2.0', { status: 'published' })
    await client.listAdminSkills({ q: 'ppt', status: 'published' })
    await client.updateAdminSkill('ppt-master', { titleZh: 'PPT 助手', recommended: true })
    await client.listAdminDependencies('onnx')
    await client.commitPluginMarketUpload('pm_upl_9', { titleZh: '语音插件', publishNow: true })
    await client.cancelPluginMarketUpload('pm_upl_9')

    expect(calls.map(c => [c.method, c.url])).toEqual([
      ['GET', '/admin/api/plugin-market/overview'],
      ['GET', '/admin/api/plugin-market/plugins?q=voice&category=tools&status=published&recommended=true'],
      ['PATCH', '/admin/api/plugin-market/plugins/%40deepseek-ai%2Fdsh-plugin-voice'],
      ['PATCH', '/admin/api/plugin-market/plugins/%40deepseek-ai%2Fdsh-plugin-voice/versions/1.2.0'],
      ['GET', '/admin/api/plugin-market/skills?q=ppt&status=published'],
      ['PATCH', '/admin/api/plugin-market/skills/ppt-master'],
      ['GET', '/admin/api/plugin-market/dependencies?q=onnx'],
      ['POST', '/admin/api/plugin-market/uploads/pm_upl_9/commit'],
      ['DELETE', '/admin/api/plugin-market/uploads/pm_upl_9'],
    ])
  })

  it('translates missing_dependencies, unsafe_archive, invalid_archive, and plugin_version_conflict into Chinese with details', async () => {
    signIn()
    stubFetch(() => jsonResponse(422, {
      error: {
        code: 'missing_dependencies',
        message: 'missing deps',
        missingDependencies: [{ name: 'sherpa-onnx', range: '^1.10.0' }, { name: 'wav-encoder', range: '^1.3.0' }],
      },
    }))
    try {
      await client.commitPluginMarketUpload('pm_upl_1', { publishNow: true })
      expect.unreachable('should reject with 422 missing_dependencies')
    } catch (error) {
      const apiErr = error as ApiErrorLike
      expect(apiErr.status).toBe(422)
      expect(apiErr.code).toBe('missing_dependencies')
      expect(apiErr.message).toContain('缺少必需的运行依赖包')
      expect(helpers.extractMissingDependencies(apiErr)).toEqual([
        { name: 'sherpa-onnx', range: '^1.10.0' },
        { name: 'wav-encoder', range: '^1.3.0' },
      ])
    }

    stubFetch(() => jsonResponse(400, {
      error: {
        code: 'unsafe_archive',
        message: 'archive declares forbidden lifecycle scripts',
        lifecycleScripts: ['postinstall', 'preinstall'],
      },
    }))
    try {
      await client.commitPluginMarketUpload('pm_upl_2', {})
      expect.unreachable('should reject with 400 unsafe_archive')
    } catch (error) {
      const apiErr = error as ApiErrorLike
      expect(apiErr.code).toBe('unsafe_archive')
      expect(apiErr.message).toContain('归档包含不安全路径')
      expect(apiErr.message).toContain('archive declares forbidden lifecycle scripts')
      expect(apiErr.reason).toBe('archive declares forbidden lifecycle scripts')
      expect(helpers.extractLifecycleScripts(apiErr)).toEqual(['postinstall', 'preinstall'])
    }

    stubFetch(() => jsonResponse(400, { error: { code: 'invalid_archive', message: 'missing package/package.json' } }))
    await expect(client.commitPluginMarketUpload('pm_upl_3', {})).rejects.toMatchObject({
      status: 400,
      code: 'invalid_archive',
      reason: 'missing package/package.json',
      message: '归档格式无效或清单校验失败：missing package/package.json',
    })

    stubFetch(() => jsonResponse(409, { error: { code: 'plugin_version_conflict', message: 'conflict' } }))
    await expect(client.commitPluginMarketUpload('pm_upl_4', {})).rejects.toMatchObject({
      status: 409,
      code: 'plugin_version_conflict',
      message: '该版本的归档已存在且校验和不一致，不允许覆盖',
    })
  })

  it('registers Chinese audit labels and field labels for plugin market operations', () => {
    expect(auditLabels.actionLabel('plugin_market.plugin_update')).toBe('更新插件信息或状态')
    expect(auditLabels.actionLabel('plugin_market.version_update')).toBe('调整插件版本上下架')
    expect(auditLabels.actionLabel('plugin_market.skill_update')).toBe('更新独立 Skill 信息或状态')
    expect(auditLabels.actionLabel('plugin_market.upload_init')).toBe('开始上传市场资源包')
    expect(auditLabels.actionLabel('plugin_market.upload_complete')).toBe('校验市场资源包')
    expect(auditLabels.actionLabel('plugin_market.upload_commit')).toBe('确认入库市场资源包')
    expect(auditLabels.actionLabel('plugin_market.upload_cancel')).toBe('取消上传市场资源包')
    expect(auditLabels.errorLabel('missing_dependencies')).toBe('缺少必需依赖')
    expect(auditLabels.errorLabel('unsafe_archive')).toBe('归档安全检查未通过')
    expect(auditLabels.errorLabel('invalid_archive')).toBe('归档格式无效')
    expect(auditLabels.errorLabel('plugin_version_conflict')).toBe('插件版本冲突')
    expect(auditLabels.ACTION_OPTIONS.some(group => group.label === '插件市场')).toBe(true)
    expect(client.fieldLabel('architectures')).toBe('适用架构')
  })
})

describe('plugin market pure helpers (filters, validation, form defaults & payloads)', () => {
  it('parses URL tabs, validates archive names, and formats sizes/hashes/percentages', () => {
    expect(helpers.parsePluginMarketTab('')).toBe('plugins')
    expect(helpers.parsePluginMarketTab('?tab=skills')).toBe('skills')
    expect(helpers.parsePluginMarketTab('?tab=dependencies')).toBe('dependencies')
    expect(helpers.parsePluginMarketTab('?tab=other')).toBe('plugins')

    expect(helpers.pluginMarketFilenameError('plugin', 'my-plugin-1.0.0.tgz')).toBeUndefined()
    expect(helpers.pluginMarketFilenameError('dependency', 'dep-2.1.0.tar.gz')).toBeUndefined()
    expect(helpers.pluginMarketFilenameError('skill', 'office-skill.tar.gz')).toBeUndefined()
    expect(helpers.pluginMarketFilenameError('plugin', 'plugin.zip')).toContain('仅支持 .tgz 或 .tar.gz')
    expect(helpers.pluginMarketFilenameError('skill', 'skill.zip')).toContain('仅支持 .tar.gz 或 .tgz')
    expect(helpers.pluginMarketFilenameError('plugin', '.tgz')).toContain('不能只有扩展名')

    expect(helpers.normalizeOptionalSha256('')).toBeUndefined()
    expect(helpers.normalizeOptionalSha256('  ' + SHA256.toUpperCase() + '  ')).toBe(SHA256)
    expect(helpers.normalizeOptionalSha256('bad-sha')).toBeNull()

    expect(helpers.formatMarketBytes(512)).toBe('512 B')
    expect(helpers.formatMarketBytes(154 * 1024 * 1024)).toBe('154.0 MB')
    expect(helpers.shortHash(SHA256)).toBe('aaaaaaaaaaaa…')
    expect(helpers.marketUploadPercent(50, 200)).toBe(25)
    expect(helpers.marketUploadPercent(300, 200)).toBe(100)
    expect(helpers.sourceOriginLabel('seed')).toBe('初始种子')
    expect(helpers.sourceOriginLabel('upload')).toBe('后台上传')
    expect(helpers.categoryLabel('tools')).toBe('工具与能力')
    expect(helpers.categoryLabel('custom-cat')).toBe('custom-cat')
    expect(helpers.buildCategoryOptions(['tools', 'custom-cat']).some(item => item.value === 'custom-cat')).toBe(true)
    expect(helpers.formatMissingDependency({ name: 'onnxruntime', range: '^1.18.0' })).toBe('onnxruntime@^1.18.0')
  })

  it('filters plugins, skills, and dependencies by query, category, status, and recommendation', () => {
    const plugins = [
      {
        packageName: '@deepseek-ai/dsh-plugin-voice',
        titleZh: '离线语音输入',
        titleEn: 'Voice Input',
        descriptionZh: '局域网语音识别',
        descriptionEn: null,
        category: 'tools',
        labels: ['recommended'],
        keywords: ['asr', 'audio'],
        status: 'published',
        recommended: true,
      },
      {
        packageName: '@deepseek-ai/dsh-plugin-theme-dark',
        titleZh: '深色主题',
        titleEn: null,
        descriptionZh: '护眼暗色主题',
        descriptionEn: null,
        category: 'theme',
        labels: ['admin-uploaded'],
        keywords: ['dark'],
        status: 'unpublished',
        recommended: false,
      },
    ]

    expect(helpers.filterAdminPlugins(plugins, { q: 'asr' })).toHaveLength(1)
    expect(helpers.filterAdminPlugins(plugins, { category: 'theme' })).toHaveLength(1)
    expect(helpers.filterAdminPlugins(plugins, { status: 'published', recommended: 'recommended' })).toHaveLength(1)
    expect(helpers.filterAdminPlugins(plugins, { status: 'unpublished', recommended: 'recommended' })).toHaveLength(0)

    const skills = [
      {
        skillName: 'wps-doc',
        version: '1.0.0',
        titleZh: '公文排版助手',
        titleEn: null,
        descriptionZh: '自动套用红头公文格式',
        descriptionEn: null,
        category: 'office',
        tags: ['wps', 'docx'],
        architectures: ['amd64', 'arm64'],
        status: 'published',
        recommended: true,
      },
      {
        skillName: 'db-audit',
        version: '0.3.0',
        titleZh: '数据库巡检',
        titleEn: null,
        descriptionZh: null,
        descriptionEn: null,
        category: 'databases',
        tags: ['sql'],
        architectures: ['amd64'],
        status: 'unpublished',
        recommended: false,
      },
    ]

    expect(helpers.filterAdminSkills(skills, { q: 'arm64' })).toHaveLength(1)
    expect(helpers.filterAdminSkills(skills, { category: 'databases', status: 'unpublished' })).toHaveLength(1)
    expect(helpers.filterAdminSkills(skills, { recommended: 'recommended' })).toHaveLength(1)

    const deps = [
      { packageName: 'sherpa-onnx', version: '1.10.2', tarballFilename: 'sherpa-onnx-1.10.2.tgz', shasum: SHA1, sha256: SHA256, referencedBy: ['@deepseek-ai/dsh-plugin-voice@1.2.0'] },
      { packageName: 'lodash', version: '4.17.21', tarballFilename: 'lodash-4.17.21.tgz', shasum: SHA1, sha256: SHA256, referencedBy: [] },
    ]
    expect(helpers.filterAdminDependencies(deps, 'voice')).toHaveLength(1)
    expect(helpers.filterAdminDependencies(deps, '4.17.21')).toHaveLength(1)
  })

  it('builds zero-JSON form defaults from preview and assembles commit and edit payloads cleanly', () => {
    const pluginPreview = makePreview()
    const defaults = helpers.buildUploadCommitFormDefaults(pluginPreview)
    expect(defaults).toMatchObject({
      titleZh: '语音助手插件',
      titleEn: 'Voice Assistant',
      category: 'tools',
      labels: ['admin-uploaded'],
      recommended: false,
      publishNow: true,
    })

    expect(helpers.buildUploadCommitPayload('plugin', {
      ...defaults,
      titleZh: '  语音增强  ',
      labels: ['admin-uploaded', '语音', 'admin-uploaded'],
      recommended: true,
      publishNow: false,
    })).toEqual({
      titleZh: '语音增强',
      titleEn: 'Voice Assistant',
      descriptionZh: '离线语音转文字',
      descriptionEn: 'Offline speech recognition',
      category: 'tools',
      labels: ['admin-uploaded', '语音'],
      recommended: true,
      publishNow: false,
    })

    const skillPreview = makePreview({
      kind: 'skill',
      name: 'ppt-master',
      defaults: {
        titleZh: null,
        titleEn: null,
        descriptionZh: 'PPT 生成',
        descriptionEn: null,
        category: 'office',
        labels: [],
        tags: ['ppt'],
        architectures: ['amd64', 'arm64'],
        runtimeCondition: 'python3 >= 3.10',
        prerequisites: 'libreoffice',
      },
    })
    const skillDefaults = helpers.buildUploadCommitFormDefaults(skillPreview)
    expect(skillDefaults['titleZh']).toBe('ppt-master')
    expect(helpers.buildUploadCommitPayload('skill', skillDefaults)).toEqual({
      titleZh: 'ppt-master',
      titleEn: 'ppt-master',
      descriptionZh: 'PPT 生成',
      category: 'office',
      tags: ['ppt'],
      architectures: ['amd64', 'arm64'],
      runtimeCondition: 'python3 >= 3.10',
      prerequisites: 'libreoffice',
      recommended: false,
      publishNow: true,
    })

    expect(helpers.buildUploadCommitPayload('dependency', defaults)).toEqual({ publishNow: true })

    expect(helpers.buildPluginEditPayload({
      titleZh: ' 标题 ',
      titleEn: '   ',
      descriptionZh: '描述',
      descriptionEn: '',
      category: 'workflow',
      labels: ['a', 'b', 'a'],
      keywords: ['k1', 'k2'],
    })).toEqual({
      titleZh: '标题',
      titleEn: null,
      descriptionZh: '描述',
      descriptionEn: null,
      category: 'workflow',
      labels: ['a', 'b'],
      keywords: ['k1', 'k2'],
    })

    expect(helpers.buildSkillEditPayload({
      titleZh: '公文',
      titleEn: '',
      descriptionZh: '简介',
      descriptionEn: '',
      category: 'office',
      tags: ['公文', '公文'],
      architectures: [],
      runtimeCondition: ' ',
      prerequisites: '字体包',
    })).toEqual({
      titleZh: '公文',
      titleEn: null,
      descriptionZh: '简介',
      descriptionEn: null,
      category: 'office',
      tags: ['公文'],
      architectures: ['amd64'],
      runtimeCondition: null,
      prerequisites: '字体包',
    })
  })

  it('preserves existing metadata, labels, and recommendation state when preview.isUpdate is true', () => {
    const updatePreview = makePreview({
      isUpdate: true,
      existingRecommended: true,
      defaults: {
        titleZh: '管理员自定义语音插件',
        titleEn: 'Custom Voice Plugin',
        descriptionZh: '管理员维护的内网说明',
        descriptionEn: 'Admin-maintained description',
        category: 'workflow',
        labels: ['内网必备', '精选语音'],
        tags: [],
        architectures: ['amd64'],
        runtimeCondition: null,
        prerequisites: null,
      },
    })

    expect(helpers.buildUploadCommitFormDefaults(updatePreview)).toEqual({
      titleZh: '管理员自定义语音插件',
      titleEn: 'Custom Voice Plugin',
      descriptionZh: '管理员维护的内网说明',
      descriptionEn: 'Admin-maintained description',
      category: 'workflow',
      labels: ['内网必备', '精选语音'],
      tags: [],
      architectures: ['amd64'],
      runtimeCondition: '',
      prerequisites: '',
      recommended: true,
      publishNow: true,
    })

    const unrecommendedUpdate = makePreview({
      isUpdate: true,
      existingRecommended: false,
      defaults: {
        ...updatePreview.defaults,
        labels: ['自定义标签'],
      },
    })
    expect(helpers.buildUploadCommitFormDefaults(unrecommendedUpdate)).toMatchObject({
      labels: ['自定义标签'],
      recommended: false,
    })

    const freshUpload = makePreview({
      isUpdate: false,
      existingRecommended: true,
    })
    expect(helpers.buildUploadCommitFormDefaults(freshUpload)).toMatchObject({
      labels: ['admin-uploaded'],
      recommended: false,
    })
  })
})
