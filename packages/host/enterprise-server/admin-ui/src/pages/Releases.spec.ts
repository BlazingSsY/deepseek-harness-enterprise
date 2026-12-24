/** Unit tests for the client release page: chunked upload helper, endpoint wrappers, and lifecycle helpers. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ApiError, RELEASE_CHUNK_BYTES, RELEASE_TARGET_KEYS, cancelReleaseUpload, completeReleaseUpload, createRelease, deleteRelease,
  deleteReleaseArtifact, deprecateRelease, initReleaseUpload, listReleases, publishRelease, rollbackRelease, updateRelease,
  uploadReleaseArtifact, uploadReleasePart, type ReleaseArtifactDto, type ReleaseDto, type ReleaseTargetKey,
  type ReleaseUploadClient, type ReleaseUploadProgress, type ReleaseUploadResult, type SliceableFile,
} from '../api.ts'
import {
  RELEASE_TARGETS, formatBytes, isArtifactActive, normalizeSha256, pointerFor, publishCandidates, releaseActions,
  releaseVersionError, rollbackCandidates, selectedTargets, shortSha, sortedArtifacts, targetFilenameError, uploadPercent,
} from './Releases.tsx'
import { endSession, getSession, setLastActivityAtForTest, startSession } from '../session.ts'

const SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

function makeArtifact(targetKey: ReleaseTargetKey, id = 'art_' + targetKey): ReleaseArtifactDto {
  return {
    id, artifactId: id, releaseId: 'rel_1', targetKey, platform: targetKey.startsWith('win') ? 'windows' : 'linux',
    arch: targetKey.includes('arm64') ? 'arm64' : 'x64', packageType: 'deb', filename: targetKey + '.bin',
    sizeBytes: 1024, sha256: SHA, uploadedBy: 'admin', uploadedAt: 0,
  }
}

function makeRelease(overrides: Partial<ReleaseDto> = {}): ReleaseDto {
  return {
    id: 'rel_1', appVersion: '0.1.2', revision: 0, displayVersion: '0.1.2', releaseNotes: '', status: 'draft',
    createdBy: 'admin', createdAt: 0, updatedAt: 0, publishedAt: null, activeTargets: [], artifacts: [], ...overrides,
  }
}

/** File stand-in that only supports `slice`; any whole-file read would fail, proving none happens. */
function fakeFile(size: number, name = 'jz-harness-0.1.2-x86_64.AppImage') {
  const slice = vi.fn((start = 0, end = size): Blob => new Blob([new Uint8Array(Math.max(0, end - start))]))
  const arrayBuffer = vi.fn((): never => { throw new Error('whole-file read is forbidden') })
  const file: SliceableFile & { slice: typeof slice; arrayBuffer: typeof arrayBuffer } = { name, size, slice, arrayBuffer }
  return file
}

const RESULT: ReleaseUploadResult = { artifact: makeArtifact('kylin-x64-appimage'), release: makeRelease() }

type MockClient = ReleaseUploadClient & Record<keyof ReleaseUploadClient, ReturnType<typeof vi.fn>>

function fakeClient(overrides: Partial<ReleaseUploadClient> = {}): MockClient {
  let received = 0
  return {
    init: vi.fn(async () => ({ uploadId: 'upl_1', chunkBytes: RELEASE_CHUNK_BYTES, expiresAt: 0 })),
    part: vi.fn(async (uploadId: string, partIndex: number, chunk: Blob) => {
      received += chunk.size
      return { uploadId, partIndex, receivedBytes: received, nextPartIndex: partIndex + 1 }
    }),
    complete: vi.fn(async () => RESULT),
    cancel: vi.fn(async () => ({ cancelled: true })),
    ...overrides,
  } as MockClient
}

describe('uploadReleaseArtifact', () => {
  it('slices the file into sequential 8 MiB File.slice chunks and reports progress', async () => {
    const total = RELEASE_CHUNK_BYTES * 2 + 5
    const file = fakeFile(total)
    const client = fakeClient()
    const progress: ReleaseUploadProgress[] = []

    const result = await uploadReleaseArtifact(
      { releaseId: 'rel_1', targetKey: 'kylin-x64-appimage', file, expectedSha256: SHA, onProgress: (p) => { progress.push(p) } },
      client,
    )

    expect(result).toBe(RESULT)
    expect(client.init).toHaveBeenCalledWith('rel_1', {
      targetKey: 'kylin-x64-appimage', filename: 'jz-harness-0.1.2-x86_64.AppImage', sizeBytes: total, expectedSha256: SHA,
    })
    expect(file.slice.mock.calls).toEqual([
      [0, RELEASE_CHUNK_BYTES],
      [RELEASE_CHUNK_BYTES, RELEASE_CHUNK_BYTES * 2],
      [RELEASE_CHUNK_BYTES * 2, total],
    ])
    expect(client.part.mock.calls.map(call => [call[0], call[1], (call[2] as Blob).size])).toEqual([
      ['upl_1', 0, RELEASE_CHUNK_BYTES],
      ['upl_1', 1, RELEASE_CHUNK_BYTES],
      ['upl_1', 2, 5],
    ])
    expect(progress).toEqual([
      { receivedBytes: 0, totalBytes: total },
      { receivedBytes: RELEASE_CHUNK_BYTES, totalBytes: total },
      { receivedBytes: RELEASE_CHUNK_BYTES * 2, totalBytes: total },
      { receivedBytes: total, totalBytes: total },
    ])
    expect(client.complete).toHaveBeenCalledWith('upl_1', { expectedSha256: SHA })
    expect(client.cancel).not.toHaveBeenCalled()
  })

  it('never exceeds 8 MiB per chunk even if the server advertises a larger chunk size', async () => {
    const file = fakeFile(RELEASE_CHUNK_BYTES + 1)
    const client = fakeClient({ init: vi.fn(async () => ({ uploadId: 'upl_1', chunkBytes: RELEASE_CHUNK_BYTES * 4, expiresAt: 0 })) })
    await uploadReleaseArtifact({ releaseId: 'rel_1', targetKey: 'kylin-x64-appimage', file }, client)
    expect(file.slice.mock.calls).toEqual([[0, RELEASE_CHUNK_BYTES], [RELEASE_CHUNK_BYTES, RELEASE_CHUNK_BYTES + 1]])
    expect(client.complete).toHaveBeenCalledWith('upl_1', {})
  })

  it('cancels the server session with DELETE when the administrator aborts mid-upload', async () => {
    const controller = new AbortController()
    const file = fakeFile(RELEASE_CHUNK_BYTES * 3)
    const client = fakeClient()
    client.part.mockImplementation(async (uploadId: string, partIndex: number) => {
      if (partIndex === 0) controller.abort()
      return { uploadId, partIndex, receivedBytes: RELEASE_CHUNK_BYTES, nextPartIndex: partIndex + 1 }
    })

    const outcome = uploadReleaseArtifact({ releaseId: 'rel_1', targetKey: 'kylin-x64-appimage', file, signal: controller.signal }, client)
    await expect(outcome).rejects.toMatchObject({ code: 'upload_cancelled', message: '上传已取消' })
    expect(client.part).toHaveBeenCalledTimes(1)
    expect(client.cancel).toHaveBeenCalledWith('upl_1')
    expect(client.complete).not.toHaveBeenCalled()
  })

  it('maps an in-flight fetch AbortError to a cancellation and still deletes the session', async () => {
    const controller = new AbortController()
    const client = fakeClient()
    client.part.mockImplementation(async () => {
      controller.abort()
      throw new DOMException('aborted', 'AbortError')
    })
    await expect(uploadReleaseArtifact(
      { releaseId: 'rel_1', targetKey: 'win-x64-nsis', file: fakeFile(10, 'setup.exe'), signal: controller.signal }, client,
    )).rejects.toMatchObject({ code: 'upload_cancelled' })
    expect(client.cancel).toHaveBeenCalledWith('upl_1')
  })

  it('does not open a session when already aborted or when the file is empty', async () => {
    const controller = new AbortController()
    controller.abort()
    const client = fakeClient()
    await expect(uploadReleaseArtifact(
      { releaseId: 'rel_1', targetKey: 'win-x64-nsis', file: fakeFile(10, 'setup.exe'), signal: controller.signal }, client,
    )).rejects.toMatchObject({ code: 'upload_cancelled' })
    await expect(uploadReleaseArtifact({ releaseId: 'rel_1', targetKey: 'win-x64-nsis', file: fakeFile(0, 'setup.exe') }, client))
      .rejects.toMatchObject({ code: 'invalid_request', field: 'sizeBytes' })
    expect(client.init).not.toHaveBeenCalled()
  })

  it('surfaces a checksum mismatch from complete and cleans up the session', async () => {
    const mismatch = new ApiError(400, 'checksum_mismatch', '安装包完整性校验失败（SHA-256 不匹配或文件类型不符）')
    const client = fakeClient({ complete: vi.fn(async () => { throw mismatch }) })
    await expect(uploadReleaseArtifact(
      { releaseId: 'rel_1', targetKey: 'win-x64-nsis', file: fakeFile(100, 'setup.exe'), expectedSha256: SHA }, client,
    )).rejects.toBe(mismatch)
    expect(client.cancel).toHaveBeenCalledWith('upl_1')
  })

  it('rethrows the original part error even when cleanup also fails', async () => {
    const conflict = new ApiError(409, 'upload_part_conflict', '分片序号或大小与当前上传进度不匹配，请重新上传')
    const client = fakeClient({
      part: vi.fn(async () => { throw conflict }),
      cancel: vi.fn(async () => { throw new Error('network down') }),
    })
    await expect(uploadReleaseArtifact({ releaseId: 'rel_1', targetKey: 'win-x64-nsis', file: fakeFile(100, 'setup.exe') }, client))
      .rejects.toBe(conflict)
    expect(client.cancel).toHaveBeenCalledTimes(1)
  })
})

describe('release endpoint wrappers', () => {
  const calls: { url: string; init: RequestInit }[] = []

  afterEach(() => {
    calls.length = 0
    vi.unstubAllGlobals()
  })

  function stubFetch(status = 200, body: unknown = {}): void {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    }))
  }

  function jsonBody(index: number): unknown {
    const body = calls[index]?.init.body
    return typeof body === 'string' ? JSON.parse(body) : body
  }

  it('sends each lifecycle call to its frozen route and method', async () => {
    stubFetch()
    await listReleases()
    await createRelease({ version: '0.1.1-kylin.19', releaseNotes: 'notes' })
    await updateRelease('rel_1', { releaseNotes: 'x' })
    await initReleaseUpload('rel_1', { targetKey: 'win-x64-nsis', filename: 'setup.exe', sizeBytes: 10 })
    await completeReleaseUpload('upl_1', { expectedSha256: SHA })
    await cancelReleaseUpload('upl_1')
    await deleteReleaseArtifact('rel_1', 'art_1')
    await publishRelease('rel_1')
    await rollbackRelease('rel_1', { targetKeys: ['kylin-arm64-deb'], reason: '回退' })
    await deprecateRelease('rel_1', { detachActivePointers: true })
    await deleteRelease('rel_1')

    expect(calls.map(call => [call.init.method, call.url])).toEqual([
      ['GET', '/admin/api/releases'],
      ['POST', '/admin/api/releases'],
      ['PATCH', '/admin/api/releases/rel_1'],
      ['POST', '/admin/api/releases/rel_1/uploads'],
      ['POST', '/admin/api/releases/uploads/upl_1/complete'],
      ['DELETE', '/admin/api/releases/uploads/upl_1'],
      ['DELETE', '/admin/api/releases/rel_1/artifacts/art_1'],
      ['POST', '/admin/api/releases/rel_1/publish'],
      ['POST', '/admin/api/releases/rel_1/rollback'],
      ['POST', '/admin/api/releases/rel_1/deprecate'],
      ['DELETE', '/admin/api/releases/rel_1'],
    ])
    expect(jsonBody(1)).toEqual({ version: '0.1.1-kylin.19', releaseNotes: 'notes' })
    expect(jsonBody(7)).toEqual({})
    expect(jsonBody(8)).toEqual({ targetKeys: ['kylin-arm64-deb'], reason: '回退' })
    expect(jsonBody(9)).toEqual({ detachActivePointers: true })
  })

  it('PUTs a raw Blob chunk as application/octet-stream without JSON encoding', async () => {
    stubFetch(200, { uploadId: 'upl_1', partIndex: 3, receivedBytes: 4, nextPartIndex: 4 })
    const chunk = new Blob([new Uint8Array([1, 2, 3, 4])])
    const controller = new AbortController()
    const result = await uploadReleasePart('upl_1', 3, chunk, controller.signal)

    expect(result.nextPartIndex).toBe(4)
    const call = calls[0]
    expect(call?.url).toBe('/admin/api/releases/uploads/upl_1/parts/3')
    expect(call?.init.method).toBe('PUT')
    expect(call?.init.body).toBe(chunk)
    expect(call?.init.signal).toBe(controller.signal)
    expect(new Headers(call?.init.headers).get('content-type')).toBe('application/octet-stream')
  })

  it('translates release error codes into Chinese messages', async () => {
    stubFetch(409, { error: { code: 'release_currently_active', message: 'x' } })
    await expect(deleteRelease('rel_1')).rejects.toMatchObject({
      status: 409, code: 'release_currently_active', message: '该版本当前正处于生效状态，请先切换到其他版本后再下线或删除',
    })
    stubFetch(400, { error: { code: 'invalid_request', field: 'filename' } })
    await expect(initReleaseUpload('rel_1', { targetKey: 'kylin-x64-appimage', filename: 'a.AppImage.tar.gz', sizeBytes: 1 }))
      .rejects.toMatchObject({ message: '“安装包文件名”填写有误，请检查' })
  })
})

describe('target key helpers', () => {
  it('lists the six frozen channels with their Chinese labels and extensions', () => {
    expect(RELEASE_TARGETS.map(meta => meta.key)).toEqual([...RELEASE_TARGET_KEYS])
    expect(RELEASE_TARGETS.map(meta => [meta.label, meta.extension])).toEqual([
      ['Windows 安装版', '.exe'],
      ['Windows 绿色免安装版', '.zip'],
      ['信创 x86 DEB 安装版', '.deb'],
      ['信创 x86 绿色免安装 AppImage', '.AppImage'],
      ['信创 arm64 DEB 安装版', '.deb'],
      ['信创 arm64 绿色免安装 AppImage', '.AppImage'],
    ])
  })

  it('validates file extensions per channel and rejects .AppImage.tar.gz explicitly', () => {
    expect(targetFilenameError('win-x64-nsis', 'jz-harness-setup.exe')).toBeUndefined()
    expect(targetFilenameError('win-x64-portable-zip', 'jz-harness-portable.zip')).toBeUndefined()
    expect(targetFilenameError('kylin-x64-deb', 'jz-harness_amd64.deb')).toBeUndefined()
    expect(targetFilenameError('kylin-arm64-appimage', 'jz-harness-arm64.AppImage')).toBeUndefined()

    expect(targetFilenameError('kylin-x64-appimage', 'jz-harness.AppImage.tar.gz')).toContain('请先解压 .AppImage.tar.gz')
    expect(targetFilenameError('kylin-x64-appimage', 'jz-harness.appimage')).toContain('只接受 .AppImage 文件')
    expect(targetFilenameError('win-x64-nsis', 'jz-harness.zip')).toContain('只接受 .exe 文件')
    expect(targetFilenameError('kylin-arm64-deb', 'jz-harness.AppImage')).toContain('只接受 .deb 文件')
    expect(targetFilenameError('win-x64-nsis', '.exe')).toBe('安装包文件名不能只有扩展名')
    expect(targetFilenameError('win-x64-nsis', '  ')).toBe('请选择要上传的安装包文件')
  })

  it('validates version input and optional revision', () => {
    expect(releaseVersionError('0.1.2')).toBeUndefined()
    expect(releaseVersionError('0.1.1-kylin.19')).toBeUndefined()
    expect(releaseVersionError('0.2.1-rc.5-kylin.1')).toBeUndefined()
    expect(releaseVersionError(' 0.1.1-kylin.19 ', 19)).toBeUndefined()
    expect(releaseVersionError('0.1.2', 0)).toBeUndefined()
    expect(releaseVersionError('')).toBe('请输入版本号')
    expect(releaseVersionError('v0.1.2')).toContain('版本号格式')
    expect(releaseVersionError('0.1')).toContain('版本号格式')
    expect(releaseVersionError('0.1.2-kylin')).toContain('无需带 -kylin 后缀')
    expect(releaseVersionError('0.1.2-KYLIN')).toContain('无需带 -kylin 后缀')
    expect(releaseVersionError('0.1.2-kylin.')).toContain('无需带 -kylin 后缀')
    expect(releaseVersionError('0.1.2-kylin.abc')).toContain('无需带 -kylin 后缀')
    expect(releaseVersionError('0.1.2-kylin.1-kylin.2')).toContain('无需带 -kylin 后缀')
    expect(releaseVersionError('0.1.2', -1)).toContain('修订号必须')
    expect(releaseVersionError('0.1.2', 1.5)).toContain('修订号必须')
    expect(releaseVersionError('0.1.2', Number.MAX_SAFE_INTEGER)).toBeUndefined()
    expect(releaseVersionError('0.1.2', Number.MAX_SAFE_INTEGER + 1)).toContain('修订号必须')
    expect(releaseVersionError('0.1.1-kylin.19', 18)).toContain('不一致')
  })

  it('normalizes optional SHA-256 input', () => {
    expect(normalizeSha256(undefined)).toBeUndefined()
    expect(normalizeSha256('   ')).toBeUndefined()
    expect(normalizeSha256(' ' + SHA.toUpperCase() + ' ')).toBe(SHA)
    expect(normalizeSha256('abc')).toBeNull()
    expect(normalizeSha256(SHA.slice(0, 63) + 'g')).toBeNull()
  })

  it('formats sizes, hashes, and progress', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(184_549_376)).toBe('176.0 MB')
    expect(formatBytes(-1)).toBe('—')
    expect(shortSha(SHA)).toBe('e3b0c44298fc…')
    expect(uploadPercent(undefined)).toBe(0)
    expect(uploadPercent({ receivedBytes: 1, totalBytes: 3 })).toBe(33)
    expect(uploadPercent({ receivedBytes: 5, totalBytes: 5 })).toBe(100)
  })
})

describe('release lifecycle helpers', () => {
  const all = RELEASE_TARGET_KEYS.map(key => makeArtifact(key))

  it('sorts artifacts by channel order without mutating the input', () => {
    const shuffled = [all[5], all[0], all[3]].filter((item): item is ReleaseArtifactDto => item !== undefined)
    const sorted = sortedArtifacts(shuffled)
    expect(sorted.map(item => item.targetKey)).toEqual(['win-x64-nsis', 'kylin-x64-appimage', 'kylin-arm64-appimage'])
    expect(shuffled[0]?.targetKey).toBe('kylin-arm64-appimage')
  })

  it('finds channel pointers', () => {
    const pointer = {
      targetKey: 'win-x64-nsis' as const, releaseId: 'rel_1', artifactId: 'art_1', displayVersion: '0.1.2', filename: 'setup.exe',
      sha256: SHA, sizeBytes: 1, isRollback: false, updatedAt: 0, updatedBy: 'admin',
    }
    expect(pointerFor([pointer], 'win-x64-nsis')).toBe(pointer)
    expect(pointerFor([pointer], 'kylin-x64-deb')).toBeUndefined()
  })

  it('allows publish and delete for drafts with artifacts, but not rollback', () => {
    const empty = makeRelease()
    expect(releaseActions(empty)).toEqual({ editNotes: true, upload: true, publish: false, rollback: false, deprecate: true, remove: true })
    const draft = makeRelease({ artifacts: all.slice(0, 2) })
    expect(releaseActions(draft)).toMatchObject({ publish: true, rollback: false, remove: true })
    expect(publishCandidates(draft)).toEqual(['win-x64-nsis', 'win-x64-portable-zip'])
  })

  it('offers rollback only for published releases whose channels moved to another version', () => {
    const current = makeRelease({ status: 'published', artifacts: all, activeTargets: [...RELEASE_TARGET_KEYS] })
    expect(releaseActions(current)).toMatchObject({ publish: false, rollback: false, deprecate: true, remove: false })
    expect(isArtifactActive(current, all[0] as ReleaseArtifactDto)).toBe(true)

    const superseded = makeRelease({ status: 'published', artifacts: all, activeTargets: ['win-x64-nsis', 'win-x64-portable-zip'] })
    expect(releaseActions(superseded)).toMatchObject({ rollback: true, remove: false })
    expect(rollbackCandidates(superseded)).toEqual(['kylin-x64-deb', 'kylin-x64-appimage', 'kylin-arm64-deb', 'kylin-arm64-appimage'])
    expect(isArtifactActive(superseded, all[2] as ReleaseArtifactDto)).toBe(false)

    const historical = makeRelease({ status: 'published', artifacts: all, activeTargets: [] })
    // Published releases must be deprecated before they can be deleted, even when no channel points at them.
    expect(releaseActions(historical)).toMatchObject({ rollback: true, remove: false })
  })

  it('locks deprecated releases except deletion', () => {
    const deprecated = makeRelease({ status: 'deprecated', artifacts: all })
    expect(releaseActions(deprecated)).toEqual({
      editNotes: false, upload: false, publish: false, rollback: false, deprecate: false, remove: true,
    })
    expect(publishCandidates(deprecated)).toEqual([])
  })

  it('omits targetKeys only when the selection covers every uploaded channel', () => {
    const draft = makeRelease({ artifacts: all.slice(0, 3) })
    const candidates = publishCandidates(draft)
    expect(selectedTargets(draft, candidates, candidates)).toBeUndefined()
    expect(selectedTargets(draft, candidates, ['kylin-x64-deb', 'win-x64-nsis'])).toEqual(['win-x64-nsis', 'kylin-x64-deb'])

    // Rolling back the four Linux channels of a six-channel release must name them, or Windows would roll back too.
    const superseded = makeRelease({ status: 'published', artifacts: all, activeTargets: ['win-x64-nsis', 'win-x64-portable-zip'] })
    const rollback = rollbackCandidates(superseded)
    expect(selectedTargets(superseded, rollback, rollback)).toEqual(rollback)
  })
})

describe('uploadReleaseArtifact session keepalive', () => {
  afterEach(() => {
    endSession()
    vi.unstubAllGlobals()
  })

  it('forces a token refresh before every part, even for an idle administrator', async () => {
    startSession({
      userId: 'u_admin', username: 'admin', displayName: 'admin', accessToken: 'tok_0', accessExpiresAt: Date.now() + 60_000,
      mustChangePassword: false, sessionExpiresAt: Date.now() + 8 * 3_600_000,
    })
    setLastActivityAtForTest(Date.now() - 60 * 60_000)
    let issued = 0
    const refreshes: (string | null)[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('/admin/api/auth/refresh')
      refreshes.push(new Headers(init.headers).get('authorization'))
      issued += 1
      const accessExpiresAt = Date.now() + 60_000
      return new Response(JSON.stringify({
        accessToken: 'tok_' + String(issued), expiresIn: 60, accessExpiresAt, expiresAt: accessExpiresAt,
        sessionExpiresAt: Date.now() + 7 * 3_600_000,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    const tokens: (string | undefined)[] = []
    const client = fakeClient()
    client.part.mockImplementation(async (uploadId: string, partIndex: number) => {
      tokens.push(getSession()?.accessToken)
      return { uploadId, partIndex, receivedBytes: (partIndex + 1) * RELEASE_CHUNK_BYTES, nextPartIndex: partIndex + 1 }
    })

    await uploadReleaseArtifact({ releaseId: 'rel_1', targetKey: 'win-x64-nsis', file: fakeFile(RELEASE_CHUNK_BYTES * 2, 'setup.exe') }, client)

    expect(refreshes).toEqual(['Bearer tok_0', 'Bearer tok_1'])
    expect(tokens).toEqual(['tok_1', 'tok_2'])
    expect(client.complete).toHaveBeenCalledWith('upl_1', {})
  })
})
