/** Artifact naming and Debian iteration without changing the application version used by plugins. */
export interface KylinDistributionVersion {
  readonly artifactVersion: string
  readonly revision?: number
  readonly buildNumber?: string
}

/**
 * Resolve an optional positive distribution revision without changing application compatibility.
 * @param applicationVersion Version declared by the application manifests.
 * @param env Build environment; an absent revision preserves legacy artifact names.
 * @returns Artifact version and optional distribution fields.
 */
export function resolveKylinDistributionVersion(applicationVersion: string, env?: NodeJS.ProcessEnv): KylinDistributionVersion
