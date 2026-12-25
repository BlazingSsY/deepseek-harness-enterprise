/**
 * Write the validated configuration and embedded default system policy for one prepared Linux target.
 * @param runtime Prepared target runtime directory.
 * @param env Packaging inputs supplied by the operator.
 * @param localPath Optional local configuration file location.
 * @param policyPath Optional source path for the embedded default system policy.
 * @returns Resolves after the complete resources replace the previous files.
 */
export function writeEnterpriseEmbedResources(
  runtime: string,
  env: NodeJS.ProcessEnv,
  localPath: string,
  policyPath?: string,
): Promise<void>

/**
 * Validate the installation resource before and after assembly.
 * @param runtime Runtime directory holding the resource.
 * @param preparedRuntime Original target runtime for installed-copy comparison.
 * @returns Resolves when validation and any requested comparison succeed.
 */
export function verifyEnterpriseEmbedResources(runtime: string, preparedRuntime?: string): Promise<void>
