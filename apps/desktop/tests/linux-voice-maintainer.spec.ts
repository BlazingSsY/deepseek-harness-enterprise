import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { createLinuxVoiceAfterRemoveScript, createLinuxVoiceBeforeRemoveScript } from '../scripts/linux-voice-maintainer.mjs'

const require = createRequire(import.meta.url)

it('preserves electron-builder link and AppArmor cleanup in its after-remove template', () => {
  const builderRoot = dirname(require.resolve('app-builder-lib/package.json'))
  const original = readFileSync(join(builderRoot, 'templates/linux/after-remove.tpl'), 'utf8').trimEnd()
  const template = createLinuxVoiceAfterRemoveScript()
  expect(template.startsWith(`${original}\n`)).toBe(true)
  expect(template).toContain("/usr/bin/python3 - 'after-remove' \"$1\"")
  expect(template).toContain('remove|purge)')
})

it.skipIf(process.platform === 'win32')('produces valid self-contained shell hooks and lets upgrades pass without Python', () => {
  for (const script of [createLinuxVoiceBeforeRemoveScript(), createLinuxVoiceAfterRemoveScript()]) {
    execFileSync('/bin/sh', ['-n'], { input: script })
  }
  const before = createLinuxVoiceBeforeRemoveScript()
  expect(execFileSync('/bin/sh', ['-s', '--', 'upgrade'], { input: before }).toString()).toBe('')
  expect(before).toContain('remove)')
})

it.skipIf(process.platform === 'win32')('guards removal and cleans only marked DEB voice data in disposable homes', () => {
  const tests = fileURLToPath(new URL('./linux-voice-cleanup.test.py', import.meta.url))
  execFileSync('/usr/bin/python3', ['-B', tests], { encoding: 'utf8', timeout: 15_000 })
})
