/** Public dsh commands using the immutable runtime carried by the Desktop installation. */

import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { runCli } from '@deepseek-ai/dsh/lib/bin.js'
import { installOfficeEngineResolution, runtimeArchivePath } from './office-engine.ts'

function runtimeSupportDirectory(runtimeDir: string): string {
  const parent = dirname(runtimeDir)
  const application = runtimeArchivePath(runtimeDir) ?? (basename(parent) === 'app' ? parent : runtimeDir)
  return join(dirname(application), 'runtime')
}

/**
 * Run the ordinary CLI with Desktop's bundled package manager and reserved-profile plugin access.
 * @param runtimeDir - Production DSH package tree, prepared or packaged in an app directory or ASAR archive.
 * @param supportDir - Runtime support directory beside the prepared tree, app directory, or ASAR archive.
 * @returns Completion of the selected CLI command; profile plugins own their process lifetime.
 */
export async function runDesktopCli(runtimeDir: string, supportDir: string = runtimeSupportDirectory(runtimeDir)): Promise<void> {
  installOfficeEngineResolution(runtimeDir)
  process.env.DSH_DESKTOP_ENTERPRISE_CONFIG ??= join(supportDir, 'enterprise', 'enterprise.json')
  process.env.DSH_DESKTOP_SYSTEM_POLICY ??= join(supportDir, 'enterprise', 'policy.yml')
  await runCli({
    manageDesktopProfile: true,
    packageManager: {
      command: process.execPath,
      args: ['--expose-internals', join(supportDir, 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        DSH_DESKTOP_NODE_EXECUTABLE: process.execPath,
        PATH: `${join(supportDir, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
      },
    },
  })
}

if (import.meta.main) {
  if (process.platform === 'win32') {
    const { installWindowsCliSignals } = await import('./windows-cli-signals.ts')
    await installWindowsCliSignals()
  }
  const runtimeDir = resolve(import.meta.dirname, '../../../..')
  await runDesktopCli(runtimeDir)
}
