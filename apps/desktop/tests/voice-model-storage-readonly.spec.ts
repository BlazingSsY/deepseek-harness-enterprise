import { afterEach, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { prepareDesktopVoiceStorage, resolveDesktopVoiceStorage } from '../src/voice-model-storage.ts'

const filesystem = vi.hoisted(() => ({ readOnlyHome: '' }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    mkdir: vi.fn((path: Parameters<typeof actual.mkdir>[0], options?: Parameters<typeof actual.mkdir>[1]) => {
      if (typeof path === 'string' && filesystem.readOnlyHome !== ''
        && (path === filesystem.readOnlyHome || path.startsWith(`${filesystem.readOnlyHome}/`))) {
        throw Object.assign(new Error(`EROFS: read-only file system, mkdir '${path}'`), { code: 'EROFS', syscall: 'mkdir', path })
      }
      return actual.mkdir(path, options)
    }),
  }
})

const directories: string[] = []
afterEach(async () => {
  filesystem.readOnlyHome = ''
  vi.unstubAllEnvs()
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

it.each(['deb', 'appimage'] as const)('prepares owned %s voice storage under DSH_VOICE_HOME when the account home is read-only', async (edition) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-voice-readonly-'))
  directories.push(root)
  const homedir = join(root, 'account-home')
  const voiceHome = join(root, 'writable-voice-home')
  await mkdir(homedir, { mode: 0o700 })
  await mkdir(voiceHome, { mode: 0o700 })
  filesystem.readOnlyHome = await realpath(homedir)
  vi.stubEnv('DSH_VOICE_HOME', voiceHome)

  const storage = resolveDesktopVoiceStorage(edition, { homedir, uid: userInfo().uid })
  await expect(prepareDesktopVoiceStorage(storage)).resolves.toBeUndefined()
  expect(storage.root).toBe(join(voiceHome, '.local', 'share', 'deepseek-harness', 'voice', edition))
  expect(JSON.parse(await readFile(join(storage.root, '.dsh-voice-owner.json'), 'utf8'))).toEqual({
    version: 1, application: 'deepseek-harness', edition, uid: userInfo().uid,
  })
  expect(await readdir(homedir)).toEqual([])
})
