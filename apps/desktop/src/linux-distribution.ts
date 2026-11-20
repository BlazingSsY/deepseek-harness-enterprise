/** Identify a packaged Linux distribution and its persistent AppImage launcher. */
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { errorCode } from './node-error-code.ts'

/** Facts captured by the Electron shell before startup. */
export interface LinuxDesktopDistributionInput {
  readonly executablePath: string
  readonly appImagePath: string | undefined
}

/** DEB has no AppImage launcher; extracted images retain their AppRun entrypoint. */
export type LinuxDesktopDistribution =
  | { readonly edition: 'deb'; readonly appImagePath: undefined }
  | { readonly edition: 'appimage'; readonly appImagePath: string }

/**
 * Resolve the package edition before selecting voice storage or menu identity.
 * An inherited launcher wins, including a persistent compatibility script.
 * Otherwise only an executable AppRun beside the real binary and the package's
 * AppImage desktop marker identify an extracted image. Missing markers mean DEB;
 * unexpected filesystem errors propagate instead of selecting another edition.
 * @param input - Actual Electron executable and inherited APPIMAGE, absent or empty for direct extracted launches.
 * @returns The edition and its AppImage launcher when present.
 */
export function resolveLinuxDesktopDistribution(input: LinuxDesktopDistributionInput): LinuxDesktopDistribution {
  if (input.appImagePath) return { edition: 'appimage', appImagePath: input.appImagePath }
  try {
    const root = dirname(realpathSync(input.executablePath))
    const appRun = join(root, 'AppRun')
    const launcher = lstatSync(appRun)
    if (!launcher.isFile() || (launcher.mode & 0o111) === 0) return { edition: 'deb', appImagePath: undefined }
    accessSync(appRun, constants.X_OK)
    const entry = readFileSync(join(root, 'deepseek-harness.desktop'), 'utf8')
    let desktopEntry = false
    for (const raw of entry.split(/\r?\n/u)) {
      const line = raw.trim()
      if (line.startsWith('[')) desktopEntry = line === '[Desktop Entry]'
      if (desktopEntry && line === 'StartupWMClass=deepseek-harness-appimage') {
        return { edition: 'appimage', appImagePath: appRun }
      }
    }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(errorCode(error) ?? '')) throw error
  }
  return { edition: 'deb', appImagePath: undefined }
}
