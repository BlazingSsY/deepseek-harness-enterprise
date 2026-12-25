import { afterEach, expect, it } from 'vitest'
import { mkdtemp, readdir, readFile, writeFile, mkdir, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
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

/** Legacy-upgrade fixture with an NTFS-safe AppImage filename (no quoting edge cases). */
async function legacyFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-appimage-legacy-'))
  roots.push(root)
  const appImagePath = join(root, 'legacy-upgrade.AppImage')
  const iconPath = join(root, 'icon.png')
  await writeFile(appImagePath, 'AppImage', { mode: 0o755 })
  await writeFile(iconPath, Buffer.from([137, 80, 78, 71]))
  return { appImagePath, iconPath, dataHome: join(root, 'data home') }
}

it('creates a durable separate menu entry and readable icon without changing the DEB entry', async () => {
  const input = await fixture()
  const applications = join(input.dataHome, 'applications')
  await mkdir(applications, { recursive: true })
  const debEntry = join(applications, 'jz-harness.desktop')
  await writeFile(debEntry, 'existing DEB entry')
  const result = await installAppImageShortcut(input)
  expect(result.desktopPath).toBe(join(applications, APPIMAGE_DESKTOP_ID))
  const entry = await readFile(result.desktopPath, 'utf8')
  expect(entry).toContain('Name=JZ Harness\n')
  expect(entry).toContain('StartupWMClass=jz-harness-appimage\n')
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

it('T28 overwrites an owned legacy JZ Harness AppImage shortcut in place without duplicates', async () => {
  const input = await fixture()
  const applications = join(input.dataHome, 'applications')
  await mkdir(applications, { recursive: true })
  const target = join(applications, APPIMAGE_DESKTOP_ID)
  await writeFile(target, [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=JZ Harness (AppImage)',
    'Exec=/old/DeepSeek.AppImage %U',
    'Icon=/old/icon.png',
    'Terminal=false',
    'Categories=Development;',
    'StartupWMClass=jz-harness-appimage',
    'MimeType=x-scheme-handler/dsh;',
    'X-DeepSeek-Harness-AppImage=true',
    '',
  ].join('\n'))

  const result = await installAppImageShortcut(input)
  expect(result.desktopPath).toBe(target)
  expect(await readdir(applications)).toEqual([APPIMAGE_DESKTOP_ID])
  const entry = await readFile(target, 'utf8')
  expect(entry).toContain('Name=JZ Harness\n')
  expect(entry).not.toContain('Name=DeepSeek Harness')
  expect(entry).toContain('StartupWMClass=jz-harness-appimage\n')
  expect(entry).toContain('MimeType=x-scheme-handler/dsh;\n')
})

it('T30 removes the owned legacy deepseek-harness AppImage entry and its icons on upgrade', async () => {
  const input = await legacyFixture()
  const applications = join(input.dataHome, 'applications')
  const iconDirectory = join(input.dataHome, 'icons', 'hicolor', '256x256', 'apps')
  await mkdir(applications, { recursive: true })
  await mkdir(iconDirectory, { recursive: true })
  const legacyEntry = join(applications, 'deepseek-harness-appimage.desktop')
  const legacyIcon = join(iconDirectory, 'deepseek-harness-appimage-0123456789abcdef.png')
  const legacyIconOther = join(iconDirectory, 'deepseek-harness-appimage-fedcba9876543210.png')
  const unrelatedIcon = join(iconDirectory, 'unrelated-icon.png')
  await writeFile(legacyEntry, [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=JZ Harness (AppImage)',
    'Exec=/old/DeepSeek.AppImage %U',
    `Icon=${legacyIcon}`,
    'Terminal=false',
    'Categories=Development;',
    'StartupWMClass=deepseek-harness-appimage',
    'MimeType=x-scheme-handler/dsh;',
    'X-DeepSeek-Harness-AppImage=true',
    '',
  ].join('\n'))
  await writeFile(legacyIcon, 'legacy icon')
  await writeFile(legacyIconOther, 'legacy icon')
  await writeFile(unrelatedIcon, 'unrelated icon')

  const result = await installAppImageShortcut(input)
  expect((await readdir(applications)).sort()).toEqual([APPIMAGE_DESKTOP_ID])
  await expect(stat(legacyEntry)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await readdir(iconDirectory)).sort()).toEqual([basename(result.iconPath), 'unrelated-icon.png'])
  expect(await readFile(unrelatedIcon, 'utf8')).toBe('unrelated icon')
  expect(await readFile(result.iconPath)).toEqual(await readFile(input.iconPath))
})

it('T31 preserves an unrelated legacy-named entry without the ownership marker', async () => {
  const input = await legacyFixture()
  const applications = join(input.dataHome, 'applications')
  const iconDirectory = join(input.dataHome, 'icons', 'hicolor', '256x256', 'apps')
  await mkdir(applications, { recursive: true })
  await mkdir(iconDirectory, { recursive: true })
  const legacyEntry = join(applications, 'deepseek-harness-appimage.desktop')
  const unrelated = '[Desktop Entry]\nName=Unrelated\n'
  await writeFile(legacyEntry, unrelated)
  const foreignIcon = join(iconDirectory, 'deepseek-harness-appimage-0123456789abcdef.png')
  await writeFile(foreignIcon, 'foreign icon')

  const result = await installAppImageShortcut(input)
  expect(await readFile(legacyEntry, 'utf8')).toBe(unrelated)
  expect(await readFile(foreignIcon, 'utf8')).toBe('foreign icon')
  expect((await readdir(applications)).sort()).toEqual(['deepseek-harness-appimage.desktop', APPIMAGE_DESKTOP_ID].sort())
  expect((await readdir(iconDirectory)).sort()).toEqual([basename(result.iconPath), 'deepseek-harness-appimage-0123456789abcdef.png'].sort())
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
  expect(secondContents).toContain('Name=JZ Harness\n')
})
