import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { normalizeLinuxPackagePermissions } from '../scripts/linux-package-permissions.mjs'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, chmod: vi.fn(actual.chmod) }
})

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

it.skipIf(process.platform === 'win32')('rejects staging on a filesystem that ignores chmod', async () => {
  const root = await mkdtemp(join(tmpdir(), 'linux-package-unsupported-fs-'))
  roots.push(root)
  vi.mocked(chmod).mockResolvedValueOnce(undefined)
  await expect(normalizeLinuxPackagePermissions(root)).rejects.toThrow('does not retain POSIX permissions')
})

it.skipIf(process.platform === 'win32')('makes mode-700 application files readable and executable by installed users', async () => {
  const root = await mkdtemp(join(tmpdir(), 'linux-package-permissions-'))
  roots.push(root)
  const resources = join(root, 'resources')
  const executable = join(root, 'deepseek-harness')
  const data = join(resources, 'app.asar')
  await mkdir(resources, { mode: 0o700 })
  await writeFile(executable, 'ELF fixture', { mode: 0o700 })
  await writeFile(data, 'archive fixture', { mode: 0o600 })
  await normalizeLinuxPackagePermissions(root)
  for (const path of [root, resources, executable]) expect((await lstat(path)).mode & 0o7777).toBe(0o755)
  expect((await lstat(data)).mode & 0o7777).toBe(0o644)
  expect(await readFile(data, 'utf8')).toBe('archive fixture')
})

it.skipIf(process.platform === 'win32')('removes macOS sidecars without following links outside the staging tree', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'linux-package-sidecars-'))
  roots.push(parent)
  const root = join(parent, 'stage')
  const outside = join(parent, 'outside')
  await mkdir(root)
  await writeFile(outside, 'outside')
  await chmod(outside, 0o600)
  await symlink(outside, join(root, 'linked'))
  await writeFile(join(root, '._app.asar'), 'AppleDouble')
  await writeFile(join(root, '.DS_Store'), 'Finder metadata')
  await normalizeLinuxPackagePermissions(root)
  await expect(lstat(join(root, '._app.asar'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(lstat(join(root, '.DS_Store'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await lstat(outside)).mode & 0o777).toBe(0o600)
  expect((await lstat(join(root, 'linked'))).isSymbolicLink()).toBe(true)
})
