import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { prepareLinuxPortableStorage, type LinuxPortableStorageOptions } from '../src/linux-portable-storage.ts'
import { clearDesktopVoiceStorage, prepareDesktopVoiceStorage, resolveDesktopVoiceStorage } from '../src/voice-model-storage.ts'

const roots: string[] = []
const protectedDirectories: string[] = []
const it = test.skipIf(process.platform === 'win32')
afterEach(() => {
  for (const path of protectedDirectories.splice(0)) chmodSync(path, 0o700)
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

function fixture(): LinuxPortableStorageOptions & { readonly fixtureRoot: string; readonly automaticParent: string } {
  // Linux automatic storage excludes temporary roots; its fixtures use a private disposable home child.
  const fixtureRoot = realpathSync(mkdtempSync(join(process.platform === 'linux' ? homedir() : tmpdir(), 'dsh-portable-test-')))
  roots.push(fixtureRoot)
  const accountHome = join(fixtureRoot, 'account-home')
  const automaticParent = join(fixtureRoot, 'applications')
  mkdirSync(accountHome, { mode: 0o700 })
  mkdirSync(automaticParent, { mode: 0o700 })
  return { fixtureRoot, packagedLinux: true, compatibilityEnabled: true, automaticParent,
    account: { homedir: accountHome, uid: userInfo().uid }, environment: { HOME: accountHome },
    dshHome: join(accountHome, '.dsh'), userData: join(accountHome, '.config', 'deepseek-harness') }
}

function readOnly(options: ReturnType<typeof fixture>): LinuxPortableStorageOptions {
  if (userInfo().uid === 0 && process.platform === 'linux') {
    // Root bypasses chmod; Linux sysfs supplies an actual read-only mount for this branch.
    expect(() => { writeFileSync('/sys/.dsh-portable-probe', 'test', { flag: 'wx' }) }).toThrow(expect.objectContaining({ code: 'EROFS' }))
    return { ...options, account: { ...options.account, homedir: '/sys' }, dshHome: '/sys/.dsh', userData: '/sys/.config/deepseek-harness' }
  }
  chmodSync(options.account.homedir, 0o500)
  protectedDirectories.push(options.account.homedir)
  expect(() => { writeFileSync(join(options.account.homedir, 'must-fail'), 'test', { flag: 'wx' }) }).toThrow(expect.objectContaining({ code: 'EACCES' }))
  return options
}

function selected(options: LinuxPortableStorageOptions) {
  const result = prepareLinuxPortableStorage(options)
  if (result === undefined) throw new Error('expected portable storage selection')
  return result
}

it('leaves writable defaults unchanged and removes its real write probes', () => {
  const options = fixture()
  expect(prepareLinuxPortableStorage(options)).toBeUndefined()
  expect(readdirSync(options.account.homedir)).toEqual([])
  expect(readdirSync(options.automaticParent)).toEqual([])
  expect(options.environment).toEqual({ HOME: options.account.homedir })
})

it('prepares persistent owned storage after an actual filesystem write failure without changing HOME or runtime sockets', () => {
  const options = readOnly(fixture())
  const result = selected({ ...options, environment: { ...options.environment, XDG_RUNTIME_DIR: '/run/user/1001' } })
  expect(result.root).toBe(join(options.automaticParent ?? '', '.deepseek-harness-data'))
  expect(result.environment).toEqual({
    HOME: options.environment.HOME, XDG_RUNTIME_DIR: '/run/user/1001', DSH_PORTABLE_HOME: result.root,
    DSH_HOME: join(result.root, 'harness'), DSH_VOICE_HOME: join(result.root, 'voice-home'),
    XDG_CONFIG_HOME: join(result.root, 'config'), XDG_CACHE_HOME: join(result.root, 'cache'),
    XDG_DATA_HOME: join(result.root, 'data'), TMPDIR: join(result.root, 'tmp'),
  })
  expect(result.userData).toBe(join(result.root, 'electron'))
  expect(result.sessionData).toBe(result.userData)
  expect(result.logs).toBe(join(result.userData, 'logs'))
  expect(result.temp).toBe(join(result.root, 'tmp'))
  expect(result.notice).toEqual({ previousDshHome: options.dshHome, retainedExistingData: 'absent' })
  for (const name of readdirSync(result.root)) {
    const info = lstatSync(join(result.root, name))
    expect(info.uid).toBe(options.account.uid)
    expect(info.mode & 0o022).toBe(0)
  }
  expect(JSON.parse(readFileSync(join(result.root, '.dsh-portable-owner.json'), 'utf8'))).toEqual({
    version: 1, application: 'deepseek-harness', purpose: 'portable-storage', uid: options.account.uid,
  })
})

it('keeps an owned automatic root after default storage becomes writable and preserves old sessions', () => {
  const options = fixture()
  mkdirSync(options.dshHome)
  writeFileSync(join(options.dshHome, 'session.jsonl'), 'old session')
  const locked = readOnly(options)
  const first = selected(locked)
  writeFileSync(join(first.root, 'harness', 'session.jsonl'), 'portable session')
  if (locked.account.homedir === options.account.homedir) chmodSync(options.account.homedir, 0o700)
  const next = selected(options)
  expect(next.root).toBe(first.root)
  expect(next.notice).toEqual({ previousDshHome: options.dshHome, retainedExistingData: 'present' })
  expect(readFileSync(join(options.dshHome, 'session.jsonl'), 'utf8')).toBe('old session')
  expect(readFileSync(join(next.root, 'harness', 'session.jsonl'), 'utf8')).toBe('portable session')
})

it('honors an explicit portable home with compatibility disabled but ignores it outside packaged Linux', () => {
  const options = fixture()
  const root = join(options.automaticParent, 'chosen-data')
  const input = { ...options, compatibilityEnabled: false, environment: { DSH_PORTABLE_HOME: root } }
  expect(prepareLinuxPortableStorage({ ...input, packagedLinux: false })).toBeUndefined()
  expect(existsSync(root)).toBe(false)
  expect(selected(input).root).toBe(root)
})

it('preserves explicit Harness, voice, XDG, Electron and temporary directories', () => {
  const options = fixture()
  const root = join(options.automaticParent, 'chosen-data')
  const custom = (name: string): string => {
    const path = join(options.fixtureRoot, name)
    mkdirSync(path, { mode: 0o700 })
    return path
  }
  const environment = { DSH_PORTABLE_HOME: root, DSH_HOME: custom('harness'), DSH_VOICE_HOME: custom('voice'),
    XDG_CONFIG_HOME: custom('config'), XDG_CACHE_HOME: custom('cache'), XDG_DATA_HOME: custom('data'),
    TMPDIR: custom('temp'), HOME: '/preserve/home', XDG_RUNTIME_DIR: '/run/user/1001' }
  const userData = custom('electron')
  writeFileSync(join(userData, 'Cookies'), 'existing cookies')
  const result = selected({ ...options, environment, dshHome: environment.DSH_HOME, userData, userDataOverridden: true })
  expect(result.environment).toEqual(environment)
  expect(result.userData).toBe(userData)
  expect(result.sessionData).toBe(userData)
  expect(result.temp).toBe(environment.TMPDIR)
  expect(readFileSync(join(userData, 'Cookies'), 'utf8')).toBe('existing cookies')
  expect(existsSync(join(root, 'harness'))).toBe(false)
})

it('keeps a Harness home resolved from an explicit HOME independent of portable defaults', () => {
  const options = fixture()
  const dshHome = join(options.fixtureRoot, 'explicit-home', '.dsh')
  mkdirSync(dshHome, { recursive: true })
  const result = selected({ ...options, dshHome,
    environment: { HOME: join(options.fixtureRoot, 'explicit-home'), DSH_PORTABLE_HOME: join(options.automaticParent, 'chosen-data') } })
  expect(result.environment.DSH_HOME).toBe(dshHome)
  expect(result.environment.HOME).toBe(join(options.fixtureRoot, 'explicit-home'))
})

it('automatically supplies writable defaults without changing an explicitly selected Harness home', () => {
  const options = fixture()
  const dshHome = join(options.fixtureRoot, 'existing-harness')
  mkdirSync(dshHome, { mode: 0o700 })
  writeFileSync(join(dshHome, 'session.jsonl'), 'retained session')
  const locked = readOnly(options)
  const result = selected({ ...locked, dshHome, environment: { ...locked.environment, DSH_HOME: dshHome } })
  expect(result.environment.DSH_HOME).toBe(dshHome)
  expect(result.environment.DSH_PORTABLE_HOME).toBe(join(options.automaticParent, '.deepseek-harness-data'))
  expect(existsSync(join(result.root, 'harness'))).toBe(false)
  expect(readFileSync(join(dshHome, 'session.jsonl'), 'utf8')).toBe('retained session')
})

it.each(['', 'relative/data', '/somewhere\0invalid'])('rejects an invalid explicit portable home %j', (root) => {
  expect(() => prepareLinuxPortableStorage({ ...fixture(), environment: { DSH_PORTABLE_HOME: root } }))
    .toThrow(expect.objectContaining({ code: 'invalid-path' }))
})

it('preserves unrelated contents in an unmarked root and refuses a mismatched owner marker', () => {
  const options = fixture()
  const root = join(options.automaticParent, 'chosen-data')
  mkdirSync(root, { mode: 0o700 })
  writeFileSync(join(root, 'unrelated'), 'retained')
  const input = { ...options, environment: { DSH_PORTABLE_HOME: root } }
  expect(() => selected(input)).toThrow(expect.objectContaining({ code: 'unmarked-directory' }))
  writeFileSync(join(root, '.dsh-portable-owner.json'), JSON.stringify({ version: 1, application: 'another-app', uid: options.account.uid }), { mode: 0o600 })
  expect(() => selected(input)).toThrow(expect.objectContaining({ code: 'invalid-owner' }))
  expect(readFileSync(join(root, 'unrelated'), 'utf8')).toBe('retained')
})

it('refuses symbolic links and directories writable by other accounts without changing their targets', () => {
  const options = fixture()
  const target = join(options.fixtureRoot, 'target')
  mkdirSync(target, { mode: 0o700 })
  writeFileSync(join(target, 'retained'), 'yes')
  const root = join(options.automaticParent, 'chosen-data')
  symlinkSync(target, root)
  expect(() => selected({ ...options, environment: { DSH_PORTABLE_HOME: root } })).toThrow('unsafe-directory')
  rmSync(root)
  mkdirSync(root, { mode: 0o700 })
  chmodSync(root, 0o777)
  expect(() => selected({ ...options, environment: { DSH_PORTABLE_HOME: root } })).toThrow('unsafe-directory')
  expect(readFileSync(join(target, 'retained'), 'utf8')).toBe('yes')
})

it('refuses a replaced managed child while retaining its external target', () => {
  const options = fixture()
  const environment = { DSH_PORTABLE_HOME: join(options.automaticParent, 'chosen-data') }
  const result = selected({ ...options, environment })
  const target = join(options.fixtureRoot, 'external-cache')
  mkdirSync(target, { mode: 0o700 })
  writeFileSync(join(target, 'retained'), 'yes')
  rmSync(join(result.root, 'cache'), { recursive: true })
  symlinkSync(target, join(result.root, 'cache'))
  expect(() => selected({ ...options, environment })).toThrow('unsafe-directory')
  expect(readFileSync(join(target, 'retained'), 'utf8')).toBe('yes')
})

it('retains portable sessions and the other format when clearing owned voice models', async () => {
  const options = readOnly(fixture())
  const result = selected(options)
  const voiceHome = result.environment.DSH_VOICE_HOME
  const deb = resolveDesktopVoiceStorage('deb', options.account, voiceHome)
  const appimage = resolveDesktopVoiceStorage('appimage', options.account, voiceHome)
  await prepareDesktopVoiceStorage(deb)
  await prepareDesktopVoiceStorage(appimage)
  const session = join(result.root, 'harness', 'session.jsonl')
  writeFileSync(session, 'retained session')
  writeFileSync(join(deb.root, 'model.onnx'), 'retained deb')
  writeFileSync(join(appimage.root, 'model.onnx'), 'appimage')
  await clearDesktopVoiceStorage(appimage)
  expect(existsSync(appimage.root)).toBe(false)
  expect(readFileSync(session, 'utf8')).toBe('retained session')
  expect(readFileSync(join(deb.root, 'model.onnx'), 'utf8')).toBe('retained deb')
  expect(existsSync(join(result.root, '.dsh-portable-owner.json'))).toBe(true)
})

it('does not silently fall back from a user-selected unwritable path and still returns the notice on retry', () => {
  const options = fixture()
  const locked = readOnly(options)
  const root = join(options.automaticParent, 'chosen-data')
  expect(() => selected({ ...locked, environment: { DSH_PORTABLE_HOME: root, XDG_CACHE_HOME: locked.account.homedir } })).toThrow()
  expect(existsSync(join(root, '.dsh-portable-owner.json'))).toBe(true)
  const result = selected({ ...locked, environment: { DSH_PORTABLE_HOME: root } })
  expect(result.notice.previousDshHome).toBe(locked.dshHome)
})

it('requires an explicit location when no persistent AppImage parent is available', () => {
  const locked = readOnly(fixture())
  const { automaticParent: _automaticParent, ...withoutParent } = locked
  expect(() => prepareLinuxPortableStorage(withoutParent)).toThrow('DSH_PORTABLE_HOME')
})

it('refuses temporary AppImage mount locations after a real default write failure', () => {
  const options = fixture()
  const mount = join(options.fixtureRoot, '.mount_deepseek')
  mkdirSync(mount, { mode: 0o700 })
  const locked = readOnly(options)
  expect(() => selected({ ...locked, automaticParent: mount })).toThrow('unsafe-directory')
  expect(() => selected({ ...locked, automaticParent: '/tmp' })).toThrow('unsafe-directory')
  expect(readdirSync(mount)).toEqual([])
})

it('does not require a persistent AppImage parent while defaults remain writable', () => {
  const options = fixture()
  const { automaticParent: _automaticParent, ...withoutParent } = options
  expect(prepareLinuxPortableStorage({ ...options, automaticParent: '/tmp' })).toBeUndefined()
  expect(prepareLinuxPortableStorage(withoutParent)).toBeUndefined()
})

it.each(['wide-directory', 'ordinary-file', 'dangling-link'] as const)
('ignores an unmarked %s beside the AppImage while default storage is writable', (kind) => {
  const options = fixture()
  const candidate = join(options.automaticParent, '.deepseek-harness-data')
  if (kind === 'wide-directory') {
    mkdirSync(candidate, { mode: 0o700 })
    chmodSync(candidate, 0o777)
    writeFileSync(join(candidate, 'unrelated'), 'retained')
  } else if (kind === 'ordinary-file') writeFileSync(candidate, 'retained')
  else symlinkSync(join(options.fixtureRoot, 'absent-target'), candidate)
  expect(prepareLinuxPortableStorage(options)).toBeUndefined()
  if (kind === 'wide-directory') {
    expect(readdirSync(candidate)).toEqual(['unrelated'])
    expect(readFileSync(join(candidate, 'unrelated'), 'utf8')).toBe('retained')
    expect(lstatSync(candidate).mode & 0o777).toBe(0o777)
  } else if (kind === 'ordinary-file') expect(readFileSync(candidate, 'utf8')).toBe('retained')
  else expect(lstatSync(candidate).isSymbolicLink()).toBe(true)
  expect(() => prepareLinuxPortableStorage(readOnly(options))).toThrow('unsafe-directory')
})

it('still refuses a foreign marker beside the AppImage when default storage is writable', () => {
  const options = fixture()
  const candidate = join(options.automaticParent, '.deepseek-harness-data')
  mkdirSync(candidate, { mode: 0o700 })
  writeFileSync(join(candidate, '.dsh-portable-owner.json'), JSON.stringify({
    version: 1, application: 'another-app', purpose: 'portable-storage', uid: options.account.uid,
  }), { mode: 0o600 })
  expect(() => prepareLinuxPortableStorage(options)).toThrow('invalid-owner')
})

it.each(['malformed', 'dangling-link'] as const)('does not ignore a %s marker when default storage is writable', (kind) => {
  const options = fixture()
  const candidate = join(options.automaticParent, '.deepseek-harness-data')
  mkdirSync(candidate, { mode: 0o700 })
  const marker = join(candidate, '.dsh-portable-owner.json')
  if (kind === 'malformed') writeFileSync(marker, '{', { mode: 0o600 })
  else symlinkSync(join(options.fixtureRoot, 'absent-marker'), marker)
  expect(() => prepareLinuxPortableStorage(options)).toThrow()
  if (kind === 'malformed') expect(readFileSync(marker, 'utf8')).toBe('{')
  else expect(lstatSync(marker).isSymbolicLink()).toBe(true)
})
