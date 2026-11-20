/** Keep Kylin distribution revisions independent from the exact application version used by plugins. */

/**
 * Resolve an optional positive distribution revision without changing application compatibility.
 * @param {string} applicationVersion Version declared by the application manifests.
 * @param {NodeJS.ProcessEnv} env Build environment; an absent revision preserves legacy artifact names.
 * @returns {import('./kylin-distribution-version.mjs').KylinDistributionVersion} Artifact version and optional distribution fields.
 */
export function resolveKylinDistributionVersion(applicationVersion, env = process.env) {
  const value = env.DSH_KYLIN_REVISION
  if (value === undefined) return { artifactVersion: applicationVersion }
  if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('Kylin distribution: DSH_KYLIN_REVISION must be a positive safe integer without whitespace or leading zeroes')
  }
  return { artifactVersion: `${applicationVersion}-kylin.${value}`, revision: Number(value), buildNumber: `kylin.${value}` }
}
