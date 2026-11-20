import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { generateAppRunScript } from 'app-builder-lib/out/targets/appimage/appImageUtil.js'
import { resolveLinuxDesktopDistribution } from '../src/linux-distribution.ts'
import { installAppImageShortcut } from '../src/appimage-shortcut.ts'

const roots: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function fixture(marker = 'deepseek-harness-appimage') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-linux-distribution-')))
  roots.push(root)
  const executablePath = join(root, 'deepseek-harness')
  const appRun = join(root, 'AppRun')
  const desktop = join(root, 'deepseek-harness.desktop')
  await writeFile(executablePath, 'binary fixture', { mode: 0o755 })
  await writeFile(appRun, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  await writeFile(desktop, `[Desktop Entry]\nName=DeepSeek Harness\nStartupWMClass=${marker}\n`)
  return { root, executablePath, appRun, desktop }
}

it.skipIf(process.platform === 'win32').each([undefined, ''])('recognizes an extracted image without runtime APPIMAGE=%j', async (appImagePath) => {
  const input = await fixture()
  expect(resolveLinuxDesktopDistribution({ executablePath: input.executablePath, appImagePath }))
    .toEqual({ edition: 'appimage', appImagePath: input.appRun })
})

it.each(['original.AppImage', 'run-compatible-dsh.sh'])('retains an explicit persistent launcher %s', async (name) => {
  const input = await fixture()
  const appImagePath = join(input.root, name)
  expect(resolveLinuxDesktopDistribution({ executablePath: input.executablePath, appImagePath }))
    .toEqual({ edition: 'appimage', appImagePath })
})

it.skipIf(process.platform === 'win32')('keeps an ordinary DEB independent of an inherited APPDIR', async () => {
  const image = await fixture()
  const deb = await fixture('deepseek-harness')
  await rm(deb.appRun)
  vi.stubEnv('APPDIR', image.root)
  expect(resolveLinuxDesktopDistribution({ executablePath: deb.executablePath, appImagePath: undefined }))
    .toEqual({ edition: 'deb', appImagePath: undefined })
})

it.skipIf(process.platform === 'win32').each(['missing-launcher', 'missing-entry', 'other-marker', 'marker-in-other-section', 'launcher-directory'] as const)
('requires the paired package signature: %s', async (kind) => {
  const input = await fixture()
  if (kind === 'missing-launcher' || kind === 'launcher-directory') await rm(input.appRun)
  if (kind === 'launcher-directory') await mkdir(input.appRun)
  if (kind === 'missing-entry') await rm(input.desktop)
  if (kind === 'other-marker') await writeFile(input.desktop, '[Desktop Entry]\nStartupWMClass=deepseek-harness\n')
  if (kind === 'marker-in-other-section') {
    await writeFile(input.desktop, '[Desktop Entry]\nStartupWMClass=deepseek-harness\n[Desktop Action Other]\nStartupWMClass=deepseek-harness-appimage\n')
  }
  expect(resolveLinuxDesktopDistribution({ executablePath: input.executablePath, appImagePath: undefined }))
    .toEqual({ edition: 'deb', appImagePath: undefined })
})

it.skipIf(process.platform === 'win32')('requires an executable AppRun', async () => {
  const input = await fixture()
  await chmod(input.appRun, 0o644)
  expect(resolveLinuxDesktopDistribution({ executablePath: input.executablePath, appImagePath: undefined }))
    .toEqual({ edition: 'deb', appImagePath: undefined })
})

it.skipIf(process.platform === 'win32')('checks the real executable directory when launched through a symlink', async () => {
  const input = await fixture()
  const links = await mkdtemp(join(tmpdir(), 'dsh-linux-link-'))
  roots.push(links)
  const executablePath = join(links, 'DeepSeek.AppImage')
  await symlink(input.executablePath, executablePath)
  expect(resolveLinuxDesktopDistribution({ executablePath, appImagePath: undefined }))
    .toEqual({ edition: 'appimage', appImagePath: input.appRun })
})

function quoteShell(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

it.skipIf(process.platform === 'win32').each(['with-appdir', 'self-located', 'compatibility-wrapper'] as const)
('classifies the real AppRun child with its package marker: %s', async (mode) => {
  const input = await fixture()
  await writeFile(input.appRun, generateAppRunScript({ DesktopFileName: 'deepseek-harness.desktop',
    ExecutableName: 'deepseek-harness', ProductName: 'DeepSeek Harness', ProductFilename: 'DeepSeek Harness',
    ResourceName: 'appimagekit-deepseek-harness' }))
  const capture = 'process.stdout.write(JSON.stringify({appImagePath:process.env.APPIMAGE,args:process.argv.slice(1)}))'
  await writeFile(input.executablePath, `#!/bin/sh\nexec ${quoteShell(process.execPath)} -e ${quoteShell(capture)} -- "$@"\n`)
  const wrapper = join(input.root, 'run-compatible-dsh.sh')
  await writeFile(wrapper, `#!/bin/sh\nexport APPDIR=${quoteShell(input.root)}\nexport APPIMAGE=${quoteShell(wrapper)}\nexec ${quoteShell(input.appRun)} "$@"\n`, { mode: 0o755 })
  // The capture binary does not need a Chromium sandbox; model available namespaces for the launcher probe.
  await writeFile(join(input.root, 'unshare'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const args = ['--disable-gpu', '--ozone-platform=x11', 'a directory with spaces', 'dsh://open?a=one&b=two']
  const run = spawnSync(mode === 'compatibility-wrapper' ? wrapper : input.appRun, args, { encoding: 'utf8',
    timeout: 5000, killSignal: 'SIGKILL',
    env: { PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`, ...mode === 'with-appdir' ? { APPDIR: input.root } : {} } })
  expect(run.error).toBeUndefined()
  expect(run.signal).toBeNull()
  expect(run.status, run.stderr).toBe(0)
  const child = JSON.parse(run.stdout) as { appImagePath?: string; args: string[] }
  expect(child.args).toEqual(args)
  // The shipped AppRun only assigns its fallback locally; the child needs the package signature.
  expect(child.appImagePath).toBe(mode === 'compatibility-wrapper' ? wrapper : undefined)
  const distribution = resolveLinuxDesktopDistribution({ executablePath: input.executablePath, appImagePath: child.appImagePath })
  const expectedLauncher = mode === 'compatibility-wrapper' ? wrapper : input.appRun
  expect(distribution).toEqual({ edition: 'appimage', appImagePath: expectedLauncher })
  if (distribution.edition !== 'appimage') throw new Error('missing AppImage launcher')
  const iconPath = join(input.root, 'icon.png')
  await writeFile(iconPath, Buffer.from([137, 80, 78, 71]))
  const shortcut = await installAppImageShortcut({ appImagePath: distribution.appImagePath, iconPath, dataHome: join(input.root, 'data') })
  expect(await readFile(shortcut.desktopPath, 'utf8')).toContain(`Exec=/usr/bin/env -- "${expectedLauncher}" %U\n`)
})
