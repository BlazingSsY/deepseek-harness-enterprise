/** Launcher-owned resource configuration for the Linux Desktop voice bundle. */
import { isAbsolute, join } from 'node:path'
import type { ProfileResourceStore } from '@deepseek-ai/dsh-app-boot'

/**
 * Supply format-specific voice paths after shared profile settings, without changing session storage.
 * @param edition - Private launcher environment value, absent on other platforms and development launches.
 * @param home - Prepared base home supplied by the launcher; required when edition is present.
 * @returns No override outside Linux distribution launches; otherwise one voice-only resource store.
 */
export function desktopVoiceResourceStores(edition: string | undefined, home?: string): readonly ProfileResourceStore[] {
  if (edition === undefined) return []
  if (edition !== 'deb' && edition !== 'appimage') throw new Error('Unknown Desktop voice distribution')
  if (home === undefined) throw new Error('Desktop voice home must be supplied by the launcher')
  if (!isAbsolute(home) || home.includes('\0')) throw new Error('Desktop voice home must be an absolute directory path without NUL characters')
  const directory = join(home, '.local', 'share', 'deepseek-harness', 'voice', edition)
  return [{
    packageName: '@deepseek-ai/dsh-experimental-voice-input-bundle',
    directory,
    defaults: [{
      id: 'speech-to-text-sensevoice',
      name: '@deepseek-ai/dsh-experimental-speech-to-text-sensevoice',
      config: {
        dataRoot: directory,
        modelDirectory: undefined,
        vadModelPath: undefined,
      },
    }],
  }]
}
