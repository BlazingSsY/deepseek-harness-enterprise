/** Unit tests for dynamic installer discovery, public Windows filename normalization, hashing, and manifest overrides. */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DOWNLOAD_SLOTS, DownloadCatalog, errorCode, type DownloadPackageInfo } from '../src/services/download-catalog.ts'

const X64_DEB_BASE = 'jz-harness_0.1.1_amd64.deb'
const X64_DEB_18 = 'jz-harness_0.1.1-kylin.18_amd64.deb'
const X64_DEB_19 = 'jz-harness_0.1.1-kylin.19_amd64.deb'
const X64_PORTABLE_BASE = 'jz-harness-0.1.1-x86_64.AppImage.tar.gz'
const X64_PORTABLE_18 = 'jz-harness-0.1.1-kylin.18-x86_64.AppImage.tar.gz'
const X64_PORTABLE_19 = 'jz-harness-0.1.1-kylin.19-x86_64.AppImage.tar.gz'
const ARM64_DEB = 'jz-harness_0.1.1-kylin.17_arm64.deb'
const ARM64_PORTABLE = 'jz-harness-0.1.1-kylin.17-arm64.AppImage.tar.gz'
const WIN_SETUP_CLEAN = 'jizai-harness-windows-0.1.1-setup-x64.exe'
const WIN_PORTABLE_CLEAN = 'jizai-harness-windows-0.1.1-portable-x64.zip'
const WIN_SETUP_LEGACY = 'jizai-harness-win7-0.1.1-setup-x64.exe'

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-download-catalog-'))
  onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

async function waitForStatus(
  catalog: DownloadCatalog,
  id: string,
  expected: 'ready' | 'mismatch',
  timeoutMs = 5_000,
): Promise<DownloadPackageInfo> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snapshot = await catalog.snapshot()
    const pkg = snapshot.packages.find(item => item.id === id)
    if (pkg?.sha256Status === expected) return pkg
    await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
  }
  throw new Error(`Timed out waiting for ${id} to become ${expected}`)
}

describe('DownloadCatalog', () => {
  it('returns six unavailable slots without throwing when the directory is missing', async () => {
    const dir = await makeDir()
    const catalog = new DownloadCatalog(join(dir, 'does-not-exist'))
    onTestFinished(() => catalog.close())
    const snapshot = await catalog.snapshot()
    expect(snapshot.version).toBe('0.1.2')
    expect(snapshot.packages.map(pkg => pkg.id)).toEqual(DOWNLOAD_SLOTS.map(slot => slot.id))
    expect(snapshot.packages).toHaveLength(6)
    expect(snapshot.packages.every(pkg => !pkg.available)).toBe(true)
    expect(await catalog.resolveDownload(X64_DEB_18)).toBeUndefined()

    const emptyCatalog = new DownloadCatalog(dir)
    onTestFinished(() => emptyCatalog.close())
    const emptySnapshot = await emptyCatalog.snapshot()
    expect(emptySnapshot.version).toBe('0.1.2')
    expect(emptySnapshot.packages).toHaveLength(6)
    expect(emptySnapshot.packages.every(pkg => !pkg.available)).toBe(true)
  })

  it('matches all six slots, normalizes legacy win7 Windows filenames, and computes SHA-256', async () => {
    const dir = await makeDir()
    const contents = new Map<string, Buffer>([
      [X64_DEB_BASE, Buffer.from('x64-deb-content')],
      [X64_PORTABLE_BASE, Buffer.from('x64-portable-content')],
      [ARM64_DEB, Buffer.from('arm64-deb-content')],
      [ARM64_PORTABLE, Buffer.from('arm64-portable-content')],
      [WIN_SETUP_LEGACY, Buffer.from('windows-setup-content')],
      [WIN_PORTABLE_CLEAN, Buffer.from('windows-portable-content')],
    ])
    for (const [filename, content] of contents) await writeFile(join(dir, filename), content)
    const catalog = new DownloadCatalog(dir)
    onTestFinished(() => catalog.close())

    const snapshot = await catalog.snapshot()
    expect(JSON.stringify(snapshot)).not.toMatch(/win7/iu)
    for (const slot of DOWNLOAD_SLOTS) await waitForStatus(catalog, slot.id, 'ready')
    const readySnapshot = await catalog.snapshot()
    for (const pkg of readySnapshot.packages) expect(pkg.available, pkg.id).toBe(true)

    const byId = new Map(readySnapshot.packages.map(pkg => [pkg.id, pkg]))
    expect(byId.get('windows-x64-setup')).toMatchObject({
      available: true,
      filename: WIN_SETUP_CLEAN,
      url: '/downloads/' + WIN_SETUP_CLEAN,
    })
    expect(byId.get('windows-x64-portable')).toMatchObject({
      available: true,
      filename: WIN_PORTABLE_CLEAN,
      url: '/downloads/' + WIN_PORTABLE_CLEAN,
    })
    expect(byId.get('kylin-x64-deb')).toMatchObject({
      available: true,
      filename: X64_DEB_BASE,
      url: '/downloads/' + X64_DEB_BASE,
    })

    for (const [id, filename] of [
      ['kylin-x64-deb', X64_DEB_BASE],
      ['kylin-x64-portable', X64_PORTABLE_BASE],
      ['kylin-arm64-deb', ARM64_DEB],
      ['kylin-arm64-portable', ARM64_PORTABLE],
      ['windows-x64-setup', WIN_SETUP_LEGACY],
      ['windows-x64-portable', WIN_PORTABLE_CLEAN],
    ] as const) {
      const pkg = await waitForStatus(catalog, id, 'ready')
      expect(pkg.sha256, id).toBe(sha256(contents.get(filename)!))
    }

    const publicResolved = await catalog.resolveDownload(WIN_SETUP_CLEAN)
    const physicalResolved = await catalog.resolveDownload(WIN_SETUP_LEGACY)
    expect(publicResolved?.id).toBe('windows-x64-setup')
    expect(publicResolved?.physicalFilename).toBe(WIN_SETUP_LEGACY)
    expect(physicalResolved?.path).toBe(publicResolved?.path)
    expect(publicResolved?.filename).toBe(WIN_SETUP_CLEAN)
  })

  it('rejects unrelated Windows prefixes and architecture mismatches', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, 'jizai-harness-win10-0.1.1-setup-x64.exe'), 'bad-prefix')
    await writeFile(join(dir, 'jizai-harness-windows-0.1.1-setup-x86.exe'), 'bad-arch')
    await writeFile(join(dir, 'jizai-harness-windows-0.1.1-portable-x64.7z'), 'bad-ext')
    const catalog = new DownloadCatalog(dir)
    onTestFinished(() => catalog.close())
    const snapshot = await catalog.snapshot()
    expect(snapshot.packages.find(pkg => pkg.id === 'windows-x64-setup')?.available).toBe(false)
    expect(snapshot.packages.find(pkg => pkg.id === 'windows-x64-portable')?.available).toBe(false)
  })

  it('prefers higher semver, higher revision, clean Windows prefix, and newest mtime', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, X64_DEB_BASE), 'base')
    await writeFile(join(dir, X64_DEB_18), 'rev18')
    await writeFile(join(dir, 'jz-harness_0.2.0_amd64.deb'), 'newer')
    await writeFile(join(dir, X64_PORTABLE_BASE), 'base')
    await writeFile(join(dir, X64_PORTABLE_18), 'rev18')
    await writeFile(join(dir, X64_PORTABLE_19), 'rev19')
    await writeFile(join(dir, WIN_SETUP_LEGACY), 'legacy-file')
    await writeFile(join(dir, WIN_SETUP_CLEAN), 'clean-file')
    const catalog = new DownloadCatalog(dir)
    onTestFinished(() => catalog.close())
    const snapshot = await catalog.snapshot()
    expect(snapshot.packages.find(pkg => pkg.id === 'kylin-x64-deb')?.filename)
      .toBe('jz-harness_0.2.0_amd64.deb')
    expect(snapshot.packages.find(pkg => pkg.id === 'kylin-x64-portable')?.filename)
      .toBe(X64_PORTABLE_19)
    expect(snapshot.packages.find(pkg => pkg.id === 'windows-x64-setup')?.filename).toBe(WIN_SETUP_CLEAN)
    await waitForStatus(catalog, 'windows-x64-setup', 'ready')
    const resolved = await catalog.resolveDownload(WIN_SETUP_CLEAN)
    expect(resolved?.physicalFilename).toBe(WIN_SETUP_CLEAN)
  })

  it('matches all four fixed -kylin slots, hashes them, and resolves downloads', async () => {
    const dir = await makeDir()
    const fixedKylinFiles = [
      ['kylin-x64-deb', 'jz-harness_0.1.2-kylin_amd64.deb', Buffer.from('kylin-x64-deb-0.1.2')],
      ['kylin-x64-portable', 'jz-harness-0.1.2-kylin-x86_64.AppImage.tar.gz', Buffer.from('kylin-x64-portable-0.1.2')],
      ['kylin-arm64-deb', 'jz-harness_0.1.2-kylin_arm64.deb', Buffer.from('kylin-arm64-deb-0.1.2')],
      ['kylin-arm64-portable', 'jz-harness-0.1.2-kylin-arm64.AppImage.tar.gz', Buffer.from('kylin-arm64-portable-0.1.2')],
    ] as const
    for (const [, filename, content] of fixedKylinFiles) {
      await writeFile(join(dir, filename), content)
    }

    const catalog = new DownloadCatalog(dir)
    onTestFinished(() => catalog.close())
    for (const [id] of fixedKylinFiles) await waitForStatus(catalog, id, 'ready')

    const snapshot = await catalog.snapshot()
    expect(snapshot.version).toBe('0.1.2')
    const byId = new Map(snapshot.packages.map(pkg => [pkg.id, pkg]))
    for (const [id, filename, content] of fixedKylinFiles) {
      expect(byId.get(id), id).toMatchObject({
        available: true,
        filename,
        sha256: sha256(content),
        sha256Status: 'ready',
        url: '/downloads/' + filename,
      })
      const resolved = await catalog.resolveDownload(filename)
      expect(resolved, id).toMatchObject({
        id,
        filename,
        physicalFilename: filename,
        size: content.length,
      })
    }
  })

  it('orders fixed -kylin candidates deterministically across semver, revision, kylinTagRank, and mtime', async () => {
    const semverDir = await makeDir()
    await writeFile(join(semverDir, 'jz-harness_0.1.1-kylin.20_amd64.deb'), 'old-rev20')
    await writeFile(join(semverDir, 'jz-harness_0.1.2-kylin_amd64.deb'), 'new-fixed-kylin')
    const semverCatalog = new DownloadCatalog(semverDir)
    onTestFinished(() => semverCatalog.close())
    const semverSnapshot = await semverCatalog.snapshot()
    expect(semverSnapshot.packages.find(pkg => pkg.id === 'kylin-x64-deb')?.filename)
      .toBe('jz-harness_0.1.2-kylin_amd64.deb')

    const tagRankDir = await makeDir()
    const fixedDeb = join(tagRankDir, 'jz-harness_0.1.2-kylin_amd64.deb')
    const bareDeb = join(tagRankDir, 'jz-harness_0.1.2_amd64.deb')
    await writeFile(fixedDeb, 'fixed-kylin')
    await writeFile(bareDeb, 'bare-newer-mtime')
    await utimes(fixedDeb, new Date(1_000), new Date(1_000))
    await utimes(bareDeb, new Date(9_000), new Date(9_000))
    const tagRankCatalog = new DownloadCatalog(tagRankDir)
    onTestFinished(() => tagRankCatalog.close())
    const tagRankSnapshot = await tagRankCatalog.snapshot()
    expect(tagRankSnapshot.packages.find(pkg => pkg.id === 'kylin-x64-deb')?.filename)
      .toBe('jz-harness_0.1.2-kylin_amd64.deb')

    const revDir = await makeDir()
    await writeFile(join(revDir, 'jz-harness_0.1.2-kylin_amd64.deb'), 'fixed-kylin')
    await writeFile(join(revDir, 'jz-harness_0.1.2-kylin.1_amd64.deb'), 'kylin-rev1')
    const revCatalog = new DownloadCatalog(revDir)
    onTestFinished(() => revCatalog.close())
    const revSnapshot = await revCatalog.snapshot()
    expect(revSnapshot.packages.find(pkg => pkg.id === 'kylin-x64-deb')?.filename)
      .toBe('jz-harness_0.1.2-kylin.1_amd64.deb')

    const mtimeDir = await makeDir()
    const fixedSameRev = join(mtimeDir, 'jz-harness_0.1.2-kylin_amd64.deb')
    const paddedSameRev = join(mtimeDir, 'jz-harness_0.01.2-kylin_amd64.deb')
    await writeFile(fixedSameRev, 'fixed-rev0')
    await writeFile(paddedSameRev, 'padded-rev0')
    await utimes(fixedSameRev, new Date(5_000), new Date(5_000))
    await utimes(paddedSameRev, new Date(2_000), new Date(2_000))
    const mtimeCatalog = new DownloadCatalog(mtimeDir)
    onTestFinished(() => mtimeCatalog.close())
    const mtimeSnapshot1 = await mtimeCatalog.snapshot()
    expect(mtimeSnapshot1.packages.find(pkg => pkg.id === 'kylin-x64-deb')?.filename)
      .toBe('jz-harness_0.1.2-kylin_amd64.deb')
    await utimes(paddedSameRev, new Date(8_000), new Date(8_000))
    const mtimeSnapshot2 = await mtimeCatalog.snapshot()
    expect(mtimeSnapshot2.packages.find(pkg => pkg.id === 'kylin-x64-deb')?.filename)
      .toBe('jz-harness_0.01.2-kylin_amd64.deb')
  })

  it('rejects zero, leading-zero, and unsafe-integer Kylin revisions while keeping fixed -kylin and positive revisions', async () => {
    const invalidDir = await makeDir()
    const rejectedFiles = [
      'jz-harness_0.1.2-kylin.0_amd64.deb',
      'jz-harness_0.1.2-kylin.01_amd64.deb',
      'jz-harness-0.1.2-kylin.00-x86_64.AppImage.tar.gz',
      'jz-harness_0.1.2-kylin.999999999999999999999_amd64.deb',
    ]
    for (const filename of rejectedFiles) {
      await writeFile(join(invalidDir, filename), 'invalid-' + filename)
    }
    await writeFile(join(invalidDir, 'manifest.json'), JSON.stringify({
      packages: {
        'kylin-x64-deb': { filename: 'jz-harness_0.1.2-kylin.999999999999999999999_amd64.deb' },
      },
    }))
    const warnings: unknown[][] = []
    const invalidCatalog = new DownloadCatalog(invalidDir, {
      logger: { warn: (...args: unknown[]) => { warnings.push(args) } },
    })
    onTestFinished(() => invalidCatalog.close())
    const invalidSnapshot = await invalidCatalog.snapshot()
    expect(invalidSnapshot.packages.every(pkg => !pkg.available)).toBe(true)
    for (const filename of rejectedFiles) {
      expect(await invalidCatalog.resolveDownload(filename), filename).toBeUndefined()
    }
    expect(warnings.length).toBeGreaterThan(0)

    const validDir = await makeDir()
    await writeFile(join(validDir, 'jz-harness_0.1.2-kylin_amd64.deb'), 'fixed-kylin')
    await writeFile(join(validDir, 'jz-harness_0.1.2-kylin.1_amd64.deb'), 'kylin-rev1')
    const validCatalog = new DownloadCatalog(validDir)
    onTestFinished(() => validCatalog.close())
    const validSnapshot = await validCatalog.snapshot()
    expect(validSnapshot.packages.find(pkg => pkg.id === 'kylin-x64-deb')?.filename)
      .toBe('jz-harness_0.1.2-kylin.1_amd64.deb')
  })

  it('rejects symlinks that escape the downloads directory', async () => {
    const root = await makeDir()
    const downloads = join(root, 'downloads')
    const outside = join(root, 'outside')
    await mkdir(downloads)
    await mkdir(outside)
    const outsideFile = join(outside, WIN_SETUP_CLEAN)
    await writeFile(outsideFile, 'outside-secret')
    let linked = false
    try {
      await symlink(outsideFile, join(downloads, WIN_SETUP_CLEAN), 'file')
      linked = true
    } catch {
      linked = false
    }
    if (!linked) return
    const catalog = new DownloadCatalog(downloads)
    onTestFinished(() => catalog.close())
    const snapshot = await catalog.snapshot()
    expect(snapshot.packages.find(pkg => pkg.id === 'windows-x64-setup')?.available).toBe(false)
    expect(await catalog.resolveDownload(WIN_SETUP_CLEAN)).toBeUndefined()
  })

  it('reports pending then ready, caches by realpath+size+mtime, and invalidates on replacement', async () => {
    const dir = await makeDir()
    const filename = join(dir, X64_DEB_BASE)
    const firstContent = Buffer.alloc(64 * 1024, 0x41)
    await writeFile(filename, firstContent)
    const catalog = new DownloadCatalog(dir)
    onTestFinished(() => catalog.close())
    const gate = Promise.withResolvers<undefined>()
    const originalHash = Reflect.get(catalog, 'hashFile') as (filePath: string) => Promise<string>
    Reflect.set(catalog, 'hashFile', async (filePath: string): Promise<string> => {
      await gate.promise
      return originalHash.call(catalog, filePath)
    })

    const first = await catalog.snapshot()
    const pending = first.packages.find(pkg => pkg.id === 'kylin-x64-deb')
    expect(pending).toMatchObject({ available: false, sha256: null, sha256Status: 'pending' })
    expect(pending).not.toHaveProperty('url')
    expect(await catalog.resolveDownload(X64_DEB_BASE)).toBeUndefined()
    gate.resolve(undefined)

    const ready = await waitForStatus(catalog, 'kylin-x64-deb', 'ready')
    expect(ready.sha256).toBe(sha256(firstContent))
    const cached = await catalog.snapshot()
    expect(cached.packages.find(pkg => pkg.id === 'kylin-x64-deb')).toMatchObject({
      sha256Status: 'ready',
      sha256: sha256(firstContent),
    })

    const secondContent = Buffer.alloc(64 * 1024 + 1, 0x42)
    await writeFile(filename, secondContent)
    const replaced = await catalog.snapshot()
    expect(replaced.packages.find(pkg => pkg.id === 'kylin-x64-deb')).toMatchObject({
      sha256Status: 'pending',
      sha256: null,
      size: secondContent.length,
    })
    const replacedReady = await waitForStatus(catalog, 'kylin-x64-deb', 'ready')
    expect(replacedReady.sha256).toBe(sha256(secondContent))
  })

  it('applies manifest filename pinning, SHA-256 mismatch unmounting, hidden slots, and corrupt-manifest fallback', async () => {
    const dir = await makeDir()
    const content18 = Buffer.from('pinned-18')
    const content19 = Buffer.from('newer-19')
    await writeFile(join(dir, X64_DEB_18), content18)
    await writeFile(join(dir, X64_DEB_19), content19)
    await writeFile(join(dir, WIN_PORTABLE_CLEAN), Buffer.from('portable'))

    const errors: unknown[][] = []
    const warns: unknown[][] = []
    const logger = {
      debug: () => undefined,
      warn: (...args: unknown[]) => { warns.push(args) },
      error: (...args: unknown[]) => { errors.push(args) },
    }

    await writeFile(join(dir, 'manifest.json'), JSON.stringify({
      schema: 1,
      version: '9.9.9',
      packages: {
        'kylin-x64-deb': { filename: X64_DEB_18, sha256: sha256(content18) },
        'windows-x64-portable': { hidden: true },
      },
    }))
    const catalog = new DownloadCatalog(dir, { logger })
    onTestFinished(() => catalog.close())
    const snapshot = await catalog.snapshot()
    expect(snapshot.version).toBe('9.9.9')
    expect(snapshot.packages.find(pkg => pkg.id === 'kylin-x64-deb')?.filename).toBe(X64_DEB_18)
    expect(snapshot.packages.find(pkg => pkg.id === 'windows-x64-portable')?.available).toBe(false)
    const pinned = await waitForStatus(catalog, 'kylin-x64-deb', 'ready')
    expect(pinned.sha256).toBe(sha256(content18))

    await writeFile(join(dir, 'manifest.json'), JSON.stringify({
      schema: 1,
      packages: {
        'kylin-x64-deb': { filename: X64_DEB_18, sha256: '0'.repeat(64) },
      },
    }))
    const mismatchCatalog = new DownloadCatalog(dir, { logger })
    onTestFinished(() => mismatchCatalog.close())
    const mismatched = await waitForStatus(mismatchCatalog, 'kylin-x64-deb', 'mismatch')
    expect(mismatched.available).toBe(false)
    expect(mismatched.sha256).toBeNull()
    expect(JSON.stringify(mismatched)).not.toMatch(/win7/iu)
    expect(errors.some(args => args.some(arg => String(arg).includes('SHA-256 mismatch')))).toBe(true)
    expect(await mismatchCatalog.resolveDownload(X64_DEB_18)).toBeUndefined()

    await writeFile(join(dir, 'manifest.json'), '{not valid json')
    const fallbackCatalog = new DownloadCatalog(dir, { logger })
    onTestFinished(() => fallbackCatalog.close())
    const fallback = await waitForStatus(fallbackCatalog, 'kylin-x64-deb', 'ready')
    expect(fallback).toMatchObject({
      available: true,
      filename: X64_DEB_19,
    })
    expect(warns.length).toBeGreaterThan(0)
  })

  it('resolves only valid public names and validates every download path inside the root', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, X64_DEB_BASE), 'content')
    const catalog = new DownloadCatalog(dir)
    onTestFinished(() => catalog.close())
    await waitForStatus(catalog, 'kylin-x64-deb', 'ready')
    for (const name of ['', '.', '../x', 'a/b', 'a\\b', 'a\0b', 'missing.deb']) {
      expect(await catalog.resolveDownload(name), name).toBeUndefined()
    }
    expect((await catalog.resolveDownload(X64_DEB_BASE))?.physicalFilename).toBe(X64_DEB_BASE)
    const filePath = join(dir, 'plain-file')
    await writeFile(filePath, 'x')
    const fileAsRoot = new DownloadCatalog(filePath, { logger: { warn: () => {} } })
    onTestFinished(() => fileAsRoot.close())
    expect((await fileAsRoot.snapshot()).packages.every(pkg => !pkg.available)).toBe(true)
    const childOfFile = new DownloadCatalog(join(filePath, 'child'), { logger: { warn: () => {} } })
    onTestFinished(() => childOfFile.close())
    expect((await childOfFile.snapshot()).packages.every(pkg => !pkg.available)).toBe(true)
    const invalidPath = new DownloadCatalog(dir + '\0bad', { logger: { warn: () => {} } })
    onTestFinished(() => invalidPath.close())
    expect((await invalidPath.snapshot()).packages.every(pkg => !pkg.available)).toBe(true)
  })

  it('classifies error codes and handles unreadable, outside, and malformed manifests', async () => {
    expect(errorCode(null)).toBeUndefined()
    expect(errorCode({})).toBeUndefined()
    expect(errorCode({ code: 1 })).toBeUndefined()
    expect(errorCode({ code: 'ENOENT' })).toBe('ENOENT')
    const root = await makeDir()
    const dir = join(root, 'downloads')
    await mkdir(dir)
    await writeFile(join(root, 'outside.json'), '{}')
    await writeFile(join(dir, 'notdir'), 'x')
    const warns: unknown[][] = []
    const logger = { warn: (...args: unknown[]) => { warns.push(args) }, debug: (...args: unknown[]) => { warns.push(args) } }
    for (const manifestFile of ['../outside.json', 'notdir/manifest.json', 'bad\0name']) {
      const catalog = new DownloadCatalog(dir, { manifestFile, logger })
      onTestFinished(() => catalog.close())
      await catalog.snapshot()
    }
    await mkdir(join(dir, 'manifest.json'))
    const directoryManifest = new DownloadCatalog(dir, { logger })
    onTestFinished(() => directoryManifest.close())
    await directoryManifest.snapshot()
    await rm(join(dir, 'manifest.json'), { recursive: true })
    for (const manifest of [
      '{}',
      '[]',
      '{"packages":[]}',
      '{"packages":{"kylin-x64-deb":1}}',
      '{"packages":{"kylin-x64-deb":{"filename":"bad-name.xyz","sha256":"zzz"}}}',
      '{"packages":{"kylin-x64-deb":{"filename":"' + X64_DEB_BASE + '"}}}',
    ]) {
      await writeFile(join(dir, 'manifest.json'), manifest)
      const catalog = new DownloadCatalog(dir, { logger })
      onTestFinished(() => catalog.close())
      const snapshot = await catalog.snapshot()
      expect(snapshot.packages.find(pkg => pkg.id === 'kylin-x64-deb')?.available).toBe(false)
    }
    await mkdir(join(dir, X64_DEB_BASE))
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({
      packages: { 'kylin-x64-deb': { filename: X64_DEB_BASE } },
    }))
    const directoryCandidate = new DownloadCatalog(dir, { logger })
    onTestFinished(() => directoryCandidate.close())
    expect((await directoryCandidate.snapshot()).packages.find(pkg => pkg.id === 'kylin-x64-deb')?.available)
      .toBe(false)
    expect(warns.length).toBeGreaterThan(0)
  })

  it('breaks candidate ties by mtime and tolerates broken symlinks and directory candidates', async () => {
    const dir = await makeDir()
    const base = join(dir, 'jz-harness_0.1.1-kylin_amd64.deb')
    const padded = join(dir, 'jz-harness_0.01.1-kylin_amd64.deb')
    await writeFile(base, 'base')
    await writeFile(padded, 'padded')
    await utimes(base, new Date(1_000), new Date(1_000))
    await utimes(padded, new Date(2_000), new Date(2_000))
    const logs: unknown[][] = []
    const catalog = new DownloadCatalog(dir, { logger: { debug: (...args: unknown[]) => { logs.push(args) } } })
    onTestFinished(() => catalog.close())
    const snapshot = await catalog.snapshot()
    expect(snapshot.packages.find(pkg => pkg.id === 'kylin-x64-deb')?.filename).toBe(padded.split(/[\\/]/).pop())
    expect(logs.length).toBeGreaterThan(0)
    const brokenRoot = await makeDir()
    const targetDir = join(brokenRoot, 'target-dir')
    await mkdir(targetDir)
    await symlink(targetDir, join(brokenRoot, X64_PORTABLE_BASE), 'junction').catch(() => undefined)
    await rm(targetDir, { recursive: true, force: true })
    const outside = await makeDir()
    const outsideDir = join(outside, 'outside-dir')
    await mkdir(outsideDir)
    await symlink(outsideDir, join(brokenRoot, X64_DEB_BASE), 'junction').catch(() => undefined)
    const brokenCatalog = new DownloadCatalog(brokenRoot)
    onTestFinished(() => brokenCatalog.close())
    const brokenSnapshot = await brokenCatalog.snapshot()
    expect(brokenSnapshot.packages.find(pkg => pkg.id === 'kylin-x64-portable')?.available).toBe(false)
    expect(brokenSnapshot.packages.find(pkg => pkg.id === 'kylin-x64-deb')?.available).toBe(false)
  })

  it('handles duplicate queued hash keys, closed catalogs, and hashing failures', async () => {
    const dir = await makeDir()
    const file = join(dir, X64_DEB_BASE)
    await writeFile(file, 'hash-me')
    const catalog = new DownloadCatalog(dir)
    onTestFinished(() => catalog.close())
    const gate = Promise.withResolvers<undefined>()
    const originalHash = Reflect.get(catalog, 'hashFile') as (path: string) => Promise<string>
    Reflect.set(catalog, 'hashFile', async (path: string): Promise<string> => {
      await gate.promise
      return originalHash.call(catalog, path)
    })
    await catalog.snapshot()
    const info = await stat(file)
    const realPath = await realpath(file)
    const key = realPath + '|' + String(info.size) + '|' + String(info.mtimeMs)
    const queue = Reflect.get(catalog, 'queue') as Array<{ key: string; path: string }>
    queue.push({ key, path: file })
    gate.resolve(undefined)
    await waitForStatus(catalog, 'kylin-x64-deb', 'ready')

    const failureDir = await makeDir()
    await writeFile(join(failureDir, X64_DEB_BASE), 'fail')
    const warnings: unknown[][] = []
    const failureCatalog = new DownloadCatalog(failureDir, { logger: { warn: (...args: unknown[]) => { warnings.push(args) } } })
    onTestFinished(() => failureCatalog.close())
    Reflect.set(failureCatalog, 'hashFile', async () => { throw new Error('hash failed') })
    await failureCatalog.snapshot()
    await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
    expect(warnings.length).toBeGreaterThan(0)

    const closingDir = await makeDir()
    await writeFile(join(closingDir, X64_DEB_BASE), 'close')
    const closingCatalog = new DownloadCatalog(closingDir)
    const closeGate = Promise.withResolvers<undefined>()
    Reflect.set(closingCatalog, 'hashFile', async () => {
      await closeGate.promise
      return 'digest'
    })
    await closingCatalog.snapshot()
    const closing = closingCatalog.close()
    closeGate.resolve(undefined)
    await closing

    const rejectDir = await makeDir()
    await writeFile(join(rejectDir, X64_DEB_BASE), 'closed-fail')
    const rejectCatalog = new DownloadCatalog(rejectDir)
    const rejectGate = Promise.withResolvers<undefined>()
    Reflect.set(rejectCatalog, 'hashFile', async () => {
      await rejectGate.promise
      throw new Error('closed hash failed')
    })
    await rejectCatalog.snapshot()
    const rejectClosing = rejectCatalog.close()
    rejectGate.resolve(undefined)
    await rejectClosing
    await closingCatalog.close()
  })
})
