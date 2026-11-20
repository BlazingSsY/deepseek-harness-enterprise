/** Policy and Electron call-order coverage; this suite does not execute a native GPU driver. */
import { accessSync, chmodSync, constants, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  applyLinuxGraphicsCompatibility, applyLinuxSettingsCompatibility, isKylinV10, resolveLinuxCompatibility,
  type LinuxCompatibility, type LinuxGraphicsApplication,
} from '../src/linux-compatibility.ts'

const kylin = 'NAME="Kylin Linux Advanced Desktop"\nID="Kylin"\nVERSION_ID="V10"\n'
const enabled: LinuxCompatibility = { enabled: true, mode: 'auto' }

function application(initial: Readonly<Record<string, string>> = {}) {
  const switches = new Map(Object.entries(initial))
  const trace: string[] = []
  let ready = false
  const app: LinuxGraphicsApplication = {
    isReady: () => ready,
    disableHardwareAcceleration: vi.fn(() => { trace.push('disableHardwareAcceleration') }),
    commandLine: {
      hasSwitch: name => switches.has(name),
      appendSwitch: vi.fn((name: string, value: string = '') => { switches.set(name, value); trace.push(`${name}=${value}`) }),
    },
  }
  return { app, switches, trace, markReady: () => { ready = true; trace.push('ready') } }
}

it('disables hardware acceleration and selects X11 before ready for the selected compatibility policy', () => {
  const fixture = application()
  applyLinuxGraphicsCompatibility(fixture.app, enabled, { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' })
  fixture.markReady()
  expect(fixture.trace).toEqual(['disableHardwareAcceleration', 'ozone-platform=x11', 'ready'])
  expect([...fixture.switches]).toEqual([['ozone-platform', 'x11']])
})

it.each([
  'ID=kylin\nVERSION_ID=v10\n',
  'ID="Kylin"\nVERSION_ID="V10"\n',
  "ID='kylin'\nVERSION_ID='10.1'\n",
  '# ignored\nID=kylin\r\nVERSION_ID=10\r\n',
])('recognizes an exact Kylin V10 release: %s', (release) => {
  expect(isKylinV10(release)).toBe(true)
})

it.each([
  'ID=ubuntukylin\nID_LIKE=ubuntu\nVERSION_ID=10\n',
  'ID=ubuntu\nNAME="Kylin V10"\nVERSION_ID=10\n',
  'ID=neokylin\nVERSION_ID=10\n',
  'ID=kylin\nVERSION_ID=11\n',
  'ID=kylin\nVERSION_ID=100\n',
  'ID=kylin\nVERSION="V10 (SP1)"\n',
  'ID=kylin\nVERSION_ID="V10\n',
  '',
])('leaves other or unidentifiable systems unchanged: %s', (release) => {
  expect(isKylinV10(release)).toBe(false)
})

it('resolves the OS release once for the shared display/storage decision', () => {
  const readOsRelease = vi.fn(() => kylin)
  expect(resolveLinuxCompatibility({ platform: 'linux', isPackaged: true, environment: {}, readOsRelease }))
    .toEqual(enabled)
  expect(readOsRelease).toHaveBeenCalledOnce()
})

it.each(['darwin', 'win32'] as const)('ignores compatibility configuration outside packaged Linux: %s', (platform) => {
  const readOsRelease = vi.fn(() => kylin)
  expect(resolveLinuxCompatibility({ platform, isPackaged: true,
    environment: { DSH_LINUX_COMPATIBILITY: 'not-a-mode' }, readOsRelease })).toEqual({ enabled: false, mode: 'auto' })
  expect(readOsRelease).not.toHaveBeenCalled()
})

it('leaves a development Linux launch unchanged', () => {
  const readOsRelease = vi.fn(() => kylin)
  expect(resolveLinuxCompatibility({ platform: 'linux', isPackaged: false,
    environment: { DSH_LINUX_COMPATIBILITY: 'on' }, readOsRelease })).toEqual({ enabled: false, mode: 'auto' })
  expect(readOsRelease).not.toHaveBeenCalled()
})

it.each([['off', false], ['on', true]] as const)('honors explicit %s without probing the distribution', (mode, active) => {
  const readOsRelease = vi.fn(() => { throw new Error('must not read') })
  expect(resolveLinuxCompatibility({ platform: 'linux', isPackaged: true,
    environment: { DSH_LINUX_COMPATIBILITY: mode }, readOsRelease })).toEqual({ enabled: active, mode })
  expect(readOsRelease).not.toHaveBeenCalled()
})

it.each(['', 'true', 'false', 'ON', '0'])('rejects an invalid packaged Linux setting: %j', (mode) => {
  expect(() => resolveLinuxCompatibility({ platform: 'linux', isPackaged: true,
    environment: { DSH_LINUX_COMPATIBILITY: mode }, readOsRelease: () => kylin }))
    .toThrow('DSH_LINUX_COMPATIBILITY must be auto, off, or on')
})

it('returns an OS detection failure for reporting without treating it as Kylin', () => {
  const failure = new Error('unreadable OS release')
  expect(resolveLinuxCompatibility({ platform: 'linux', isPackaged: true, environment: {},
    readOsRelease: () => { throw failure } })).toEqual({ enabled: false, mode: 'auto', detectionError: failure })
})

it('does not invoke Electron when compatibility is disabled', () => {
  const fixture = application()
  fixture.markReady()
  applyLinuxGraphicsCompatibility(fixture.app, { enabled: false, mode: 'off' }, { DISPLAY: ':0' })
  expect(fixture.trace).toEqual(['ready'])
})

it.each([undefined, '', '   '])('does not force X11 without an available DISPLAY: %j', (DISPLAY) => {
  const fixture = application()
  applyLinuxGraphicsCompatibility(fixture.app, enabled, { DISPLAY, WAYLAND_DISPLAY: 'wayland-0' })
  expect(fixture.trace).toEqual(['disableHardwareAcceleration'])
})

it.each(['enable-gpu', 'disable-gpu', 'use-gl', 'use-angle', 'ignore-gpu-blocklist'])
('preserves the explicit GPU selection --%s', (flag) => {
  const fixture = application({ [flag]: 'user-value' })
  applyLinuxGraphicsCompatibility(fixture.app, enabled, { DISPLAY: ':0' })
  expect(fixture.app.disableHardwareAcceleration).not.toHaveBeenCalled()
  expect(fixture.switches.get(flag)).toBe('user-value')
  expect(fixture.switches.get('ozone-platform')).toBe('x11')
})

it.each(['ozone-platform', 'ozone-platform-hint'])('preserves the explicit display selection --%s', (flag) => {
  const fixture = application({ [flag]: 'wayland' })
  applyLinuxGraphicsCompatibility(fixture.app, enabled, { DISPLAY: ':0' }, [`--${flag}=wayland`])
  expect(fixture.app.commandLine.appendSwitch).not.toHaveBeenCalled()
  expect(fixture.switches.get(flag)).toBe('wayland')
  expect(fixture.app.disableHardwareAcceleration).toHaveBeenCalledOnce()
})

it('rejects late application before making a partial graphics change', () => {
  const fixture = application()
  fixture.markReady()
  expect(() => { applyLinuxGraphicsCompatibility(fixture.app, enabled, { DISPLAY: ':0' }) })
    .toThrow('Linux graphics compatibility must be applied before Electron is ready')
  expect(fixture.trace).toEqual(['ready'])
})

it('leaves inherited display variables and unrelated command-line switches intact', () => {
  const fixture = application({ 'enable-logging': '' })
  const environment = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_RUNTIME_DIR: '/run/user/1000' }
  const before = { ...environment }
  applyLinuxGraphicsCompatibility(fixture.app, enabled, environment)
  expect(environment).toMatchObject(before)
  expect([...fixture.switches]).toEqual([['enable-logging', ''], ['ozone-platform', 'x11']])
})

it('disables the default X11 GTK3 GL probe without changing the graphical session', () => {
  const fixture = application()
  const environment: NodeJS.ProcessEnv = { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_RUNTIME_DIR: '/run/user/1000' }
  applyLinuxGraphicsCompatibility(fixture.app, enabled, environment)
  expect(environment).toEqual({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_RUNTIME_DIR: '/run/user/1000', GDK_GL: 'disable' })
})

it.each(['x11', 'wayland'])('applies compatibility when Electron supplies implicit Ozone %s', (platform) => {
  const fixture = application({ 'ozone-platform': platform })
  const environment: NodeJS.ProcessEnv = { DISPLAY: ':0' }
  applyLinuxGraphicsCompatibility(fixture.app, enabled, environment, [])
  expect(environment.GDK_GL).toBe('disable')
  expect(fixture.switches.get('ozone-platform')).toBe('x11')
  expect(fixture.app.disableHardwareAcceleration).toHaveBeenCalledOnce()
})

it.each(['', 'always', 'legacy', 'disable'])('preserves an existing GDK_GL=%j', (GDK_GL) => {
  const fixture = application()
  const environment: NodeJS.ProcessEnv = { DISPLAY: ':0', GDK_GL }
  applyLinuxGraphicsCompatibility(fixture.app, enabled, environment)
  expect(environment.GDK_GL).toBe(GDK_GL)
})

it.each<{ flags: Record<string, string>; display: string | undefined }>([
  { flags: { 'gtk-version': '4' }, display: ':0' },
  { flags: { 'gtk-version': '3' }, display: ':0' },
  { flags: { 'ozone-platform': 'wayland' }, display: ':0' },
  { flags: {}, display: undefined },
])('does not set a GTK3 variable for an explicit or unknown toolkit selection: %j', ({ flags, display }) => {
  const fixture = application(flags)
  const environment: NodeJS.ProcessEnv = { DISPLAY: display }
  applyLinuxGraphicsCompatibility(fixture.app, enabled, environment, Object.entries(flags).map(([key, value]) => `--${key}=${value}`))
  expect(environment.GDK_GL).toBeUndefined()
})

it('uses memory GSettings when the selected runtime directory is read-only', () => {
  const environment: NodeJS.ProcessEnv = { XDG_RUNTIME_DIR: '/fixture/runtime' }
  const failure = Object.assign(new Error('read-only runtime'), { code: 'EROFS' })
  const probe = vi.fn(() => { throw failure })
  applyLinuxSettingsCompatibility(enabled, environment, probe)
  expect(probe).toHaveBeenCalledExactlyOnceWith('/fixture/runtime')
  expect(environment).toEqual({ XDG_RUNTIME_DIR: '/fixture/runtime', GSETTINGS_BACKEND: 'memory' })
})

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)
('uses the actual access probe for a mode-protected runtime directory', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-readonly-gsettings-'))
  onTestFinished(() => { chmodSync(directory, 0o700); rmSync(directory, { recursive: true, force: true }) })
  chmodSync(directory, 0o500)
  expect(() => { accessSync(directory, constants.W_OK) }).toThrow()
  const environment: NodeJS.ProcessEnv = { XDG_RUNTIME_DIR: directory }
  applyLinuxSettingsCompatibility(enabled, environment)
  expect(environment.GSETTINGS_BACKEND).toBe('memory')
  expect(environment.XDG_RUNTIME_DIR).toBe(directory)
})

it.each(['EACCES', 'EROFS', 'EPERM', 'ENOENT'])('contains the expected runtime access error %s', (code) => {
  const environment: NodeJS.ProcessEnv = { XDG_RUNTIME_DIR: '/fixture/runtime' }
  applyLinuxSettingsCompatibility(enabled, environment, () => { throw Object.assign(new Error(code), { code }) })
  expect(environment.GSETTINGS_BACKEND).toBe('memory')
})

it.each(['', 'dconf', 'memory', 'keyfile'])('preserves the user GSettings backend %j without probing', (GSETTINGS_BACKEND) => {
  const environment: NodeJS.ProcessEnv = { XDG_RUNTIME_DIR: '/fixture/runtime', GSETTINGS_BACKEND }
  const probe = vi.fn()
  applyLinuxSettingsCompatibility(enabled, environment, probe)
  expect(probe).not.toHaveBeenCalled()
  expect(environment.GSETTINGS_BACKEND).toBe(GSETTINGS_BACKEND)
})

it.each([undefined, ''])('does not invent a runtime directory or backend when the directory is %j', (XDG_RUNTIME_DIR) => {
  const environment: NodeJS.ProcessEnv = { XDG_RUNTIME_DIR }
  const probe = vi.fn()
  applyLinuxSettingsCompatibility(enabled, environment, probe)
  expect(probe).not.toHaveBeenCalled()
  expect(environment.GSETTINGS_BACKEND).toBeUndefined()
})

it('leaves GSettings unchanged outside compatibility mode and with writable runtime storage', () => {
  const environment: NodeJS.ProcessEnv = { XDG_RUNTIME_DIR: '/fixture/runtime' }
  const probe = vi.fn()
  applyLinuxSettingsCompatibility({ enabled: false, mode: 'off' }, environment, probe)
  expect(probe).not.toHaveBeenCalled()
  applyLinuxSettingsCompatibility(enabled, environment, probe)
  expect(probe).toHaveBeenCalledOnce()
  expect(environment).toEqual({ XDG_RUNTIME_DIR: '/fixture/runtime' })
})

it('propagates unexpected runtime I/O failures without installing a backend', () => {
  const environment: NodeJS.ProcessEnv = { XDG_RUNTIME_DIR: '/fixture/runtime' }
  const failure = Object.assign(new Error('device I/O failure'), { code: 'EIO' })
  expect(() => { applyLinuxSettingsCompatibility(enabled, environment, () => { throw failure }) }).toThrow(failure)
  expect(environment.GSETTINGS_BACKEND).toBeUndefined()
})

it.each([
  ['--ozone-platform=wayland'], ['--ozone-platform', 'wayland'],
  ['--ozone-platform-hint=auto'], ['--ozone-platform-hint', 'auto'],
])('honors the explicit display launch arguments %j', (...arguments_) => {
  const fixture = application({ 'ozone-platform': 'wayland' })
  const environment: NodeJS.ProcessEnv = { DISPLAY: ':0' }
  applyLinuxGraphicsCompatibility(fixture.app, enabled, environment, arguments_)
  expect(fixture.app.commandLine.appendSwitch).not.toHaveBeenCalled()
  expect(environment.GDK_GL).toBeUndefined()
})

it('ignores display-looking positional values after the switch terminator', () => {
  const fixture = application({ 'ozone-platform': 'wayland' })
  const environment: NodeJS.ProcessEnv = { DISPLAY: ':0' }
  applyLinuxGraphicsCompatibility(fixture.app, enabled, environment, ['--', '--ozone-platform=wayland'])
  expect(fixture.switches.get('ozone-platform')).toBe('x11')
  expect(environment.GDK_GL).toBe('disable')
})
