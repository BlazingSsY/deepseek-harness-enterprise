/** Portable Kylin archive layout, reproducibility, verification, and launcher start. */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { create } from 'tar'
import { expect, it, onTestFinished } from 'vitest'
import {
  createKylinPortableArchive, kylinPortableLayout, smokeKylinPortableArchive, verifyKylinPortableArchive,
} from './kylin-portable.mjs'

const appImage = 'deepseek-harness-0.2.1-rc.5-kylin.3-arm64.AppImage'
const mtime = new Date('2026-11-23T14:19:44Z')

async function artifacts(): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), 'dsh-portable-spec-'))
  onTestFinished(() => rm(parent, { recursive: true, force: true }))
  const directory = join(parent, 'artifacts & "quoted" $HOME')
  await mkdir(directory)
  await writeFile(join(directory, appImage), '#!/bin/sh\nprintf "args=%s extract=%s\\n" "$*" "${APPIMAGE_EXTRACT_AND_RUN-}"\n')
  await chmod(join(directory, appImage), 0o644)
  return directory
}

it('names the archive and folder after the AppImage and lists a fixed layout', () => {
  const layout = kylinPortableLayout(appImage)
  expect(layout).toMatchObject({
    archive: `${appImage}.tar.gz`, folder: 'deepseek-harness-0.2.1-rc.5-kylin.3-arm64', version: '0.2.1-rc.5-kylin.3', arch: 'arm64',
  })
  expect(layout.entries.map(entry => entry.path.slice(layout.folder.length))).toEqual([
    '', '/.launcher', '/.launcher/deepseek-harness.png', '/.launcher/launch.sh', '/DeepSeek Harness.desktop', '/README.txt', `/${appImage}`,
  ])
})

it.each(['deepseek-harness_0.2.1_arm64.deb', '../deepseek-harness-0.2.1-x86_64.AppImage', 'deepseek-harness-0.2.1-amd64.AppImage'])
('rejects %j as a portable AppImage name', (name) => {
  expect(() => kylinPortableLayout(name)).toThrow(/unsupported AppImage name/u)
})

it.skipIf(process.platform === 'win32')('writes the same archive bytes for the same AppImage and timestamp', async () => {
  const directory = await artifacts()
  const archive = await createKylinPortableArchive(directory, appImage, mtime)
  const first = await readFile(join(directory, archive))
  await createKylinPortableArchive(directory, appImage, mtime)
  expect((await readFile(join(directory, archive))).equals(first)).toBe(true)
  await expect(verifyKylinPortableArchive(directory, appImage)).resolves.toBeUndefined()
})

it.skipIf(process.platform === 'win32')('rejects an archive whose AppImage differs from the final AppImage', async () => {
  const directory = await artifacts()
  await createKylinPortableArchive(directory, appImage, mtime)
  await writeFile(join(directory, appImage), '#!/bin/sh\nexit 0\n')
  await expect(verifyKylinPortableArchive(directory, appImage)).rejects.toThrow(/final AppImage bytes/u)
})

it('rejects an archive with entries outside the portable layout', async () => {
  const directory = await artifacts()
  const { archive, folder } = kylinPortableLayout(appImage)
  await mkdir(join(directory, folder))
  await writeFile(join(directory, folder, 'extra.txt'), 'extra\n')
  await create({ file: join(directory, archive), cwd: directory, gzip: true, portable: true }, [folder])
  await expect(verifyKylinPortableArchive(directory, appImage)).rejects.toThrow(/entries do not match/u)
})

it.skipIf(process.platform === 'win32')('starts the AppImage through the extracted launcher and points the shortcut at the installed icon', async () => {
  const directory = await artifacts()
  await createKylinPortableArchive(directory, appImage, mtime)
  await expect(smokeKylinPortableArchive(directory, appImage, ['--appimage-version', 'two words']))
    .resolves.toMatch(/^args=--appimage-version two words extract=(1)?\n$/u)
})
