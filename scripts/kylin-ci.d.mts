/** Immutable dispatch inputs and byte records for native Kylin build artifacts. */

/**
 * Validate dispatch text before using it as a Git revision or distribution filename.
 * @param sourceCommit Complete lowercase Git commit id.
 * @param revision Optional positive decimal distribution revision; empty uses fixed `-kylin`.
 * @returns Validated immutable build inputs.
 */
export function parseKylinCiInputs(sourceCommit: string | undefined, revision?: string): {
  sourceCommit: string
  revision: string
}

/**
 * Resolve the three files required from one native desktop build.
 * @param version Application manifest version.
 * @param arch Native Linux architecture.
 * @param revision Optional validated distribution revision; empty uses fixed `-kylin`.
 * @returns AppImage, DEB, and portable AppImage archive filenames; unsupported architectures and unsafe versions fail.
 */
export function kylinCiArtifactNames(version: string, arch: string, revision?: string): string[]

/**
 * Read exact output bytes after all build checks complete; missing or linked files fail.
 * @param directory Target-owned artifact directory.
 * @param names Expected basenames from kylinCiArtifactNames.
 * @returns SHA-256 and size for each required file.
 */
export function inspectKylinCiArtifacts(directory: string, names: readonly string[]): Promise<Array<{
  name: string
  bytes: number
  sha256: string
}>>

/**
 * Require the retained build record to identify the source and exact files being tested.
 * @param record Parsed build record.
 * @param expected Current source and target.
 * @param assets Checksums read from the final files.
 * @param appImageQualified Whether the prior AppImage GUI stage must already have passed.
 * @returns Mismatched, incomplete or already qualified records throw.
 */
export function verifyKylinGuiInputs(record: unknown, expected: {
  sourceCommit: string
  revision?: string | undefined
  arch: string
  version: string
  lockfileSha256: string
}, assets: Array<{ name: string; bytes: number; sha256: string }>, appImageQualified?: boolean): void
