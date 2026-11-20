import { afterEach, expect, it, vi } from 'vitest'
import { desktopVoiceResourceStores } from '../src/voice-model-storage.ts'

afterEach(() => { vi.unstubAllEnvs() })

it('routes both formats to separate model and configuration directories', () => {
  const deb = desktopVoiceResourceStores('deb', '/home/test')
  const appimage = desktopVoiceResourceStores('appimage', '/home/test')
  expect(deb[0]?.directory).toBe('/home/test/.local/share/deepseek-harness/voice/deb')
  expect(appimage[0]?.directory).toBe('/home/test/.local/share/deepseek-harness/voice/appimage')
  expect(deb[0]?.defaults).toEqual([{
    id: 'speech-to-text-sensevoice',
    name: '@deepseek-ai/dsh-experimental-speech-to-text-sensevoice',
    config: {
      dataRoot: '/home/test/.local/share/deepseek-harness/voice/deb',
      modelDirectory: undefined,
      vadModelPath: undefined,
    },
  }])
})

it('leaves Web and other desktop launches unchanged and rejects an unknown format', () => {
  expect(desktopVoiceResourceStores(undefined, '/home/test')).toEqual([])
  expect(() => desktopVoiceResourceStores('../web', '/home/test')).toThrow('distribution')
})

it('requires the prepared launcher home instead of independently selecting the account home', () => {
  vi.stubEnv('DSH_VOICE_HOME', '/somewhere/public-override')
  vi.stubEnv('HOME', '/somewhere/login-shell-home')
  expect(() => desktopVoiceResourceStores('appimage')).toThrow('launcher')
  expect(desktopVoiceResourceStores('appimage', '/prepared/home')[0]?.directory)
    .toBe('/prepared/home/.local/share/deepseek-harness/voice/appimage')
})

it.each(['', '   ', 'relative/home', '/home/test\0other'])('rejects an invalid launcher home %j', (home) => {
  expect(() => desktopVoiceResourceStores('deb', home)).toThrow('absolute')
})
