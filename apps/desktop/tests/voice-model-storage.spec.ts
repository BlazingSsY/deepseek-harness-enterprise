import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { clearDesktopVoiceStorage, prepareDesktopVoiceStorage, resolveDesktopVoiceStorage } from '../src/voice-model-storage.ts'

const directories: string[] = []
beforeEach(() => { vi.stubEnv('DSH_VOICE_HOME', undefined) })
afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function fixture() {
  const homedir = await mkdtemp(join(tmpdir(), 'dsh-voice-storage-'))
  directories.push(homedir)
  const account = { homedir, uid: userInfo().uid }
  return { homedir, deb: resolveDesktopVoiceStorage('deb', account), appimage: resolveDesktopVoiceStorage('appimage', account) }
}

it('clears one distribution and preserves the other, shared sessions, and old voice models', async () => {
  const { homedir, deb, appimage } = await fixture()
  await prepareDesktopVoiceStorage(deb)
  await prepareDesktopVoiceStorage(appimage)
  await prepareDesktopVoiceStorage(deb)
  const retained = [join(appimage.root, 'model.onnx'), join(homedir, '.dsh', 'sessions', 'conversation'),
    join(homedir, '.dsh', 'profiles', 'desktop', '.plugin-manager', 'offline', 'legacy', 'model.onnx')]
  for (const path of retained) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, 'preserved') }
  await writeFile(join(deb.root, 'model.onnx'), 'deb model')
  await writeFile(join(deb.root, 'cordis.patch.yml'), 'voice configuration')
  await clearDesktopVoiceStorage(deb)
  await expect(readFile(join(deb.root, 'model.onnx'))).rejects.toMatchObject({ code: 'ENOENT' })
  for (const path of retained) expect(await readFile(path, 'utf8')).toBe('preserved')
  await clearDesktopVoiceStorage(deb)
  await prepareDesktopVoiceStorage(deb)
  await expect(readFile(join(deb.root, 'cordis.patch.yml'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('preserves unmarked existing contents and foreign ownership', async () => {
  const { deb } = await fixture()
  await mkdir(deb.root, { recursive: true })
  await writeFile(join(deb.root, 'other-file'), 'unrelated')
  await expect(prepareDesktopVoiceStorage(deb)).rejects.toThrow('Unmarked')
  await expect(clearDesktopVoiceStorage(deb)).rejects.toMatchObject({ code: 'ENOENT' })
  await writeFile(join(deb.root, '.dsh-voice-owner.json'), JSON.stringify({ version: 1, application: 'deepseek-harness', edition: 'appimage', uid: deb.uid }))
  await expect(prepareDesktopVoiceStorage(deb)).rejects.toThrow('ownership')
  await expect(clearDesktopVoiceStorage(deb)).rejects.toThrow('ownership')
  expect(await readFile(join(deb.root, 'other-file'), 'utf8')).toBe('unrelated')
})

it('refuses linked ancestors and does not delete their targets', async () => {
  const { homedir, deb } = await fixture()
  const target = join(homedir, 'elsewhere')
  await mkdir(target)
  await writeFile(join(target, 'retained'), 'yes')
  await symlink(target, join(homedir, '.local'))
  await expect(prepareDesktopVoiceStorage(deb)).rejects.toThrow('symbolic link')
  await expect(clearDesktopVoiceStorage(deb)).rejects.toThrow('symbolic link')
  expect(await readFile(join(target, 'retained'), 'utf8')).toBe('yes')
})

it('does not follow model symlinks during cleanup', async () => {
  const { homedir, deb } = await fixture()
  await prepareDesktopVoiceStorage(deb)
  const target = join(homedir, 'outside.onnx')
  await writeFile(target, 'retained')
  await symlink(target, join(deb.root, 'model.onnx'))
  await clearDesktopVoiceStorage(deb)
  expect(await readFile(target, 'utf8')).toBe('retained')
})

it('refuses a caller-supplied cleanup path', async () => {
  const { homedir, deb } = await fixture()
  await expect(clearDesktopVoiceStorage({ ...deb, root: homedir })).rejects.toThrow('application-owned')
})

it('accepts ordinary group-writable user data parents while keeping application storage private', async () => {
  const { homedir, deb } = await fixture()
  await mkdir(join(homedir, '.local', 'share'), { recursive: true })
  await chmod(join(homedir, '.local'), 0o775)
  await chmod(join(homedir, '.local', 'share'), 0o775)
  await prepareDesktopVoiceStorage(deb)
  await clearDesktopVoiceStorage(deb)
})

it.each(['', '   ', 'relative/home', '/home/test\0other'])('rejects invalid DSH_VOICE_HOME %j', (home) => {
  expect(() => resolveDesktopVoiceStorage('appimage', { homedir: '/home/test', uid: userInfo().uid }, home)).toThrow('absolute')
})

it('keeps the OS account default independent of Harness, XDG, and process HOME overrides', () => {
  vi.stubEnv('DSH_HOME', '/somewhere/harness')
  vi.stubEnv('XDG_DATA_HOME', '/somewhere/xdg')
  vi.stubEnv('HOME', '/somewhere/home')
  expect(resolveDesktopVoiceStorage('deb', { homedir: '/home/test', uid: userInfo().uid }).root)
    .toBe('/home/test/.local/share/deepseek-harness/voice/deb')
})

it('only clears the selected edition under a custom home and preserves default models and sessions', async () => {
  const { homedir, deb: defaultDeb, appimage: defaultAppimage } = await fixture()
  await prepareDesktopVoiceStorage(defaultDeb)
  await prepareDesktopVoiceStorage(defaultAppimage)
  const customHome = join(homedir, 'custom-home')
  await mkdir(customHome)
  vi.stubEnv('DSH_VOICE_HOME', customHome)
  const account = { homedir, uid: userInfo().uid }
  const customDeb = resolveDesktopVoiceStorage('deb', account)
  const customAppimage = resolveDesktopVoiceStorage('appimage', account)
  await prepareDesktopVoiceStorage(customDeb)
  await prepareDesktopVoiceStorage(customAppimage)
  const retained = [join(defaultDeb.root, 'model.onnx'), join(defaultAppimage.root, 'model.onnx'),
    join(customDeb.root, 'model.onnx'), join(homedir, '.dsh', 'sessions', 'conversation')]
  for (const path of retained) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, 'retained') }
  await writeFile(join(customAppimage.root, 'model.onnx'), 'appimage model')
  await clearDesktopVoiceStorage(customAppimage)
  await expect(readFile(join(customAppimage.root, 'model.onnx'))).rejects.toMatchObject({ code: 'ENOENT' })
  for (const path of retained) expect(await readFile(path, 'utf8')).toBe('retained')
})

it('requires an existing owned directory as the custom home', async () => {
  const { homedir } = await fixture()
  const account = { homedir, uid: userInfo().uid }
  const customHome = join(homedir, 'custom-home')
  vi.stubEnv('DSH_VOICE_HOME', customHome)
  const storage = resolveDesktopVoiceStorage('appimage', account)
  await expect(prepareDesktopVoiceStorage(storage)).rejects.toMatchObject({ code: 'ENOENT' })
  await writeFile(customHome, 'not a directory')
  await expect(prepareDesktopVoiceStorage(storage)).rejects.toThrow('directory')
  await rm(customHome)
  await mkdir(customHome)
  await expect(prepareDesktopVoiceStorage({ ...storage, uid: storage.uid + 1 })).rejects.toThrow('account')
})

it.each(['', '/'])('refuses a linked custom home with suffix %j during both preparation and cleanup', async (suffix) => {
  const { homedir, appimage } = await fixture()
  await prepareDesktopVoiceStorage(appimage)
  const target = join(appimage.root, 'model.onnx')
  await writeFile(target, 'retained')
  const customHome = join(homedir, 'custom-home')
  await symlink(homedir, customHome)
  vi.stubEnv('DSH_VOICE_HOME', `${customHome}${suffix}`)
  const storage = resolveDesktopVoiceStorage('appimage', { homedir, uid: userInfo().uid })
  await expect(prepareDesktopVoiceStorage(storage)).rejects.toThrow('symbolic link')
  await expect(clearDesktopVoiceStorage(storage)).rejects.toThrow('symbolic link')
  expect(await readFile(target, 'utf8')).toBe('retained')
})

it('continues to resolve a linked OS account home when no custom home is configured', async () => {
  const { homedir } = await fixture()
  const linkedHome = join(homedir, 'account-home')
  await symlink(homedir, linkedHome)
  const storage = resolveDesktopVoiceStorage('deb', { homedir: linkedHome, uid: userInfo().uid })
  await prepareDesktopVoiceStorage(storage)
  await writeFile(join(storage.root, 'model.onnx'), 'deb model')
  await clearDesktopVoiceStorage(storage)
  await expect(readFile(join(storage.root, 'model.onnx'))).rejects.toMatchObject({ code: 'ENOENT' })
})
