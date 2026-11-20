/** Early Linux compatibility selection shared by display and storage initialization. */
import type { App, CommandLine } from 'electron'
import { accessSync, constants, readFileSync } from 'node:fs'
import { errorCode } from './node-error-code.ts'

/** Caller-owned process facts; the optional reader keeps OS detection outside global test state. */
export interface LinuxCompatibilityOptions {
  readonly platform: NodeJS.Platform
  readonly isPackaged: boolean
  readonly environment: NodeJS.ProcessEnv
  readonly readOsRelease?: () => string
}

/** A failed optional OS probe leaves compatibility disabled and must remain visible to the caller. */
export interface LinuxCompatibility {
  readonly enabled: boolean
  readonly mode: 'auto' | 'off' | 'on'
  readonly detectionError?: unknown
}

/** Electron methods used synchronously before ready; no renderer or sandbox settings are changed. */
export type LinuxGraphicsApplication = Pick<App, 'isReady' | 'disableHardwareAcceleration'> & {
  readonly commandLine: Pick<CommandLine, 'hasSwitch' | 'appendSwitch'>
}

/**
 * Identify Galaxy Kylin V10 by os-release ID and VERSION_ID, never by a marketing name.
 * @param osRelease - Contents of /etc/os-release.
 * @returns Whether the release identifies Kylin V10, excluding Ubuntu Kylin and other versions.
 */
export function isKylinV10(osRelease: string): boolean {
  const fields = new Map<string, string>()
  for (const raw of osRelease.split(/\r?\n/u)) {
    const field = /^(ID|VERSION_ID)=(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9._-]+))$/u.exec(raw.trim())
    const key = field?.[1]
    const value = field?.[2] ?? field?.[3] ?? field?.[4]
    if (key !== undefined && value !== undefined) fields.set(key, value)
  }
  return fields.get('ID')?.toLowerCase() === 'kylin' && /^v?10(?:\.\d+)*$/iu.test(fields.get('VERSION_ID') ?? '')
}

/**
 * Resolve one shared compatibility decision for a packaged Linux process.
 * @param options - Process facts and the optional synchronous OS-release reader.
 * @returns Disabled auto mode outside packaged Linux; read failures are returned for caller reporting.
 */
export function resolveLinuxCompatibility(options: LinuxCompatibilityOptions): LinuxCompatibility {
  if (options.platform !== 'linux' || !options.isPackaged) return { enabled: false, mode: 'auto' }
  const mode = options.environment.DSH_LINUX_COMPATIBILITY ?? 'auto'
  if (mode !== 'auto' && mode !== 'off' && mode !== 'on') {
    throw new Error('DSH_LINUX_COMPATIBILITY must be auto, off, or on')
  }
  if (mode !== 'auto') return { enabled: mode === 'on', mode }
  let osRelease: string
  try { osRelease = (options.readOsRelease ?? (() => readFileSync('/etc/os-release', 'utf8')))() }
  catch (detectionError) { return { enabled: false, mode, detectionError } }
  return { enabled: isKylinV10(osRelease), mode }
}

/**
 * Apply compatible graphics defaults synchronously before Electron ready, preserving explicit switches.
 * Implicit X11 prefers GTK3; disable its independent GL probe unless the user chose a toolkit setting.
 * @param app - Electron application methods.
 * @param compatibility - Shared decision from resolveLinuxCompatibility.
 * @param environment - Process environment containing the available DISPLAY.
 * @param arguments_ - Original launch arguments, defaulting to process.argv after the executable.
 * Electron's implicit Ozone switch is not a user override.
 */
export function applyLinuxGraphicsCompatibility(app: LinuxGraphicsApplication,
  compatibility: LinuxCompatibility, environment: NodeJS.ProcessEnv, arguments_: readonly string[] = process.argv.slice(1)): void {
  if (!compatibility.enabled) return
  if (app.isReady()) throw new Error('Linux graphics compatibility must be applied before Electron is ready')
  const separator = arguments_.indexOf('--')
  const switches = separator === -1 ? arguments_ : arguments_.slice(0, separator)
  const explicitDisplay = switches.some(argument => /^--ozone-platform(?:-hint)?(?:=|$)/u.test(argument))
  const useX11 = Boolean(environment.DISPLAY?.trim()) && !explicitDisplay
  if (useX11 && environment.GDK_GL === undefined && !app.commandLine.hasSwitch('gtk-version')) environment.GDK_GL = 'disable'
  const gpuSwitches = ['enable-gpu', 'disable-gpu', 'use-gl', 'use-angle', 'ignore-gpu-blocklist']
  if (!gpuSwitches.some(flag => app.commandLine.hasSwitch(flag))) app.disableHardwareAcceleration()
  if (useX11) app.commandLine.appendSwitch('ozone-platform', 'x11')
}

/**
 * Keep GSettings process-local when the selected runtime directory cannot be written.
 * Unexpected probe failures propagate unchanged; callers own visible startup reporting.
 * @param compatibility - Shared Linux compatibility decision.
 * @param environment - Mutable environment; existing backend and runtime-directory choices are retained.
 * @param assertRuntimeWritable - Synchronous access probe, defaulting to fs.accessSync with W_OK.
 */
export function applyLinuxSettingsCompatibility(compatibility: LinuxCompatibility, environment: NodeJS.ProcessEnv,
  assertRuntimeWritable: (directory: string) => void = (directory) => { accessSync(directory, constants.W_OK) }): void {
  const runtimeDirectory = environment.XDG_RUNTIME_DIR
  if (!compatibility.enabled || environment.GSETTINGS_BACKEND !== undefined || !runtimeDirectory) return
  try { assertRuntimeWritable(runtimeDirectory) }
  catch (error) {
    if (['EACCES', 'EROFS', 'EPERM', 'ENOENT'].includes(errorCode(error) ?? '')) {
      environment.GSETTINGS_BACKEND = 'memory'
      return
    }
    throw error
  }
}
