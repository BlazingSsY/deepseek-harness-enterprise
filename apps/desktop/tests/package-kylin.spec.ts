/** Packaging rejects foreign runtimes and filesystems that caused unreadable Linux installers. */
import * as fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { assertKylinBuildFilesystem, assertKylinBuildLibc, parseKylinPackageInvocation } from '../scripts/package-kylin.ts'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, chmodSync: vi.fn(actual.chmodSync) }
})

describe('Kylin packaging preflight', () => {
  it.each(['x64', 'arm64'])('accepts the native Linux %s target', (arch) => {
    expect(parseKylinPackageInvocation([arch], 'linux', arch)).toEqual({ arch, skipBuild: false, skipPrepare: false })
  })

  it('rejects host and payload architecture mismatches before producing installers', () => {
    expect(() => parseKylinPackageInvocation(['x64'], 'darwin', 'arm64')).toThrow(/Linux x64 build host/u)
    expect(() => parseKylinPackageInvocation(['x64'], 'linux', 'arm64')).toThrow(/Linux x64 build host/u)
    expect(() => parseKylinPackageInvocation(['ia32'], 'linux', 'ia32')).toThrow(/unsupported architecture/u)
    expect(() => parseKylinPackageInvocation(['x64', 'arm64'], 'linux', 'x64')).toThrow(/expected one architecture/u)
  })

  it('accepts explicit stage reuse through the pnpm separator', () => {
    expect(parseKylinPackageInvocation(['x64', '--', '--skip-build'], 'linux', 'x64'))
      .toEqual({ arch: 'x64', skipBuild: true, skipPrepare: false })
    expect(parseKylinPackageInvocation(['--skip-prepare'], 'linux', 'arm64'))
      .toEqual({ arch: 'arm64', skipBuild: false, skipPrepare: true })
  })

  it('requires a glibc builder within the bundled runtime and Kylin compatibility range', () => {
    for (const version of ['2.28', '2.31']) expect(() => { assertKylinBuildLibc(version) }).not.toThrow()
    for (const version of [undefined, '2.27', '2.34', '3.0', 'musl']) {
      expect(() => { assertKylinBuildLibc(version) }).toThrow(/requires a glibc 2.28–2.31/u)
    }
  })

  it('checks file and directory modes without leaving probe files', () => {
    const directory = fs.mkdtempSync(join(tmpdir(), 'kylin-permissions-'))
    try {
      assertKylinBuildFilesystem(directory)
      expect(fs.readdirSync(directory)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('rejects a filesystem that ignores chmod and removes its probe', () => {
    const directory = fs.mkdtempSync(join(tmpdir(), 'kylin-permissions-'))
    try {
      vi.mocked(fs.chmodSync).mockImplementationOnce(() => undefined).mockImplementationOnce(() => undefined)
      expect(() => { assertKylinBuildFilesystem(directory) }).toThrow(/does not preserve Unix permissions/u)
      expect(fs.readdirSync(directory)).toEqual([])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('reaches argument validation in a source checkout without built workspace libraries', () => {
    const directory = fs.mkdtempSync(join(tmpdir(), 'kylin-bootstrap-'))
    const repository = resolve(import.meta.dirname, '../../..')
    try {
      for (const file of [
        'apps/desktop/scripts/package-kylin.ts',
        'apps/desktop/scripts/desktop-build-paths.mjs',
        'apps/desktop/src/runtime-tree.ts',
        'apps/desktop/src/core-package-set.ts',
        'apps/desktop/src/release.ts',
        'apps/desktop/src/host-protocol.ts',
        'scripts/pnpm-invocation.ts',
      ]) {
        fs.mkdirSync(dirname(join(directory, file)), { recursive: true })
        fs.copyFileSync(join(repository, file), join(directory, file))
      }
      fs.writeFileSync(join(directory, 'package.json'), '{"type":"module"}\n')
      const semver = dirname(createRequire(import.meta.url).resolve('semver/package.json'))
      fs.cpSync(semver, join(directory, 'node_modules/semver'), { recursive: true })
      const result = spawnSync(process.execPath, [
        '--import', import.meta.resolve('tsx/esm'), join(directory, 'apps/desktop/scripts/package-kylin.ts'), 'x64', 'arm64',
      ], { encoding: 'utf8', timeout: 15_000, env: { PATH: process.env.PATH, NODE_OPTIONS: '' } })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('Kylin package: expected one architecture')
      expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND')
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})
