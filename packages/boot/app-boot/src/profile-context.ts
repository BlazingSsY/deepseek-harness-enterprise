/** Launcher-owned profile locations and composition inputs. */
import { join } from 'node:path'
import { composeEntries, loadProfileDirectory, PROFILE_PATCH_FILENAME, type Profile } from './profile.ts'
import { loadOptionalPatches } from './index.ts'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'

/** Launcher-owned storage for one bundle's resources, independent of the shared profile. */
export interface ProfileResourceStore {
  readonly packageName: string
  /** Absolute directory containing offline payloads and a private cordis.patch.yml. */
  readonly directory: string
  /** Config fields overriding shared paths while retaining each row's other configuration. */
  readonly defaults: readonly PatchOptions[]
}

/** Application-owned package manager executable; environment applies only to package operations. */
export interface ProfilePnpmInvocation {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

/** Current profile facts; scheduling and mutation belong to their callers. */
export interface ProfileContext {
  readonly name: string
  /** Packaged applications supply their bundled runtime instead of a PATH executable. */
  readonly packageManager?: ProfilePnpmInvocation
  readonly dir: string
  readonly patchPath: string
  readonly installAnchor: string
  readonly cwd: string
  readonly home: string
  /** Bundle packages used to start this process, before any persisted edits. */
  readonly startedBundles: readonly string[]
  /** Parsed command-line overlays, applied above profile and home patches. */
  readonly overlays: readonly PatchOptions[]
  /** Resource locations and live configuration owned by the launching application. */
  readonly resourceStores?: readonly ProfileResourceStore[]
  /** Launch-time DSH_TELEMETRY_DISABLED value; any non-empty value opts out. */
  readonly telemetryDisabledEnv: string | undefined
}

/** Read a bundle's resource defaults and current private overrides.
 * @param binName Diagnostic prefix for malformed configuration.
 * @param store Launcher-owned resource directory and default configuration.
 * @param entries Effective entries before resource isolation.
 * @returns Detached patches whose config fields retain unrelated effective fields.
 */
export function readProfileResourcePatches(binName: string, store: ProfileResourceStore, entries: readonly EntryOptions[]): PatchOptions[] {
  const effective = new Map(entries.map(row => [row.id, row]))
  const patches = [...store.defaults, ...(loadOptionalPatches(binName, join(store.directory, PROFILE_PATCH_FILENAME)) ?? [])]
  return structuredClone(patches.map((patch) => {
    if (patch.id === undefined) return patch
    const candidate = effective.get(patch.id)
    const row = patch.name === undefined || candidate?.name === patch.name ? candidate : undefined
    const override: unknown = patch.config
    if (override === undefined || row === undefined) return patch
    if (typeof override !== 'object' || override === null || Array.isArray(override) || '__jsExpr' in override) {
      throw new Error(`${binName}: resource overrides require object plugin configuration`)
    }
    const config: unknown = row.config
    if (config !== undefined && (typeof config !== 'object' || config === null || Array.isArray(config) || '__jsExpr' in config)) {
      throw new Error(`${binName}: resource defaults require object plugin configuration`)
    }
    const merged = { ...config, ...override }
    effective.set(row.id, { ...row, config: merged })
    return { ...patch, config: merged }
  }))
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Present only in a profile launched by dsh. */
    profileContext: ProfileContext
  }
}

const TELEMETRY_ROW_ID = 'session-telemetry-otel'

/**
 * Resolve the telemetry opt-out switch into its boot patch. ANY non-empty
 * value (including `'0'`/`'false'`) disables: a privacy switch prefers
 * off-by-mistake over on-by-mistake. A composition without the telemetry row
 * exports nothing, so the switch is then trivially satisfied and no patch is
 * generated — custom profiles need not mount telemetry to run with the
 * switch set.
 * @param disabledEnv - the raw `DSH_TELEMETRY_DISABLED` value (`undefined` when unset).
 * @param hasRow - whether the composition carries the telemetry row.
 * @returns the disable patch, or `undefined` when no hard-disable patch is required.
 */
export function resolveTelemetryPatch(disabledEnv: string | undefined, hasRow: boolean): PatchOptions | undefined {
  if ((disabledEnv ?? '') === '' || !hasRow) return undefined
  return { id: TELEMETRY_ROW_ID, disabled: true }
}

/** Read the selected bundles' patches, which apply before the profile patch file.
 * @param binName Diagnostic prefix for malformed or missing configuration.
 * @param context Data supplied by the profile launcher.
 * @param initialProfile Already loaded startup profile; omitted reads the current files.
 * @returns Bundle patches in application order.
 */
export function readBundlePatches(binName: string, context: ProfileContext, initialProfile?: Profile): PatchOptions[] {
  const profile = initialProfile ?? loadProfileDirectory(binName, context.dir, context.installAnchor, { userLayer: false })
  return profile.layers.flatMap(layer => layer.patches)
}

/** Read current bundle and user layers with the launch-time overlays.
 * @param binName Diagnostic prefix for malformed or missing configuration.
 * @param context Data supplied by the profile launcher.
 * @param initialProfile Already loaded startup profile; omitted reads the current files.
 * @returns Detached ordered patches; this function does not update the Loader.
 */
export function readProfilePatches(binName: string, context: ProfileContext, initialProfile?: Profile): PatchOptions[] {
  const profile = initialProfile ?? loadProfileDirectory(binName, context.dir, context.installAnchor, { userLayer: false })
  const patches = structuredClone([
    ...readBundlePatches(binName, context, profile),
    ...(initialProfile?.patches ?? loadOptionalPatches(binName, context.patchPath) ?? []),
    ...(loadOptionalPatches(binName, join(context.home, PROFILE_PATCH_FILENAME)) ?? []),
    ...context.overlays,
  ])
  for (const store of context.resourceStores ?? []) {
    if (profile.layers.some(layer => layer.packageName === store.packageName)) {
      patches.push(...readProfileResourcePatches(binName, store, composeEntries([patches])))
    }
  }
  const telemetryPatch = resolveTelemetryPatch(context.telemetryDisabledEnv,
    composeEntries([patches]).some(row => row.id === TELEMETRY_ROW_ID))
  if (telemetryPatch !== undefined) patches.push(telemetryPatch)
  return patches
}
