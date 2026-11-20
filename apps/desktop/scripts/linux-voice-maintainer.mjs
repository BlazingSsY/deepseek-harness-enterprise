/** Build self-contained Debian lifecycle hooks for isolated user voice models. */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)

function cleanupProgram(stage) {
  const program = readFileSync(new URL('./linux-voice-cleanup.py', import.meta.url), 'utf8')
  return `/usr/bin/python3 - '${stage}' "$1" <<'DSH_VOICE_CLEANUP_PY'
${program}DSH_VOICE_CLEANUP_PY
`
}

/**
 * Build a prerm script that refuses removal while the installed client runs.
 * @returns FPM before-remove script; upgrades and reinstalls pass unchanged.
 */
export function createLinuxVoiceBeforeRemoveScript() {
  return `#!/bin/sh
case "$1" in
  remove) ;;
  *) exit 0 ;;
esac
if [ ! -x /usr/bin/python3 ]; then
  echo 'DeepSeek Harness: python3 is required to check running applications before uninstalling.' >&2
  exit 1
fi
${cleanupProgram('before-remove')}`
}

/**
 * Extend electron-builder's current postrm without replacing its cleanup behavior.
 * @returns FPM after-remove template with a self-contained Python cleanup program.
 */
export function createLinuxVoiceAfterRemoveScript() {
  const builderRoot = dirname(require.resolve('app-builder-lib/package.json'))
  const original = readFileSync(join(builderRoot, 'templates/linux/after-remove.tpl'), 'utf8')
  return `${original.trimEnd()}

case "$1" in
  remove|purge)
    if [ -x /usr/bin/python3 ]; then
${cleanupProgram('after-remove')}      if [ "$?" -ne 0 ]; then
        echo 'DeepSeek Harness: voice cleanup was incomplete; retained data can be removed from the application settings.' >&2
      fi
    else
      echo 'DeepSeek Harness: python3 is unavailable; voice models were retained.' >&2
    fi
    ;;
esac
exit 0
`
}
