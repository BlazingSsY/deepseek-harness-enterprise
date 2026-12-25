/**
 * Client configuration values and atomic write operations.
 */

import type { SettingsNamespaceView, SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'

/** Policy lock metadata attached to one settings field path. */
export type LockedFieldInfo = NonNullable<SettingsNamespaceView['lockedFields']>[string]

/** Read-only map of policy-locked field paths to their effective value and source. */
export type LockedFieldsMap = Readonly<Record<string, LockedFieldInfo>>

/** Client-side sync state of one settings namespace. */
export interface ConfigFormSnapshot<T> {
  /**
   * `loading` until the first accepted section, `ready` while one stands, and
   * `unavailable` when the namespace is not exposed to this client.
   */
  status: 'loading' | 'ready' | 'unavailable'
  /** Last accepted schema-resolved section; undefined before the first acceptance. */
  value: T | undefined
  /**
   * Composition layer the Host resolved {@link value} over, when the owning
   * plugin declared one. What a field reverts to once cleared.
   */
  base: unknown
  /**
   * Raw user layer as stored, when one exists. A field's PRESENCE here is what
   * marks it overridden — an override whose value equals the composition
   * default is still an override, and comparing values could not see it.
   */
  user: unknown
  /** Namespace revision fencing the next write; undefined before the first Host view. */
  revision: number | undefined
  /** Whether the Host document accepts writes. */
  writable: boolean
  /** Policy-locked field metadata keyed by dotted path within this namespace. */
  lockedFields?: LockedFieldsMap
  /**
   * Check whether a dotted field path (or any ancestor path) is locked by system policy.
   * @param field - dotted field path inside the namespace.
   * @returns true when the field is policy-locked.
   */
  isFieldLocked?: (field: string) => boolean
  /**
   * Localized refusal text when the latest write failed with `settings/policy-locked`;
   * null or undefined otherwise.
   */
  policyLockedError?: string | null
}

/**
 * Accepted values and serialized writes shared by editors of one Host entry.
 */
export interface ConfigForm<T> {
  /** @returns the current sync snapshot (stable reference until the next change). */
  getSnapshot(): ConfigFormSnapshot<T>
  /**
   * Observe snapshot replacements.
   * @param listener - invoked after each snapshot change.
   * @returns the disposer removing this listener.
   */
  subscribe(listener: () => void): () => void
  /**
   * Queue one atomic namespace mutation. All operations share one revision
   * fence, Host validation, and recovery read. Supplying
   * `expectedRevision` preserves an earlier read as the fence instead of using
   * the latest queued or mirrored revision.
   * @param ops - ordered field operations copied when queued.
   * @param expectedRevision - optional fixed revision read by the domain editor.
   * @returns true for Host acceptance, false for refusal or skipped writes, after any latest-write recovery.
   * Transport failures reject.
   */
  mutate(ops: readonly SettingsPathOpView[], expectedRevision?: number): Promise<boolean>
  /**
   * Queue one field write. Rapid writes preserve mutation order, each carries
   * the latest known namespace revision, and only the latest settlement may
   * publish; a Host-refused latest write reloads Host state instead.
   * @param field - scalar field inside the namespace section.
   * @param value - JSON-shaped value selected by the user.
   * @returns true for Host acceptance, false for refusal or skipped writes, after any latest-write recovery.
   * Transport failures reject.
   */
  set(field: string, value: unknown): Promise<boolean>
  /**
   * Queue one field clear, so the field re-inherits the composition layer.
   * Shares {@link set}'s ordering, revision, and recovery contract.
   * @param field - scalar field inside the namespace section.
   * @returns true for Host acceptance, false for refusal or skipped writes, after any latest-write recovery.
   * Transport failures reject.
   */
  unset(field: string): Promise<boolean>
  /**
   * Check whether a dotted field path in the current snapshot is locked by system policy.
   * @param field - dotted field path inside the namespace.
   * @returns true when the field is policy-locked.
   */
  isFieldLocked?(field: string): boolean
}
