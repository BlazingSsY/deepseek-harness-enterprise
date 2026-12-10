/** Exercise the installed shell entrypoint before a native process receives its arguments. */
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

const source = readFileSync(new URL('../scripts/linux-launcher.sh', import.meta.url), 'utf8')
function launch(environment: NodeJS.ProcessEnv = {}, arguments_: string[] = [], osRelease = 'ID=kylin\nVERSION_ID=V10\n') {
  const root = mkdtempSync(join(tmpdir(), 'dsh launcher '))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const executable = join(root, 'deepseek-harness')
  const osFile = join(root, 'os-release')
  writeFileSync(osFile, osRelease)
  writeFileSync(executable, source.replaceAll('/etc/os-release', osFile), { mode: 0o755 })
  writeFileSync(`${executable}.bin`, '#!/bin/sh\nprintf "GDK_GL=%s\\n" "${GDK_GL-UNSET}"\nprintf "arg=%s\\n" "$@"\n', { mode: 0o755 })
  const alias = join(root, 'menu-launcher')
  symlinkSync(executable, alias)
  const result = spawnSync(alias, arguments_, { encoding: 'utf8', timeout: 5000,
    env: { PATH: process.env.PATH, DISPLAY: ':0', ...environment } })
  expect(result.error).toBeUndefined()
  expect(result.signal).toBeNull()
  expect(result.status, result.stderr).toBe(0)
  return result.stdout.trim().split('\n')
}

it.skipIf(process.platform === 'win32')('sets graphics before the native entry even through a symlink with spaces', () => {
  expect(launch({}, ['a b', 'literal;$value'])).toEqual([
    'GDK_GL=disable', 'arg=--disable-gpu', 'arg=--ozone-platform=x11', 'arg=a b', 'arg=literal;$value',
  ])
})

it.skipIf(process.platform === 'win32').each([
  'ID="Kylin"\nVERSION_ID="V10"\n', "ID='kylin'\nVERSION_ID='10.1'\n", 'ID=KYLIN\nVERSION_ID=10.2.3\n',
])('recognizes quoted Kylin V10 release fields: %s', (release) => {
  expect(launch({}, [], release)).toContain('arg=--ozone-platform=x11')
})

it.skipIf(process.platform === 'win32').each([
  'ID=ubuntu\nVERSION_ID=10\n', 'ID=ubuntukylin\nVERSION_ID=10\n', 'ID=kylin\nVERSION_ID=11\n',
  'ID=kylin\nVERSION_ID=10.x\n', 'ID=kylin\nVERSION_ID=10.\n', 'ID=kylin\nVERSION_ID=10..1\n', '',
])('leaves other or unidentifiable systems unchanged: %s', (release) => {
  expect(launch({}, ['user argument'], release)).toEqual(['GDK_GL=UNSET', 'arg=user argument'])
})

it.skipIf(process.platform === 'win32').each([
  ['--ozone-platform=wayland'], ['--ozone-platform', 'wayland'], ['--ozone-platform-hint=auto'],
])('preserves explicit display arguments: %j', (...args) => {
  expect(launch({}, args)).toEqual(['GDK_GL=UNSET', 'arg=--disable-gpu', ...args.map(value => `arg=${value}`)])
})

it.skipIf(process.platform === 'win32').each(['enable-gpu', 'disable-gpu', 'use-gl', 'use-angle', 'ignore-gpu-blocklist'])
('preserves explicit GPU option %s', (flag) => {
  expect(launch({}, [`--${flag}=user-value`])).toEqual(['GDK_GL=disable', 'arg=--ozone-platform=x11', `arg=--${flag}=user-value`])
})

it.skipIf(process.platform === 'win32')('preserves GTK choices and an explicitly empty GDK_GL', () => {
  expect(launch({ GDK_GL: '' })).toContain('GDK_GL=')
  expect(launch({}, ['--gtk-version=4'])).toContain('GDK_GL=UNSET')
})

it.skipIf(process.platform === 'win32')('honors opt-in, opt-out and the switch terminator', () => {
  expect(launch({ DSH_LINUX_COMPATIBILITY: 'on' }, [], 'ID=ubuntu\n')).toContain('arg=--ozone-platform=x11')
  expect(launch({ DSH_LINUX_COMPATIBILITY: 'off' }, ['--user-flag'])).toEqual(['GDK_GL=UNSET', 'arg=--user-flag'])
  expect(launch({}, ['--', '--ozone-platform=wayland'])).toContain('arg=--ozone-platform=x11')
})

it.skipIf(process.platform === 'win32').each([false, true])('account-T40 enables system CAs in Node mode (flag supplied=%s)', (hasFlag) => {
  const args = [...hasFlag ? ['--use-system-ca'] : [], 'host.js', '--test']
  expect(launch({ ELECTRON_RUN_AS_NODE: '1' }, args)).toEqual([
    'GDK_GL=UNSET', 'arg=--use-system-ca', 'arg=host.js', 'arg=--test',
  ])
})

it.skipIf(process.platform === 'win32')('does not select X11 without a display', () => {
  for (const DISPLAY of ['', '  ']) {
    expect(launch({ DISPLAY }, ['workspace'])).toEqual(['GDK_GL=UNSET', 'arg=--disable-gpu', 'arg=workspace'])
  }
})

it.skipIf(process.platform === 'win32')('the unmodified installed entry forwards the native exit status', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-launch-exit-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const executable = join(root, 'deepseek-harness')
  copyFileSync(new URL('../scripts/linux-launcher.sh', import.meta.url), executable)
  chmodSync(executable, 0o755)
  writeFileSync(`${executable}.bin`, '#!/bin/sh\nexit 37\n', { mode: 0o755 })
  const result = spawnSync(executable, [], { timeout: 5000, env: { PATH: process.env.PATH, DSH_LINUX_COMPATIBILITY: 'off' } })
  expect(result.error).toBeUndefined()
  expect(result.signal).toBeNull()
  expect(result.status).toBe(37)
})
