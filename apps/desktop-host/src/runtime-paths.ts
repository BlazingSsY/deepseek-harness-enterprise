/** Shared Desktop runtime directory derivation for packaged ASAR, unpacked Linux, and prepared layouts. */

import { basename, dirname, join } from 'node:path'

/**
 * Locate the archive containing a packaged runtime.
 * @param runtimeDir - Prepared or ASAR-contained runtime directory.
 * @returns Parent archive path, or undefined for a prepared or unpacked directory.
 */
export function runtimeArchivePath(runtimeDir: string): string | undefined {
  const parent = dirname(runtimeDir)
  return basename(parent) === 'app.asar' ? parent : undefined
}

/**
 * Locate the external Desktop runtime directory paired with a prepared or packaged runtime.
 * @param runtimeDir - Prepared, unpacked (`resources/app/dsh`), or ASAR (`resources/app.asar/dsh`) runtime directory.
 * @returns External `runtime` directory beside the application container (`resources/runtime`) or prepared directory.
 */
export function desktopSupportDir(runtimeDir: string): string {
  const parent = dirname(runtimeDir)
  const parentName = basename(parent)
  if (parentName === 'app.asar' || parentName === 'app') {
    return join(dirname(parent), 'runtime')
  }
  return join(parent, 'runtime')
}

/**
 * Resolve the primary-runtime directory for the Desktop Host process.
 * @param runtimeDir - Prepared, unpacked, or ASAR-contained runtime directory passed to the Host.
 * @param explicitPrimaryRuntime - Optional explicit primary-runtime path supplied on the command line.
 * @returns Explicit path when non-empty, otherwise `primary-runtime` inside {@link desktopSupportDir}.
 */
export function resolveDesktopPrimaryRuntime(runtimeDir: string, explicitPrimaryRuntime?: string): string {
  return explicitPrimaryRuntime || join(desktopSupportDir(runtimeDir), 'primary-runtime')
}
