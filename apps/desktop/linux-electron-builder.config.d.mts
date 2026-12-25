import type { Configuration, Metadata } from 'app-builder-lib'

/** Linux assembly fields shared by electron-builder and artifact qualification. */
export interface LinuxElectronBuilderConfig extends Configuration {
  readonly extraMetadata: Metadata & { readonly desktopName: string; readonly dshDesktopAppId: string }
  readonly beforePack: () => Promise<void>
  readonly afterPack: (context: { readonly appOutDir: string }) => Promise<void>
}

/**
 * Map one prepared Linux target into the DEB and AppImage application payload.
 * @param env Target environment shared with runtime preparation.
 * @param preparedRoot Alternate prepared target root; ordinary builds use their target-owned directory.
 * @returns Linux assembly configuration.
 */
export function createLinuxElectronBuilderConfig(env?: NodeJS.ProcessEnv, preparedRoot?: string): LinuxElectronBuilderConfig

declare const linuxElectronBuilderConfig: LinuxElectronBuilderConfig
export default linuxElectronBuilderConfig
