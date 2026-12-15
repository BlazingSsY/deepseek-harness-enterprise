/** Portable Kylin archive layout, reproducibility, verification, and launcher start. */
import { spawnSync } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { create } from 'tar'
import { expect, it, onTestFinished } from 'vitest'
import {
  createKylinPortableArchive, kylinPortableLayout, smokeKylinPortableArchive, validateKylinPortableDesktopEntry, verifyKylinPortableArchive,
} from './kylin-portable.mjs'

const appImage = 'jz-harness-0.2.1-rc.5-kylin.3-arm64.AppImage'
const mtime = new Date('2026-11-23T14:19:44Z')
const shortcutTemplate = () => readFile(new URL('../apps/desktop/scripts/portable/entry.desktop', import.meta.url), 'utf8')
const hasGio = process.platform === 'win32'
  ? false
  : spawnSync('gio', ['launch', '--help'], { encoding: 'utf8' }).status === 0

function unescapeDesktopKeyValue(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '\\' || i + 1 >= raw.length) {
      out += raw[i]
      continue
    }
    const next = raw[++i]
    switch (next) {
      case 's': out += ' '; break
      case 'n': out += '\n'; break
      case 't': out += '\t'; break
      case 'r': out += '\r'; break
      case '\\': out += '\\'; break
      default: throw new Error(`Invalid desktop key escape sequence: \\${next}`)
    }
  }
  return out
}

function expandDesktopExec(desktopText: string, location: string): string[] {
  const execLine = desktopText.split('\n').find(line => line.startsWith('Exec='))
  if (execLine === undefined) throw new Error('Missing Exec line')
  const keyValue = unescapeDesktopKeyValue(execLine.slice('Exec='.length))
  const tokens: string[] = []
  let current = ''
  let inQuotes = false
  let hasToken = false
  for (let i = 0; i < keyValue.length; i++) {
    const ch = keyValue[i]
    if (inQuotes) {
      if (ch === '"') {
        inQuotes = false
      } else if (ch === '\\' && i + 1 < keyValue.length) {
        const next = keyValue[++i]
        if (next === '"' || next === '`' || next === '$' || next === '\\') {
          current += next
        } else {
          throw new Error(`Invalid Exec quoted escape sequence: \\${next}`)
        }
      } else {
        current += ch
      }
      continue
    }
    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
      hasToken = true
      continue
    }
    hasToken = true
    current += ch
  }
  if (inQuotes) throw new Error('Unterminated double quote in Exec')
  if (hasToken) tokens.push(current)

  const expanded: string[] = []
  for (const token of tokens) {
    if (token === '%k') {
      expanded.push(location)
      continue
    }
    let out = ''
    for (let i = 0; i < token.length; i++) {
      if (token[i] !== '%') {
        out += token[i]
        continue
      }
      const next = token[++i]
      if (next === '%') {
        out += '%'
      } else if (next === 'k') {
        out += location
      } else {
        throw new Error(`Unsupported field code: %${next ?? ''}`)
      }
    }
    expanded.push(out)
  }
  return expanded
}

function toFileUri(filePath: string, host = ''): string {
  const encoded = filePath.split('/').map(segment => encodeURIComponent(segment)).join('/')
  return `file://${host}${encoded}`
}

async function artifacts(): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), 'dsh-portable-spec-'))
  onTestFinished(() => rm(parent, { recursive: true, force: true }))
  const directory = join(parent, 'artifacts & quoted $HOME')
  await mkdir(directory)
  await writeFile(join(directory, appImage), '#!/bin/sh\nprintf "args=%s extract=%s\\n" "$*" "${APPIMAGE_EXTRACT_AND_RUN-}"\n')
  await chmod(join(directory, appImage), 0o644)
  return directory
}

async function brokenArchive(shortcut: string | Buffer): Promise<string> {
  const directory = await artifacts()
  const { archive, folder, entries } = kylinPortableLayout(appImage)
  const root = join(directory, folder)
  await mkdir(join(root, '.launcher'), { recursive: true })
  await writeFile(join(root, '.launcher/jz-harness.png'), 'icon\n')
  await writeFile(join(root, '.launcher/launch.sh'), '#!/bin/sh\nexit 0\n')
  await writeFile(join(root, 'JZ Harness.desktop'), shortcut)
  await writeFile(join(root, 'README.txt'), 'portable\n')
  await copyFile(join(directory, appImage), join(root, appImage))
  const modes = new Map(entries.map(entry => [entry.path, entry.mode]))
  await create({
    file: join(directory, archive), cwd: directory, gzip: true, portable: true, noDirRecurse: true, strict: true,
    filter(entryPath, stat) {
      const mode = modes.get(entryPath.replace(/\\/gu, '/').replace(/\/$/u, ''))
      if (mode === undefined) return false
      stat.mode = ((stat.mode ?? 0) & ~0o7777) | mode
      return true
    },
  }, entries.map(entry => entry.path))
  return directory
}

it('names the archive and folder after the AppImage and lists a fixed layout', () => {
  const layout = kylinPortableLayout(appImage)
  expect(layout).toMatchObject({
    archive: `${appImage}.tar.gz`, folder: 'jz-harness-0.2.1-rc.5-kylin.3-arm64', version: '0.2.1-rc.5-kylin.3', arch: 'arm64',
  })
  expect(layout.entries.map(entry => entry.path.slice(layout.folder.length))).toEqual([
    '', '/.launcher', '/.launcher/jz-harness.png', '/.launcher/launch.sh', '/JZ Harness.desktop', '/README.txt', `/${appImage}`,
  ])
})

it.each(['jz-harness_0.2.1_arm64.deb', '../jz-harness-0.2.1-x86_64.AppImage', 'jz-harness-0.2.1-amd64.AppImage'])
('rejects %j as a portable AppImage name', (name) => {
  expect(() => kylinPortableLayout(name)).toThrow(/unsupported AppImage name/u)
})

it('accepts the controlled shortcut template', async () => {
  const shortcut = await shortcutTemplate()
  expect(() => validateKylinPortableDesktopEntry(shortcut)).not.toThrow()
})

it('rejects a shortcut whose Exec is single-quoted, which GLib truncates', async () => {
  const shortcut = (await shortcutTemplate()).replace(/^Exec=.*$/mu, "Exec=sh -c 'exec sh ./.launcher/launch.sh' jz-harness %k")
  expect(() => validateKylinPortableDesktopEntry(shortcut)).toThrow(/single quotes/u)
})

it('rejects a shortcut whose Exec contains an illegal field code', async () => {
  const shortcut = (await shortcutTemplate()).replace(/^Exec=.*$/mu, 'Exec=sh -c "exec sh ./.launcher/launch.sh" jz-harness %k %b')
  expect(() => validateKylinPortableDesktopEntry(shortcut)).toThrow(/illegal field code/u)
})

it('rejects a shortcut whose Exec contains %s or %/ without escaping', async () => {
  const template = await shortcutTemplate()
  expect(() => validateKylinPortableDesktopEntry(
    template.replace(/^Exec=.*$/mu, 'Exec=sh -c "printf %s \\$1" jz-harness %k'),
  )).toThrow(/illegal field code/u)
  expect(() => validateKylinPortableDesktopEntry(
    template.replace(/^Exec=.*$/mu, 'Exec=sh -c "echo %/" jz-harness %k'),
  )).toThrow(/illegal field code/u)
})

it('accepts escaped literal %% sequences alongside %k in Exec', async () => {
  const shortcut = (await shortcutTemplate()).replace(
    /^Exec=.*$/mu,
    'Exec=sh -c "printf %%b \\"\\\\\\\\0\\$(printf %%03o 0x41)\\"" jz-harness %k',
  )
  expect(() => validateKylinPortableDesktopEntry(shortcut)).not.toThrow()
})

it('rejects a shortcut whose Exec only has escaped %%k instead of %k', async () => {
  const shortcut = (await shortcutTemplate()).replace(/^Exec=.*$/mu, 'Exec=sh -c "echo %%k" jz-harness')
  expect(() => validateKylinPortableDesktopEntry(shortcut)).toThrow(/must pass %k/u)
})

it('decodes the controlled shortcut Exec strictly per Desktop Entry Specification', async () => {
  const shortcut = await shortcutTemplate()
  const location = 'file:///tmp/%E6%9C%BA%E8%BD%BD%20with%20space/JZ%20Harness.desktop'
  const argv = expandDesktopExec(shortcut, location)
  expect(argv.slice(0, 2)).toEqual(['sh', '-c'])
  expect(argv.slice(3)).toEqual(['jz-harness', location])
  expect(argv[2]).toContain('printf %b "\\\\0$(printf %03o "0x$h")"')
  expect(argv[2]).toContain('file://localhost/*')
})

it('rejects a shortcut whose Exec does not pass %k to the launcher', async () => {
  const shortcut = (await shortcutTemplate()).replace(/%k/u, '')
  expect(() => validateKylinPortableDesktopEntry(shortcut)).toThrow(/must pass %k/u)
})

it('rejects a shortcut with a relative Icon value that contains a slash', async () => {
  const shortcut = (await shortcutTemplate()).replace(/^Icon=.*$/mu, 'Icon=.launcher/jz-harness.png')
  expect(() => validateKylinPortableDesktopEntry(shortcut)).toThrow(/icon name or an absolute path/u)
})

it('rejects a shortcut whose Icon is not the name the launcher installs', async () => {
  const shortcut = (await shortcutTemplate()).replace(/^Icon=.*$/mu, 'Icon=some-other-icon')
  expect(() => validateKylinPortableDesktopEntry(shortcut)).toThrow(/the name the launcher installs/u)
})

it('rejects a shortcut with CRLF line endings', async () => {
  const shortcut = (await shortcutTemplate()).replaceAll('\n', '\r\n')
  expect(() => validateKylinPortableDesktopEntry(shortcut)).toThrow(/LF line endings/u)
})

it('rejects an archive whose shortcut is not valid UTF-8', async () => {
  const shortcut = Buffer.concat([Buffer.from('[Desktop Entry]\nExec=sh -c \"exec sh ./.launcher/launch.sh\" jz-harness %k\nIcon=jz-harness-portable\n', 'utf8'), Buffer.from([0xff, 0xfe])])
  const directory = await brokenArchive(shortcut)
  await expect(verifyKylinPortableArchive(directory, appImage)).rejects.toThrow(/not valid UTF-8/u)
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

it('rejects an archive whose shortcut Exec is single-quoted', async () => {
  const shortcut = (await shortcutTemplate()).replace(/^Exec=.*$/mu, "Exec=sh -c 'exec sh ./.launcher/launch.sh' jz-harness %k")
  const directory = await brokenArchive(shortcut)
  await expect(verifyKylinPortableArchive(directory, appImage)).rejects.toThrow(/single quotes/u)
})

it('rejects an archive whose shortcut Icon is a relative path with a slash', async () => {
  const shortcut = (await shortcutTemplate()).replace(/^Icon=.*$/mu, 'Icon=.launcher/jz-harness.png')
  const directory = await brokenArchive(shortcut)
  await expect(verifyKylinPortableArchive(directory, appImage)).rejects.toThrow(/icon name or an absolute path/u)
})

it.skipIf(process.platform === 'win32')('starts the AppImage through the extracted launcher and points the shortcut at the installed icon', async () => {
  const directory = await artifacts()
  await createKylinPortableArchive(directory, appImage, mtime)
  await expect(smokeKylinPortableArchive(directory, appImage, ['--appimage-version', 'two words']))
    .resolves.toMatch(/^args=--appimage-version two words extract=(1)?\n$/u)
})

it.skipIf(process.platform === 'win32')('fails the smoke check when the AppImage cannot start, with the reason in the log', async () => {
  const directory = await artifacts()
  await writeFile(join(directory, appImage), '#!/bin/sh\nprintf "boom\\n" >&2\nexit 1\n')
  await chmod(join(directory, appImage), 0o644)
  await createKylinPortableArchive(directory, appImage, mtime)
  const failure = await smokeKylinPortableArchive(directory, appImage, []).then(
    () => { throw new Error('expected the launcher to fail') },
    error => error as Error,
  )
  expect(failure.message).toMatch(/launcher failed/u)
  expect(failure.message).toMatch(/boom|日志/u)
})

it.skipIf(process.platform === 'win32' || !hasGio)('launches the shortcut through the GLib GDesktopAppInfo path from a folder with Chinese and spaces', async () => {
  const directory = await artifacts()
  await createKylinPortableArchive(directory, appImage, mtime)
  const extract = await mkdtemp(join(tmpdir(), 'dsh-portable-gio-'))
  onTestFinished(() => rm(extract, { recursive: true, force: true }))
  const { folder } = kylinPortableLayout(appImage)
  const parent = join(extract, '解压目录 with 空格')
  await mkdir(parent)
  const untar = spawnSync('tar', ['-xzf', join(directory, `${appImage}.tar.gz`), '-C', parent], { encoding: 'utf8' })
  expect(untar.status).toBe(0)
  const root = join(parent, folder)
  const data = join(extract, 'data')
  const state = join(extract, 'state')
  // gio launch builds the app info from the key file, so %k is unavailable:
  // the Exec fallback must locate the launcher relative to the working directory.
  const launched = spawnSync('gio', ['launch', join(root, 'JZ Harness.desktop')], {
    cwd: root, encoding: 'utf8', env: { ...process.env, XDG_DATA_HOME: data, XDG_STATE_HOME: state },
  })
  expect(launched.error).toBeUndefined()
  expect(launched.status).toBe(0)
  const log = join(state, 'jz-harness', 'last-run.log')
  let text = ''
  for (let attempt = 0; attempt < 50 && text === ''; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100))
    text = await readFile(log, 'utf8').catch(() => '')
  }
  expect(text).toMatch(/^args=.* extract=(1)?\n$/u)
  expect((await stat(join(data, 'icons/hicolor/256x256/apps/jz-harness-portable.png'))).isFile()).toBe(true)
})

it.skipIf(process.platform === 'win32').each([
  { label: 'file:// URI', host: '' },
  { label: 'file://localhost URI', host: 'localhost' },
])('launches through decoded Desktop Entry Exec when %k is a percent-encoded $label with Chinese and spaces', async ({ host }) => {
  const directory = await artifacts()
  await createKylinPortableArchive(directory, appImage, mtime)
  const extract = await mkdtemp(join(tmpdir(), 'dsh-portable-uri-'))
  onTestFinished(() => rm(extract, { recursive: true, force: true }))
  const { folder } = kylinPortableLayout(appImage)
  const parent = join(extract, '机载 解压目录 with 空格')
  await mkdir(parent)
  const untar = spawnSync('tar', ['-xzf', join(directory, `${appImage}.tar.gz`), '-C', parent], { encoding: 'utf8' })
  expect(untar.status).toBe(0)
  const root = join(parent, folder)
  const desktopPath = join(root, 'JZ Harness.desktop')
  const desktopText = await readFile(desktopPath, 'utf8')
  const uri = toFileUri(desktopPath, host)
  expect(uri).toContain('%E6%9C%BA%E8%BD%BD')
  expect(uri).toContain('%20')
  const argv = expandDesktopExec(desktopText, uri)
  const [command, ...args] = argv
  expect(command).toBeDefined()
  if (!command) throw new Error('expected non-empty Exec argv')
  const data = join(extract, 'data')
  const state = join(extract, 'state')
  const launched = spawnSync(command, args, {
    cwd: tmpdir(), encoding: 'utf8', env: { ...process.env, XDG_DATA_HOME: data, XDG_STATE_HOME: state },
  })
  expect(launched.error).toBeUndefined()
  expect(launched.status).toBe(0)
  const log = join(state, 'jz-harness', 'last-run.log')
  const text = await readFile(log, 'utf8')
  expect(text).toMatch(/^args= extract=(1)?\n$/u)
  expect((await stat(join(data, 'icons/hicolor/256x256/apps/jz-harness-portable.png'))).isFile()).toBe(true)
  const updatedEntry = await readFile(desktopPath, 'utf8')
  expect(updatedEntry.split('\n')).toContain(`Icon=${join(data, 'icons/hicolor/256x256/apps/jz-harness-portable.png')}`)
})
