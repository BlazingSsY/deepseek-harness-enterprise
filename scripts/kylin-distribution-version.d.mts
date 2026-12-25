/** Artifact naming and Debian iteration without changing the application version used by plugins. */
export interface KylinDistributionVersion {
  readonly artifactVersion: string
  readonly buildNumber: string
  readonly revision?: number
}

/**
 * Resolve the fixed `-kylin` or optional positive distribution revision without changing application compatibility.
 * @param applicationVersion Version declared by the application manifests.
 * @param env Build environment; an absent or empty revision selects the fixed `-kylin` tag.
 * @returns Artifact version, Debian iteration, and optional distribution revision.
 */
export function resolveKylinDistributionVersion(applicationVersion: string, env?: NodeJS.ProcessEnv): KylinDistributionVersion
