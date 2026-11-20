/**
 * Make the staged application readable and traversable, retaining owner-executable files.
 * AppleDouble/Finder metadata is removed; symlink targets are never modified.
 * @param root Build-owned staging directory on a POSIX filesystem.
 * @returns Resolves after verifying that the filesystem retained every requested mode.
 */
export function normalizeLinuxPackagePermissions(root: string): Promise<void>
