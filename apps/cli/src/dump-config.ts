/**
 * Config-dump entry for `dsh --profile <name> --dump-config`: compose the
 * profile's patch layers through the include plugin's patch algorithm without
 * booting or evaluating `!!js`, with one source layer per bundle, the
 * profile's own patch file, and each `--patch` overlay.
 * @module @deepseek-ai/dsh/dump-config
 */

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  buildSystemPolicyPatchLayer,
  composeEntries,
  loadOptionalPatches,
  loadOverlayPatches,
  renderConfigDump,
  type ConfigDumpLayer,
  type Profile,
  type SystemPolicy,
} from '@deepseek-ai/dsh-app-boot'
import {
  homePatchPath,
  isSystemPolicyProfile,
  prepareProfile,
  PROFILE_ROOT_FILENAME,
  readClientSystemPolicy,
} from './profile-boot.ts'

const NAME = 'dsh'

function resolveDumpSystemPolicy(profileName: string, policy?: SystemPolicy): SystemPolicy | undefined {
  if (policy !== undefined) return policy
  return isSystemPolicyProfile(profileName) ? readClientSystemPolicy() : undefined
}

function formatSystemPolicySummary(policy: SystemPolicy): string {
  const allowedModels = policy.allowedModelIds === undefined
    ? 'unrestricted'
    : policy.allowedModelIds.length === 0
      ? '[]'
      : policy.allowedModelIds.join(', ')
  const allowedPresets = policy.allowedPermissionPresets === undefined
    ? 'unrestricted'
    : policy.allowedPermissionPresets.join(', ')
  return [
    '# == systemPolicy (read-only)',
    `# source: ${policy.source}`,
    `# sourcePath: ${policy.sourcePath}`,
    `# lockedGatewayBase: ${policy.lockedGatewayBase ?? 'none'}`,
    `# allowedModelIds: ${allowedModels}`,
    `# allowedPermissionPresets: ${allowedPresets}`,
    `# lockedApprovalPolicy: ${policy.lockedApprovalPolicy ?? 'none'}`,
    '',
  ].join('\n')
}

/**
 * Format a profile composition with comments naming each source file, patch layer,
 * and an optional read-only system-policy summary.
 * @param loaded - prepared profile and parsed bundle and profile patches.
 * @param defaultOnly - omit the profile's user layer and `--patch` overlays.
 * @param patches - `--patch` overlay paths, in argv order.
 * @param policy - optional explicit system policy; defaults to the profile's resolved policy when governed.
 * @returns deterministic YAML document with comment-only policy metadata.
 */
export function formatConfigDump(
  loaded: Profile,
  defaultOnly: boolean,
  patches: readonly string[],
  policy?: SystemPolicy,
): string {
  const resolvedPolicy = resolveDumpSystemPolicy(loaded.name, policy)
  const layers = collectConfigDumpLayers(loaded, defaultOnly, patches, resolvedPolicy)
  // The dump anchors on the same empty root file the boot includes.
  const body = renderConfigDump(NAME, join(loaded.dir, PROFILE_ROOT_FILENAME), layers)
  if (resolvedPolicy === undefined) return body
  return `${body}${formatSystemPolicySummary(resolvedPolicy)}`
}

/* v8 ignore start -- built-bin acceptance drives this boot-free dispatch */
/**
 * Print a profile composition with comments naming each source file and patch layer.
 * @param profile - the profile name.
 * @param defaultOnly - omit the profile's user layer and `--patch` overlays
 * (the recovery diagnostic for a broken `cordis.patch.yml`, which is then
 * never parsed).
 * @param patches - `--patch` overlay paths, in argv order.
 * @param fromDefaultProfile - shipped template that replaces the profile before loading it.
 */
export function runDumpConfig(
  profile: string,
  defaultOnly: boolean,
  patches: readonly string[],
  fromDefaultProfile?: string,
): void {
  const loaded = prepareProfile(profile, !defaultOnly, fromDefaultProfile)
  process.stdout.write(formatConfigDump(loaded, defaultOnly, patches))
}
/* v8 ignore stop */

/**
 * Read dump layers in bundle, profile, home, argv, then optional system-policy order without composing them.
 * @param loaded - prepared profile and parsed bundle and profile patches.
 * @param defaultOnly - omit profile, home, and argv layers without reading their files.
 * @param patches - overlay paths relative to the invoking directory, in argv order.
 * @param policy - optional explicit system policy; defaults to the profile's resolved policy when governed.
 * @returns the labeled layers shared by YAML and schema dumps.
 */
export function collectConfigDumpLayers(
  loaded: Profile,
  defaultOnly: boolean,
  patches: readonly string[],
  policy?: SystemPolicy,
): ConfigDumpLayer[] {
  const layers: ConfigDumpLayer[] = loaded.layers.map(layer => ({
    label: layer.packageName,
    patches: layer.patches,
  }))
  if (!defaultOnly) {
    if (existsSync(loaded.patchPath)) {
      layers.push({ label: loaded.patchPath, patches: loaded.patches })
    }
    const homePatchFile = homePatchPath()
    const homePatches = loadOptionalPatches(NAME, homePatchFile)
    if (homePatches !== undefined) {
      layers.push({ label: homePatchFile, patches: homePatches })
    }
    for (const file of patches) {
      const absolute = resolve(file)
      layers.push({ label: absolute, patches: loadOverlayPatches(NAME, absolute) })
    }
  }
  const resolvedPolicy = resolveDumpSystemPolicy(loaded.name, policy)
  if (resolvedPolicy !== undefined) {
    const composed = composeEntries(layers.map(layer => layer.patches), () => {})
    const policyPatches = buildSystemPolicyPatchLayer(composed, resolvedPolicy, loaded.dir)
    layers.push({
      label: `system-policy (${resolvedPolicy.sourcePath})`,
      patches: policyPatches,
    })
  }
  return layers
}
