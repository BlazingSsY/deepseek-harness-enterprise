/** Keep Kylin distribution revisions independent from the exact application version used by plugins. */

/**
 * Resolve the fixed `-kylin` or optional positive distribution revision without changing application compatibility.
 * @param {string} applicationVersion Version declared by the application manifests.
 * @param {NodeJS.ProcessEnv} env Build environment; an absent or empty revision selects the fixed `-kylin` tag.
 * @returns {import('./kylin-distribution-version.mjs').KylinDistributionVersion} Artifact version, Debian iteration, and optional distribution revision.
 */
export function resolveKylinDistributionVersion(applicationVersion, env = process.env) {
  const value = env.DSH_KYLIN_REVISION
  if (value === undefined || value === '') {
    return { artifactVersion: `${applicationVersion}-kylin`, buildNumber: 'kylin' }
  }
  if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('Kylin distribution: DSH_KYLIN_REVISION must be empty or a positive safe integer without whitespace or leading zeroes')
  }
  return {
    artifactVersion: `${applicationVersion}-kylin.${value}`,
    revision: Number(value),
    buildNumber: `kylin.${value}`,
  }
}
