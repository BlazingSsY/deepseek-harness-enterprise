import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, expect, it } from 'vitest'
import { prepareLinuxPackageIcons } from '../scripts/linux-package-icons.mjs'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

it.skipIf(process.platform === 'win32')('replaces a private oversized icon with standard readable hicolor PNGs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'linux-icons-'))
  roots.push(root)
  const source = join(root, 'official.png')
  const directory = join(root, 'icons')
  await writeFile(source, await sharp({ create: { width: 1024, height: 1024, channels: 4, background: '#4d6bfe' } })
    .png().toBuffer(), { mode: 0o700 })
  await chmod(source, 0o700)
  await mkdir(directory, { mode: 0o700 })
  await writeFile(join(directory, '1024x1024.png'), 'stale private icon', { mode: 0o700 })
  await prepareLinuxPackageIcons(source, directory)
  const sizes = [16, 24, 32, 48, 64, 128, 256, 512]
  expect((await readdir(directory)).sort()).toEqual(sizes.map(size => `${size}x${size}.png`).sort())
  expect((await lstat(directory)).mode & 0o7777).toBe(0o755)
  for (const size of sizes) {
    const path = join(directory, `${size}x${size}.png`)
    expect((await lstat(path)).mode & 0o7777).toBe(0o644)
    expect(await sharp(path).metadata()).toMatchObject({ width: size, height: size, format: 'png' })
    const { data } = await sharp(path).raw().toBuffer({ resolveWithObject: true })
    expect([...data.subarray(0, 4)]).toEqual([77, 107, 254, 255])
  }
  expect((await lstat(source)).mode & 0o7777).toBe(0o700)
})

it('stops packaging when the source artwork cannot be decoded', async () => {
  const root = await mkdtemp(join(tmpdir(), 'linux-icons-invalid-'))
  roots.push(root)
  const source = join(root, 'broken.png')
  await writeFile(source, 'not an image')
  await expect(prepareLinuxPackageIcons(source, join(root, 'icons'))).rejects.toThrow()
})
