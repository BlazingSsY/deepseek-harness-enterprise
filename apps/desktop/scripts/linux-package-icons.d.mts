/** Standard sizes present in the Kylin V10 hicolor theme index. */
export const LINUX_ICON_SIZES: readonly number[]

/**
 * Replace the build-owned icon directory with readable PNGs from the official artwork.
 * A failure stops packaging; a later call replaces any incomplete staging output.
 * @param source Official square PNG artwork.
 * @param directory Target-owned staging directory on a POSIX filesystem.
 * @returns Resolves after all icon sizes and Unix modes are verified.
 */
export function prepareLinuxPackageIcons(source: string, directory: string): Promise<void>
