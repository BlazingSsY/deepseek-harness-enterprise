/** Portable Kylin archive layout, reproducibility, verification, and launcher start. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, normalize } from 'node:path'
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

function isUsableShell(path: string): boolean {
  if (!existsSync(path)) return false
  const result = spawnSync(path, ['-c', 'exit 0'], { encoding: 'utf8' })
  return result.error === undefined && result.status === 0
}

function resolvePosixShell(): string | undefined {
  const direct = spawnSync('sh', ['-c', 'exit 0'], { encoding: 'utf8' })
  if (direct.error === undefined && direct.status === 0) return 'sh'
  if (process.platform !== 'win32') return undefined
  const candidates: string[] = []
  const addAncestors = (start: string): void => {
    let directory = start
    for (let depth = 0; depth < 6; depth += 1) {
      candidates.push(join(directory, 'usr', 'bin', 'sh.exe'))
      const parent = dirname(directory)
      if (parent === directory) break
      directory = parent
    }
  }
  const execPath = spawnSync('git', ['--exec-path'], { encoding: 'utf8' })
  if (execPath.error === undefined && execPath.status === 0) {
    const value = execPath.stdout.trim()
    if (value !== '') addAncestors(dirname(value))
  }
  const whereGit = spawnSync('where', ['git'], { encoding: 'utf8' })
  if (whereGit.error === undefined && whereGit.status === 0) {
    for (const line of whereGit.stdout.split(/\r?\n/u)) {
      const gitPath = line.trim()
      if (gitPath === '') continue
      candidates.push(join(dirname(gitPath), '..', 'usr', 'bin', 'sh.exe'))
      addAncestors(dirname(gitPath))
    }
  }
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
  const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const localAppData = process.env.LOCALAPPDATA
  candidates.push(
    join(programFiles, 'Git', 'usr', 'bin', 'sh.exe'),
    join(programFilesX86, 'Git', 'usr', 'bin', 'sh.exe'),
    'C:\\Git\\usr\\bin\\sh.exe',
  )
  if (localAppData !== undefined) candidates.push(join(localAppData, 'Programs', 'Git', 'usr', 'bin', 'sh.exe'))
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    if (isUsableShell(candidate)) return candidate
  }
  return undefined
}

const shPath = resolvePosixShell()
const hasSh = shPath !== undefined
const shBinDir = shPath !== undefined && shPath !== 'sh' ? dirname(shPath) : undefined

function withInjectedShellPath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (shBinDir === undefined) return env
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  const existing = env[pathKey] ?? ''
  return { ...env, [pathKey]: existing === '' ? shBinDir : `${shBinDir}${delimiter}${existing}` }
}

function unescapeDesktopKeyValue(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '\\' || i + 1 >= raw.length) {
      out += raw.charAt(i)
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

function expandDesktopExec(desktopText: string, location: string, urls: readonly string[] = []): string[] {
  const execLine = desktopText.split('\n').find(line => line.startsWith('Exec='))
  if (execLine === undefined) throw new Error('Missing Exec line')
  const keyValue = unescapeDesktopKeyValue(execLine.slice('Exec='.length))
  const tokens: string[] = []
  let current = ''
  let inQuotes = false
  let hasToken = false
  for (let i = 0; i < keyValue.length; i++) {
    const ch = keyValue.charAt(i)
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
    if (token === '%U' || token === '%u' || token === '%F' || token === '%f') {
      expanded.push(...urls)
      continue
    }
    let out = ''
    for (let i = 0; i < token.length; i++) {
      if (token[i] !== '%') {
        out += token.charAt(i)
        continue
      }
      const next = token[++i]
      if (next === '%') {
        out += '%'
      } else if (next === 'k') {
        out += location
      } else if (next === 'U' || next === 'u' || next === 'F' || next === 'f') {
        out += urls.join(' ')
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

it.each([
  ['jz-harness-0.1.2-kylin-x86_64.AppImage', 'jz-harness-0.1.2-kylin-x86_64', '0.1.2-kylin', 'x86_64'],
  ['jz-harness-0.1.2-kylin-arm64.AppImage', 'jz-harness-0.1.2-kylin-arm64', '0.1.2-kylin', 'arm64'],
])('names fixed -kylin portable layout for %s', (fixedAppImage, folder, version, arch) => {
  const layout = kylinPortableLayout(fixedAppImage)
  expect(layout).toMatchObject({
    archive: `${fixedAppImage}.tar.gz`, folder, version, arch,
  })
  expect(layout.entries.map(entry => entry.path.slice(layout.folder.length))).toEqual([
    '', '/.launcher', '/.launcher/jz-harness.png', '/.launcher/launch.sh', '/JZ Harness.desktop', '/README.txt', `/${fixedAppImage}`,
  ])
})

it.each(['jz-harness_0.2.1_arm64.deb', '../jz-harness-0.2.1-x86_64.AppImage', 'jz-harness-0.2.1-amd64.AppImage'])
('rejects %j as a portable AppImage name', (name) => {
  expect(() => kylinPortableLayout(name)).toThrow(/unsupported AppImage name/u)
})

it('accepts the controlled shortcut template', async () => {
  const shortcut = await shortcutTemplate()
  expect(() => { validateKylinPortableDesktopEntry(shortcut) }).not.toThrow()
})

it('rejects a shortcut whose Exec is single-quoted, which GLib truncates', async () => {
  const shortcut = (await shortcutTemplate()).replace(/^Exec=.*$/mu, "Exec=sh -c 'exec sh ./.launcher/launch.sh' jz-harness %k")
  expect(() => { validateKylinPortableDesktopEntry(shortcut) }).toThrow(/single quotes/u)
})

it('rejects a shortcut whose Exec contains an illegal field code', async () => {
  const shortcut = (await shortcutTemplate()).replace(/^Exec=.*$/mu, 'Exec=sh -c "exec sh ./.launcher/launch.sh" jz-harness %k %b')
  expect(() => { validateKylinPortableDesktopEntry(shortcut) }).toThrow(/illegal field code/u)
})

it('rejects a shortcut whose Exec contains %s or %/ without escaping', async () => {
  const template = await shortcutTemplate()
  expect(() => { validateKylinPortableDesktopEntry(
    template.replace(/^Exec=.*$/mu, 'Exec=sh -c "printf %s \\$1" jz-harness %k'),
  ) }).toThrow(/illegal field code/u)
  expect(() => { validateKylinPortableDesktopEntry(
    template.replace(/^Exec=.*$/mu, 'Exec=sh -c "echo %/" jz-harness %k'),
  ) }).toThrow(/illegal field code/u)
})

it('accepts escaped literal %% sequences alongside %k in Exec', async () => {
  const shortcut = (await shortcutTemplate()).replace(
    /^Exec=.*$/mu,
    'Exec=sh -c "printf %%b \\"\\\\\\\\0\\$(printf %%03o 0x41)\\"" jz-harness %k',
  )
  expect(() => { validateKylinPortableDesktopEntry(shortcut) }).not.toThrow()
})

it('rejects a shortcut whose Exec only has escaped %%k instead of %k', async () => {
  const shortcut = (await shortcutTemplate()).replace(/^Exec=.*$/mu, 'Exec=sh -c "echo %%k" jz-harness')
  expect(() => { validateKylinPortableDesktopEntry(shortcut) }).toThrow(/must pass %k/u)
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
  expect(() => { validateKylinPortableDesktopEntry(shortcut) }).toThrow(/must pass %k/u)
})

it('rejects a shortcut with a relative Icon value that contains a slash', async () => {
  const shortcut = (await shortcutTemplate()).replace(/^Icon=.*$/mu, 'Icon=.launcher/jz-harness.png')
  expect(() => { validateKylinPortableDesktopEntry(shortcut) }).toThrow(/icon name or an absolute path/u)
})

it('rejects a shortcut whose Icon is not the name the launcher installs', async () => {
  const shortcut = (await shortcutTemplate()).replace(/^Icon=.*$/mu, 'Icon=some-other-icon')
  expect(() => { validateKylinPortableDesktopEntry(shortcut) }).toThrow(/the name the launcher installs/u)
})

it('rejects a shortcut with CRLF line endings', async () => {
  const shortcut = (await shortcutTemplate()).replaceAll('\n', '\r\n')
  expect(() => { validateKylinPortableDesktopEntry(shortcut) }).toThrow(/LF line endings/u)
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
    (error: unknown) => error as Error,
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

// Reference escaping copied from apps/desktop/src/appimage-shortcut.ts so the
// portable launcher output can be checked byte-for-byte.
function desktopValue(value: string): string {
  return value.replace(/\\/gu, '\\\\').replace(/\n/gu, '\\n').replace(/\r/gu, '\\r').replace(/\t/gu, '\\t')
}

function desktopExec(path: string): string {
  return '/usr/bin/env -- ' + desktopValue(`"${path.replace(/%/gu, '%%').replace(/[\\"`$]/gu, '\\$&')}"`) + ' %U'
}

function desktopLine(desktopText: string, key: string): string {
  const line = desktopText.split('\n').find(line => line.startsWith(`${key}=`))
  if (line === undefined) throw new Error(`Missing ${key}= line`)
  return line.slice(key.length + 1)
}

function shellRealPath(path: string): string {
  const result = spawnSync(shPath ?? 'sh', ['-c', 'CDPATH= cd -- "$1" && pwd -P', 'sh', path], {
    encoding: 'utf8', env: withInjectedShellPath({ ...process.env }),
  })
  if (result.status !== 0) throw new Error(`Could not resolve ${path}: ${result.stderr}`)
  return result.stdout.replace(/\r?\n$/u, '')
}

function expectedMenuExec(root: string): string {
  return desktopExec(`${shellRealPath(root)}/.launcher/launch.sh`)
}

interface PortableFixture {
  readonly parent: string
  readonly root: string
  readonly dataHome: string
  readonly stateHome: string
  readonly marker: string
  readonly appImageName: string
  readonly launcherPath: string
  readonly menuEntry: string
  readonly log: string
}

async function portableFolder(options: { name?: string; appImageName?: string } = {}): Promise<PortableFixture> {
  const appImageName = options.appImageName ?? appImage
  const parent = await mkdtemp(join(tmpdir(), 'dsh-portable-menu-'))
  onTestFinished(() => rm(parent, { recursive: true, force: true }))
  const root = join(parent, options.name ?? 'JZ Harness portable')
  await mkdir(join(root, '.launcher'), { recursive: true })
  const launcher = await readFile(new URL('../apps/desktop/scripts/portable/launch.sh', import.meta.url), 'utf8')
  await writeFile(join(root, '.launcher/launch.sh'), launcher.replaceAll('@APPIMAGE@', appImageName))
  await writeFile(join(root, '.launcher/jz-harness.png'), 'icon\n')
  await writeFile(join(root, 'JZ Harness.desktop'), await shortcutTemplate())
  await writeFile(join(root, 'README.txt'), 'portable\n')
  await writeFile(join(root, appImageName), [
    '#!/bin/sh',
    'printf \'args=%s extract=%s\\n\' "$*" "${APPIMAGE_EXTRACT_AND_RUN-}"',
    'if [ -n "${DSH_TEST_MARKER-}" ]; then printf \'%s\\n\' "$*" > "$DSH_TEST_MARKER"; fi',
    '',
  ].join('\n'))
  await chmod(join(root, appImageName), 0o755)
  await chmod(join(root, '.launcher/launch.sh'), 0o755)
  const dataHome = join(parent, 'data home')
  const stateHome = join(parent, 'state home')
  const marker = join(parent, 'started.txt')
  return {
    parent, root, dataHome, stateHome, marker, appImageName,
    launcherPath: join(root, '.launcher/launch.sh'),
    menuEntry: join(dataHome, 'applications/jz-harness-appimage.desktop'),
    log: join(stateHome, 'jz-harness/last-run.log'),
  }
}

function portableEnv(fixture: PortableFixture, overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const merged: Record<string, string | undefined> = {
    ...process.env, XDG_DATA_HOME: fixture.dataHome, XDG_STATE_HOME: fixture.stateHome,
    DSH_TEST_MARKER: fixture.marker, ...overrides,
  }
  const entries = Object.entries(merged).filter(([, value]) => value !== undefined)
  return withInjectedShellPath(Object.fromEntries(entries))
}

function runPortable(fixture: PortableFixture, args: readonly string[] = [], env: Record<string, string | undefined> = {}) {
  return spawnSync(shPath ?? 'sh', [fixture.launcherPath, ...args], { encoding: 'utf8', env: portableEnv(fixture, env) })
}

function runExec(argv: readonly string[], fixture: PortableFixture, env: Record<string, string | undefined> = {}) {
  const [command, ...args] = argv
  if (command === undefined) throw new Error('Missing Exec command')
  if (process.platform === 'win32') {
    return spawnSync(shPath ?? 'sh', ['-c', 'exec "$@"', 'sh', command, ...args], {
      encoding: 'utf8', env: portableEnv(fixture, env),
    })
  }
  return spawnSync(command, args, { encoding: 'utf8', env: portableEnv(fixture, env) })
}

async function waitForFileText(path: string): Promise<string> {
  let text = ''
  for (let attempt = 0; attempt < 50; attempt++) {
    text = await readFile(path, 'utf8').catch(() => '')
    if (text !== '') return text
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for ${path}`)
}

it.skipIf(!hasSh)('registers a user menu entry on first launcher start and runs its parsed Exec with no args and dsh URLs', async () => {
  const fixture = await portableFolder()
  const launched = runPortable(fixture)
  expect(launched.error).toBeUndefined()
  expect(launched.status).toBe(0)
  expect(launched.stderr).toBe('')

  const menuText = await readFile(fixture.menuEntry, 'utf8')
  expect(menuText).not.toContain('\r')
  expect(menuText.endsWith('\n')).toBe(true)
  const lines = menuText.split('\n')
  for (const line of [
    '[Desktop Entry]', 'Type=Application', 'Version=1.0', 'Name=JZ Harness',
    'Name[zh_CN]=机载Harness办公助手', 'Terminal=false', 'Categories=Development;',
    'StartupWMClass=jz-harness-appimage', 'MimeType=x-scheme-handler/dsh;',
    'X-DeepSeek-Harness-AppImage=true',
  ]) expect(lines).toContain(line)

  const execLine = desktopLine(menuText, 'Exec')
  expect(execLine).toBe(expectedMenuExec(fixture.root))
  expect(execLine.startsWith('/usr/bin/env -- "')).toBe(true)
  expect(execLine.endsWith('" %U')).toBe(true)
  const iconPath = unescapeDesktopKeyValue(desktopLine(menuText, 'Icon'))
  expect(isAbsolute(iconPath)).toBe(true)
  expect(normalize(iconPath)).toBe(normalize(join(fixture.dataHome, 'icons/hicolor/256x256/apps/jz-harness-portable.png')))
  expect((await stat(iconPath)).isFile()).toBe(true)

  const before = runExec(expandDesktopExec(menuText, ''), fixture)
  expect(before.error).toBeUndefined()
  expect(before.status).toBe(0)
  expect(before.stderr).toBe('')
  expect((await waitForFileText(fixture.marker)).trim()).toBe('')

  await rm(fixture.marker, { force: true })
  const withUrl = runExec(expandDesktopExec(menuText, '', ['dsh://open']), fixture)
  expect(withUrl.error).toBeUndefined()
  expect(withUrl.status).toBe(0)
  expect(withUrl.stderr).toBe('')
  expect((await waitForFileText(fixture.marker)).trim()).toBe('dsh://open')
  expect(await waitForFileText(fixture.log)).toMatch(/^args=dsh:\/\/open extract=(1)?\n$/u)
  expect(await readdir(join(fixture.dataHome, 'applications'))).toEqual(['jz-harness-appimage.desktop'])
}, 30_000)

it.skipIf(!hasSh)('escapes special characters in the portable folder path and still runs the menu Exec', async () => {
  const fixture = await portableFolder({ name: '中航 空格 $cash `tick` %pct 百分号' })
  const launched = runPortable(fixture)
  expect(launched.error).toBeUndefined()
  expect(launched.status).toBe(0)
  expect(launched.stderr).toBe('')

  const menuText = await readFile(fixture.menuEntry, 'utf8')
  const execLine = desktopLine(menuText, 'Exec')
  expect(execLine).toBe(expectedMenuExec(fixture.root))
  expect(execLine).toContain('\\\\$cash')
  expect(execLine).toContain('\\\\`tick\\\\`')
  expect(execLine).toContain('%%pct')

  await rm(fixture.marker, { force: true })
  const launchedByMenu = runExec(expandDesktopExec(menuText, '', ['dsh://open']), fixture)
  expect(launchedByMenu.error).toBeUndefined()
  expect(launchedByMenu.status).toBe(0)
  expect(launchedByMenu.stderr).toBe('')
  expect((await waitForFileText(fixture.marker)).trim()).toBe('dsh://open')
}, 30_000)

it.skipIf(process.platform === 'win32' || !hasSh)('escapes double quotes in the portable folder path and still runs the menu Exec', async () => {
  const fixture = await portableFolder({ name: '中航 空格 $cash `tick` "quote" 100%' })
  const launched = runPortable(fixture)
  expect(launched.status).toBe(0)
  expect(launched.stderr).toBe('')

  const menuText = await readFile(fixture.menuEntry, 'utf8')
  const execLine = desktopLine(menuText, 'Exec')
  expect(execLine).toBe(expectedMenuExec(fixture.root))
  expect(execLine).toContain('\\\\"quote\\\\"')

  await rm(fixture.marker, { force: true })
  const launchedByMenu = runExec(expandDesktopExec(menuText, ''), fixture)
  expect(launchedByMenu.status).toBe(0)
  expect(launchedByMenu.stderr).toBe('')
  expect((await waitForFileText(fixture.marker)).trim()).toBe('')
}, 30_000)

it.skipIf(!hasSh)('updates the menu entry Exec after the portable folder is moved', async () => {
  const fixture = await portableFolder({ name: 'portable-old' })
  const first = runPortable(fixture)
  expect(first.status).toBe(0)
  const oldText = await readFile(fixture.menuEntry, 'utf8')
  expect(desktopLine(oldText, 'Exec')).toContain('portable-old')

  const movedRoot = join(fixture.parent, 'portable-new')
  await rename(fixture.root, movedRoot)
  const moved: PortableFixture = { ...fixture, root: movedRoot, launcherPath: join(movedRoot, '.launcher/launch.sh') }
  await rm(fixture.marker, { force: true })
  const second = runPortable(moved, ['dsh://open'])
  expect(second.status).toBe(0)

  const newText = await readFile(fixture.menuEntry, 'utf8')
  const newExec = desktopLine(newText, 'Exec')
  expect(newExec).toBe(expectedMenuExec(movedRoot))
  expect(newExec).toContain('portable-new')
  expect(newExec).not.toContain('portable-old')
  expect(await readdir(join(fixture.dataHome, 'applications'))).toEqual(['jz-harness-appimage.desktop'])
  expect((await waitForFileText(fixture.marker)).trim()).toBe('dsh://open')

  await rm(fixture.marker, { force: true })
  const launchedByMenu = runExec(expandDesktopExec(newText, ''), moved)
  expect(launchedByMenu.status).toBe(0)
  expect((await waitForFileText(fixture.marker)).trim()).toBe('')
}, 30_000)

it.skipIf(!hasSh)('starts the client without errors when XDG_DATA_HOME and HOME are unwritable', async () => {
  const fixture = await portableFolder()
  const dataBlocker = join(fixture.parent, 'xdg-data-is-a-file')
  const homeBlocker = join(fixture.parent, 'home-is-a-file')
  await writeFile(dataBlocker, 'not a directory\n')
  await writeFile(homeBlocker, 'not a directory\n')

  const first = runPortable(fixture, ['dsh://open'], { XDG_DATA_HOME: dataBlocker, HOME: homeBlocker })
  expect(first.error).toBeUndefined()
  expect(first.status).toBe(0)
  expect(first.stderr).toBe('')
  expect((await waitForFileText(fixture.marker)).trim()).toBe('dsh://open')
  expect(await readFile(dataBlocker, 'utf8')).toBe('not a directory\n')

  await rm(fixture.marker, { force: true })
  const second = runPortable(fixture, ['fallback'], {
    XDG_DATA_HOME: undefined, XDG_STATE_HOME: undefined, HOME: homeBlocker,
  })
  expect(second.error).toBeUndefined()
  expect(second.status).toBe(0)
  expect(second.stderr).toBe('')
  expect((await waitForFileText(fixture.marker)).trim()).toBe('fallback')
  expect(await readFile(homeBlocker, 'utf8')).toBe('not a directory\n')
}, 30_000)

it.skipIf(!hasSh)('falls back to a temporary log when the state log is read-only and still starts the AppImage', async () => {
  const fixture = await portableFolder()
  const stateDirectory = join(fixture.stateHome, 'jz-harness')
  const stateLog = join(stateDirectory, 'last-run.log')
  await mkdir(stateDirectory, { recursive: true })
  await writeFile(stateLog, 'existing read-only log\n')
  await chmod(stateLog, 0o444)
  onTestFinished(() => chmod(stateLog, 0o666).catch(() => {}))
  const fallbackTmp = join(fixture.parent, 'tmp fallback')
  await mkdir(fallbackTmp)

  const launched = runPortable(fixture, ['dsh://open'], { TMPDIR: fallbackTmp })
  expect(launched.error).toBeUndefined()
  expect(launched.status).toBe(0)
  expect(launched.stderr).toBe('')
  expect(await readFile(stateLog, 'utf8')).toBe('existing read-only log\n')
  expect((await waitForFileText(fixture.marker)).trim()).toBe('dsh://open')

  const fallbackLogs = (await readdir(fallbackTmp)).filter(name => /^jz-harness-.*-last-run\.log$/u.test(name))
  expect(fallbackLogs).toHaveLength(1)
  const fallbackLog = fallbackLogs[0]
  if (fallbackLog === undefined) throw new Error('expected a fallback log file')
  expect(await waitForFileText(join(fallbackTmp, fallbackLog))).toMatch(/^args=dsh:\/\/open extract=(1)?\n$/u)
}, 30_000)

it.skipIf(!hasSh)('does not overwrite an unrelated file occupying the menu entry and still starts the client', async () => {
  const fixture = await portableFolder()
  const applications = join(fixture.dataHome, 'applications')
  await mkdir(applications, { recursive: true })
  const unrelated = '[Desktop Entry]\nName=Unrelated\n'
  await writeFile(fixture.menuEntry, unrelated)
  const launched = runPortable(fixture, ['dsh://open'])
  expect(launched.status).toBe(0)
  expect(launched.stderr).toBe('')
  expect(await readFile(fixture.menuEntry, 'utf8')).toBe(unrelated)
  expect(await readdir(applications)).toEqual(['jz-harness-appimage.desktop'])
  expect((await waitForFileText(fixture.marker)).trim()).toBe('dsh://open')
})

it.skipIf(!hasSh)('does not overwrite a directory occupying the menu entry and still starts the client', async () => {
  const fixture = await portableFolder()
  const applications = join(fixture.dataHome, 'applications')
  await mkdir(applications, { recursive: true })
  await mkdir(fixture.menuEntry)
  await writeFile(join(fixture.menuEntry, 'keep.txt'), 'keep\n')
  const launched = runPortable(fixture)
  expect(launched.status).toBe(0)
  expect(launched.stderr).toBe('')
  expect((await stat(fixture.menuEntry)).isDirectory()).toBe(true)
  expect(await readFile(join(fixture.menuEntry, 'keep.txt'), 'utf8')).toBe('keep\n')
  expect(await readdir(applications)).toEqual(['jz-harness-appimage.desktop'])
  expect((await waitForFileText(fixture.marker)).trim()).toBe('')
})

it.skipIf(process.platform === 'win32' || !hasSh)('does not follow a symlink occupying the menu entry', async () => {
  const fixture = await portableFolder()
  const applications = join(fixture.dataHome, 'applications')
  await mkdir(applications, { recursive: true })
  const target = join(fixture.parent, 'unrelated-entry.desktop')
  const unrelated = '[Desktop Entry]\nName=Unrelated\n'
  await writeFile(target, unrelated)
  await symlink(target, fixture.menuEntry)
  const launched = runPortable(fixture)
  expect(launched.status).toBe(0)
  expect(launched.stderr).toBe('')
  expect((await lstat(fixture.menuEntry)).isSymbolicLink()).toBe(true)
  expect(await readFile(target, 'utf8')).toBe(unrelated)
  expect((await waitForFileText(fixture.marker)).trim()).toBe('')
})

it.skipIf(!hasSh)('removes an owned legacy menu entry and its icons after registering', async () => {
  const fixture = await portableFolder()
  const applications = join(fixture.dataHome, 'applications')
  const iconDirectory = join(fixture.dataHome, 'icons/hicolor/256x256/apps')
  await mkdir(applications, { recursive: true })
  await mkdir(iconDirectory, { recursive: true })
  const legacyEntry = join(applications, 'deepseek-harness-appimage.desktop')
  const legacyIcon = join(iconDirectory, 'deepseek-harness-appimage-0123456789abcdef.png')
  const legacyIconOther = join(iconDirectory, 'deepseek-harness-appimage-fedcba9876543210.png')
  const unrelatedIcon = join(iconDirectory, 'unrelated-icon.png')
  await writeFile(legacyEntry, [
    '[Desktop Entry]', 'Type=Application', 'Version=1.0', 'Name=JZ Harness (AppImage)',
    'Exec=/old/DeepSeek.AppImage %U', `Icon=${legacyIcon}`, 'Terminal=false',
    'Categories=Development;', 'X-DeepSeek-Harness-AppImage=true', '',
  ].join('\n'))
  await writeFile(legacyIcon, 'legacy icon')
  await writeFile(legacyIconOther, 'legacy icon')
  await writeFile(unrelatedIcon, 'unrelated icon')

  const launched = runPortable(fixture)
  expect(launched.status).toBe(0)
  expect(launched.stderr).toBe('')
  expect(await readdir(applications)).toEqual(['jz-harness-appimage.desktop'])
  await expect(stat(legacyEntry)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(legacyIcon)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(legacyIconOther)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(unrelatedIcon, 'utf8')).toBe('unrelated icon')
  expect((await readdir(iconDirectory)).sort()).toEqual(['jz-harness-portable.png', 'unrelated-icon.png'])
  expect((await readFile(fixture.menuEntry, 'utf8')).split('\n')).toContain('X-DeepSeek-Harness-AppImage=true')
})

it.skipIf(!hasSh)('preserves a legacy menu entry without the ownership marker and its icons', async () => {
  const fixture = await portableFolder()
  const applications = join(fixture.dataHome, 'applications')
  const iconDirectory = join(fixture.dataHome, 'icons/hicolor/256x256/apps')
  await mkdir(applications, { recursive: true })
  await mkdir(iconDirectory, { recursive: true })
  const legacyEntry = join(applications, 'deepseek-harness-appimage.desktop')
  const foreignIcon = join(iconDirectory, 'deepseek-harness-appimage-0123456789abcdef.png')
  const unrelated = '[Desktop Entry]\nName=Unrelated\n'
  await writeFile(legacyEntry, unrelated)
  await writeFile(foreignIcon, 'foreign icon')

  const launched = runPortable(fixture)
  expect(launched.status).toBe(0)
  expect(launched.stderr).toBe('')
  expect(await readFile(legacyEntry, 'utf8')).toBe(unrelated)
  expect(await readFile(foreignIcon, 'utf8')).toBe('foreign icon')
  expect((await readdir(applications)).sort()).toEqual(['deepseek-harness-appimage.desktop', 'jz-harness-appimage.desktop'])
})

it.skipIf(!hasSh)('registers the menu entry even when the folder shortcut cannot be updated', async () => {
  const fixture = await portableFolder()
  await rm(join(fixture.root, 'JZ Harness.desktop'), { force: true })
  const launched = runPortable(fixture)
  expect(launched.status).toBe(0)
  expect(launched.stderr).toBe('')
  expect((await readFile(fixture.menuEntry, 'utf8')).split('\n')).toContain('X-DeepSeek-Harness-AppImage=true')
  expect((await waitForFileText(fixture.marker)).trim()).toBe('')
})

it('removes old branding from the portable README and documents automatic menu registration', async () => {
  const readme = await readFile(new URL('../apps/desktop/scripts/portable/README.txt', import.meta.url), 'utf8')
  expect(readme).not.toContain('\r')
  expect(readme).not.toMatch(/DeepSeek|whale|鲸鱼/iu)
  expect(readme).toContain('中航机载图标')
  expect(readme).toContain('自动注册到系统开始菜单')
  expect(readme).toContain('automatically registered in the system')
  expect(readme).not.toContain('创建应用菜单快捷方式')
  expect(readme).not.toContain('Create Application Menu Shortcut')
})

it('ships a 256x256 non-whale portable icon whose SHA-256 matches the Kylin installer repair script', async () => {
  const png = await readFile(new URL('../apps/desktop/scripts/portable/jz-harness.png', import.meta.url))
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  expect(png.length).toBeGreaterThanOrEqual(24)
  expect(png.subarray(0, pngSignature.length).equals(pngSignature)).toBe(true)
  expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR')
  expect(png.readUInt32BE(16)).toBe(256)
  expect(png.readUInt32BE(20)).toBe(256)

  const actualSha256 = createHash('sha256').update(png).digest('hex')
  expect(actualSha256).not.toBe('365f0520216cdf14edf28dd470d24c976fff151e1298ddc41cb8cbcd2b938514')
  expect(actualSha256).not.toBe('b5de135a8c3d68dd366fb6339e8c1099d5281e1a3135d77da4f42f85481da207')
  expect(actualSha256.startsWith('d5309d2f')).toBe(false)

  const script = await readFile(new URL('../apps/desktop/scripts/repair-kylin-installer-icon.sh', import.meta.url), 'utf8')
  expect(script).not.toContain('\r')
  expect(script).not.toMatch(/whale/iu)
  const match = /^expected_sha256=([0-9a-f]{64})$/mu.exec(script)
  expect(match).not.toBeNull()
  expect(match?.[1]).toBe(actualSha256)
})
