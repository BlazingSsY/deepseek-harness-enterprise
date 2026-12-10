import { afterEach, expect, it } from 'vitest'
import { mkdtemp, readdir, readFile, writeFile, mkdir, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { APPIMAGE_DESKTOP_ID, installAppImageShortcut } from '../src/appimage-shortcut.ts'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-appimage-shortcut-'))
  roots.push(root)
  const appImagePath = join(root, 'DeepSeek $test % "whale".AppImage')
  const iconPath = join(root, 'icon.png')
  await writeFile(appImagePath, 'AppImage', { mode: 0o755 })
  await writeFile(iconPath, Buffer.from([137, 80, 78, 71]))
  return { appImagePath, iconPath, dataHome: join(root, 'data home') }
}

it('creates a durable separate menu entry and readable icon without changing the DEB entry', async () => {
  const input = await fixture()
  const applications = join(input.dataHome, 'applications')
  await mkdir(applications, { recursive: true })
  const debEntry = join(applications, 'deepseek-harness.desktop')
  await writeFile(debEntry, 'existing DEB entry')
  const result = await installAppImageShortcut(input)
  expect(result.desktopPath).toBe(join(applications, APPIMAGE_DESKTOP_ID))
  const entry = await readFile(result.desktopPath, 'utf8')
  expect(entry).toContain('Name=JZ_Harness_Assistant\n')
  expect(entry).toContain('StartupWMClass=deepseek-harness-appimage\n')
  expect(entry).toContain('Exec=/usr/bin/env -- "')
  expect(entry).toContain('Icon=' + result.iconPath + '\n')
  expect(entry).not.toContain('/tmp/.mount_')
  expect(entry).toContain('%%')
  expect(entry).toContain('\\\\$test')
  expect(entry).toContain('\\\\"whale\\\\"')
  expect(await readFile(result.iconPath)).toEqual(await readFile(input.iconPath))
  expect(await readFile(debEntry, 'utf8')).toBe('existing DEB entry')
  if (process.platform !== 'win32') expect((await stat(result.iconPath)).mode & 0o777).toBe(0o644)
  await expect(installAppImageShortcut(input)).resolves.toEqual(result)
})

it('updates an owned entry after moving the AppImage', async () => {
  const input = await fixture()
  const first = await installAppImageShortcut(input)
  const moved = join(input.dataHome, 'moved.AppImage')
  await writeFile(moved, 'AppImage', { mode: 0o755 })
  await installAppImageShortcut({ ...input, appImagePath: moved })
  expect(await readFile(first.desktopPath, 'utf8')).toContain(`Exec=/usr/bin/env -- "${moved}" %U\n`)
})

it('preserves an unrelated file occupying the AppImage entry', async () => {
  const input = await fixture()
  const target = join(input.dataHome, 'applications', APPIMAGE_DESKTOP_ID)
  await mkdir(join(input.dataHome, 'applications'), { recursive: true })
  await writeFile(target, '[Desktop Entry]\nName=Unrelated\n')
  await expect(installAppImageShortcut(input)).rejects.toMatchObject({ code: 'entry-conflict' })
  expect(await readFile(target, 'utf8')).toBe('[Desktop Entry]\nName=Unrelated\n')
})

it.skipIf(process.platform === 'win32')('does not follow a symlink at the desktop entry', async () => {
  const input = await fixture()
  const applications = join(input.dataHome, 'applications')
  await mkdir(applications, { recursive: true })
  await symlink(input.appImagePath, join(applications, APPIMAGE_DESKTOP_ID))
  await expect(installAppImageShortcut(input)).rejects.toMatchObject({ code: 'entry-conflict' })
  expect(await readFile(input.appImagePath, 'utf8')).toBe('AppImage')
})

it('does not publish an entry when the icon cannot be read', async () => {
  const input = await fixture()
  await rm(input.iconPath)
  await expect(installAppImageShortcut(input)).rejects.toMatchObject({ code: 'write-failed' })
  await expect(stat(join(input.dataHome, 'applications', APPIMAGE_DESKTOP_ID))).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['relative.AppImage', '/tmp/.mount_dsh/AppRun', '/tmp/test\nName=Other.AppImage'])('rejects a non-durable or invalid launcher path %j', async (appImagePath) => {
  const input = await fixture()
  await expect(installAppImageShortcut({ ...input, appImagePath })).rejects.toMatchObject({ code: 'invalid-path' })
})

it('T28 overwrites an owned legacy DeepSeek Harness AppImage shortcut in place without duplicates', async () => {
  const input = await fixture()
  const applications = join(input.dataHome, 'applications')
  await mkdir(applications, { recursive: true })
  const target = join(applications, APPIMAGE_DESKTOP_ID)
  await writeFile(target, [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=DeepSeek Harness (AppImage)',
    'Exec=/old/DeepSeek.AppImage %U',
    'Icon=/old/icon.png',
    'Terminal=false',
    'Categories=Development;',
    'StartupWMClass=deepseek-harness-appimage',
    'MimeType=x-scheme-handler/dsh;',
    'X-DeepSeek-Harness-AppImage=true',
    '',
  ].join('\n'))

  const result = await installAppImageShortcut(input)
  expect(result.desktopPath).toBe(target)
  expect(await readdir(applications)).toEqual([APPIMAGE_DESKTOP_ID])
  const entry = await readFile(target, 'utf8')
  expect(entry).toContain('Name=JZ_Harness_Assistant\n')
  expect(entry).not.toContain('Name=DeepSeek Harness')
  expect(entry).toContain('StartupWMClass=deepseek-harness-appimage\n')
  expect(entry).toContain('MimeType=x-scheme-handler/dsh;\n')
})

it('T29 keeps a single identical desktop shortcut file across repeated AppImage launches', async () => {
  const input = await fixture()
  const applications = join(input.dataHome, 'applications')
  const first = await installAppImageShortcut(input)
  const firstContents = await readFile(first.desktopPath, 'utf8')
  const second = await installAppImageShortcut(input)
  const secondContents = await readFile(second.desktopPath, 'utf8')

  expect(second).toEqual(first)
  expect(await readdir(applications)).toEqual([APPIMAGE_DESKTOP_ID])
  expect(secondContents).toBe(firstContents)
  expect(secondContents).toContain('Name=JZ_Harness_Assistant\n')
})
