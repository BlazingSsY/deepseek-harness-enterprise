/**
 * Pure system-policy contracts and Cordis Context augmentation installed
 * before enterprise profile plugins mount.
 */

import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'

/** Whether the active system policy came from embedded defaults or an admin override file. */
export type SystemPolicySource = 'embedded' | 'override'

/** Plugin lock rule extracted from the active system policy. */
export interface LockedPluginRule {
  /** Target plugin entry id. */
  readonly id: string
  /** Optional package specifier matched across inserted or nested rows. */
  readonly moduleName?: string
  /** Forced disabled state (`true` keeps the plugin off; `false` prevents user patches from disabling it). */
  readonly disabled: boolean
}

/** Frozen system policy installed before enterprise profile plugins mount. */
export interface SystemPolicy {
  /** Whether the policy came from embedded defaults or an admin override file. */
  readonly source: SystemPolicySource
  /** Filesystem path of the policy file that produced this snapshot. */
  readonly sourcePath: string
  /** Sanitized Loader patches enforced above profile and user patch layers. */
  readonly patches: readonly PatchOptions[]
  /** Plugin lock rules extracted from {@link patches}. */
  readonly lockedPlugins: readonly LockedPluginRule[]
  /** Locked config paths keyed by profile entry namespace id. */
  readonly lockedConfigPaths: Readonly<Record<string, readonly (readonly string[])[]>>
  /** Permitted permission preset names when restricted by policy, or `undefined` when unconstrained. */
  readonly allowedPermissionPresets: readonly string[] | undefined
  /** Locked default approval policy when enforced by policy, or `undefined` when unconstrained. */
  readonly lockedApprovalPolicy: string | undefined
  /** Locked intranet gateway base URL overriding embedded/deploy config, or `undefined` when unconstrained. */
  readonly lockedGatewayBase: string | undefined
  /** Permitted intranet model ids when restricted by policy, or `undefined` when unconstrained. */
  readonly allowedModelIds: readonly string[] | undefined
  /**
   * Find the locking rule that governs a plugin entry by id or package specifier.
   * @param id - Loader entry id without any leading `include:` prefix.
   * @param moduleName - optional package specifier or module path of the entry.
   * @returns the matching lock rule, or `undefined` when the plugin is unlocked.
   */
  isPluginLocked(id: string, moduleName?: string): LockedPluginRule | undefined
  /**
   * Check whether a configuration path within a plugin namespace is locked by policy.
   * @param ns - profile entry namespace id.
   * @param path - config path segments from the namespace root.
   * @returns `true` when the path (or an ancestor path) is governed by policy.
   */
  isConfigPathLocked(ns: string, path: readonly string[]): boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Frozen system policy installed before enterprise profile plugins mount. */
    systemPolicy?: SystemPolicy
  }
}
