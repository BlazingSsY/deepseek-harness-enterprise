/** Profile and home patch configuration edits, serialized with Loader hot reload. */
import { readFileSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Context, FiberState, Service } from '@deepseek-ai/cordis'
import { applyEntryPatches, parseEntryYaml, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { Entry, EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-hmr'
import {
  composeEntries,
  loadOptionalPatches,
  loadProfileDirectory,
  PolicyLockedError,
  PROFILE_PATCH_FILENAME,
  readProfilePatches,
  reconcileProfilePatches,
  type SystemPolicy,
} from '@deepseek-ai/dsh-app-boot'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { isMap, isNode, isSeq, parseDocument, Scalar, visit, type Document, type YAMLSeq } from 'yaml'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Persistent edits to the active profile's plugin configuration, stored in its profile or home patch. */
    configEditor: ConfigEditor
  }
}

function flatten(rows: EntryOptions[]): EntryOptions[] {
  return rows.flatMap(row => [row, ...row.group && Array.isArray(row.config) ? flatten(row.config as EntryOptions[]) : []])
}

/** Delete one top-level patch item. The comment above it, which can be the file header, moves above the item that
 * takes its place, stays above an emptied list, or follows the items that remain. */
function deleteItem(document: Document, items: YAMLSeq, index: number): void {
  const [item] = items.items.splice(index, 1)
  const comment = isNode(item) && item.commentBefore
  if (!comment) return
  const next = items.items[index]
  if (isNode(next)) next.commentBefore = next.commentBefore ? `${comment}\n${next.commentBefore}` : comment
  else if (items.items.length === 0) items.commentBefore = comment
  else document.comment = document.comment ? `${comment}\n${document.comment}` : comment
}

/** The patch file that receives an entry's config edits. */
interface Target {
  /** The parsed contents of the patch to edit. */
  layer: PatchOptions[]
  /** Patch layers applied before `layer`. */
  below: PatchOptions[][]
}

/** The home patch and the bundle and profile patches preceding it. */
interface HomeLayer {
  prefix: PatchOptions[]
  patches: PatchOptions[]
}

const INTRANET_LOCKED_KEYS = ['baseUrl', 'gatewayBase', 'allowedModelIds'] as const
const SANDBOX_LOCAL_MODULE_NAME = '@deepseek-ai/dsh-sandbox-local'
const SANDBOX_POLICY_MODULE_NAME = '@deepseek-ai/dsh-sandbox-policy'
const SANDBOX_LOCAL_LOCKED_KEYS = ['runnerCommand', 'runnerFailureSignatures'] as const
const SANDBOX_POLICY_LOCKED_KEYS = ['additionalWritableRoots', 'allowedModes'] as const
const SHELL_APPROVAL_LOCKED_IDS = new Set(['tool-bash', 'tool-pwsh', 'persistent-bash', 'persistent-pwsh'])
const SHELL_APPROVAL_LOCKED_MODULES = new Set([
  '@deepseek-ai/dsh-tool-bash',
  '@deepseek-ai/dsh-tool-pwsh',
  '@deepseek-ai/dsh-tool-bash-persistent',
  '@deepseek-ai/dsh-tool-pwsh-persistent',
])
const AGENT_PRESET_MODULE_NAME = '@deepseek-ai/dsh-agent-preset'

function policyLocksSandboxPlugins(policy: SystemPolicy): boolean {
  const isSandboxRow = (row: Record<string, unknown>): boolean => {
    const id = typeof row.id === 'string' && row.id !== '' ? stripIncludePrefix(row.id) : undefined
    return id === 'sandbox' || id === 'sandbox-policy'
      || row.name === SANDBOX_LOCAL_MODULE_NAME || row.name === SANDBOX_POLICY_MODULE_NAME
  }
  const declares = (row: Record<string, unknown>): boolean =>
    Object.hasOwn(row, 'disabled') || (isPlainRecord(row.config) && Object.keys(row.config).length > 0)
  const walk = (rows: readonly unknown[]): boolean => rows.some((row) => {
    if (!isPlainRecord(row)) return false
    if (Array.isArray(row.insert) && walk(row.insert)) return true
    if (isGroupRow(row) && Array.isArray(row.config) && walk(row.config)) return true
    return isSandboxRow(row) && declares(row)
  })
  return walk(policy.patches)
}

function policyLocksShellApprovalInPresets(policy: SystemPolicy): boolean {
  const isShellApprovalRow = (row: Record<string, unknown>): boolean => isPlainRecord(row.config)
    && row.config.requireApprovalPerCommand === true
    && ((typeof row.name === 'string' && SHELL_APPROVAL_LOCKED_MODULES.has(row.name))
      || (typeof row.id === 'string' && SHELL_APPROVAL_LOCKED_IDS.has(stripIncludePrefix(row.id))))
  const walkShellRows = (rows: readonly unknown[]): boolean => rows.some((row) => {
    if (!isPlainRecord(row)) return false
    if (isGroupRow(row) && Array.isArray(row.config)) return walkShellRows(row.config)
    return isShellApprovalRow(row)
  })
  const walkPatchRows = (rows: readonly unknown[]): boolean => rows.some((row) => {
    if (!isPlainRecord(row)) return false
    if (Array.isArray(row.insert) && walkPatchRows(row.insert)) return true
    if (isGroupRow(row) && Array.isArray(row.config)) return walkPatchRows(row.config)
    if (row.name !== AGENT_PRESET_MODULE_NAME || !isPlainRecord(row.config)) return false
    return Array.isArray(row.config.plugins) && walkShellRows(row.config.plugins)
  })
  return walkPatchRows(policy.patches)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsExpressionObject(value: unknown): boolean {
  return isPlainRecord(value)
    && Object.hasOwn(value, '__jsExpr')
    && typeof value.__jsExpr === 'string'
    && Object.keys(value).length === 1
}

function stripIncludePrefix(id: string): string {
  return id.replace(/^include:/u, '')
}

function targetMatchesRow(row: Record<string, unknown>, id: string, moduleName: string): boolean {
  const rowId = typeof row.id === 'string' && row.id !== '' ? stripIncludePrefix(row.id) : undefined
  if (rowId !== undefined && rowId === stripIncludePrefix(id)) return true
  return typeof row.name === 'string' && row.name !== '' && row.name === moduleName
}

function isGroupRow(row: Record<string, unknown>): boolean {
  return row.group === true || row.name === 'cordis:group' || row.name === '@deepseek-ai/cordis-plugin-group'
}

function mergeExpectedLockTree(
  target: Record<string, unknown>,
  incoming: Record<string, unknown>,
  wholeObjectKeys: ReadonlySet<string>,
  depth = 0,
): void {
  for (const [key, val] of Object.entries(incoming)) {
    if (depth === 0 && wholeObjectKeys.has(key)) {
      target[key] = val
      continue
    }
    const existing = target[key]
    if (isPlainRecord(val) && Object.keys(val).length > 0 && isPlainRecord(existing)) {
      mergeExpectedLockTree(existing, val, wholeObjectKeys, depth + 1)
    } else if (isPlainRecord(val) && Object.keys(val).length > 0) {
      const nested: Record<string, unknown> = {}
      mergeExpectedLockTree(nested, val, wholeObjectKeys, depth + 1)
      target[key] = nested
    } else {
      target[key] = val
    }
  }
}

function diffLockedTree(
  expected: Record<string, unknown>,
  actual: unknown,
  prefix: readonly string[],
  wholeObjectKeys: ReadonlySet<string>,
  out: string[],
): void {
  for (const [key, expectedVal] of Object.entries(expected)) {
    const path = [...prefix, key]
    const hasKey = isPlainRecord(actual) && Object.hasOwn(actual, key)
    const actualVal = hasKey ? actual[key] : undefined
    if (prefix.length === 0 && wholeObjectKeys.has(key)) {
      if (!hasKey || isJsExpressionObject(actualVal) || !isDeepStrictEqual(actualVal, expectedVal)) {
        out.push(path.join('.'))
      }
      continue
    }
    if (isPlainRecord(expectedVal) && Object.keys(expectedVal).length > 0) {
      if (!hasKey || !isPlainRecord(actualVal) || isJsExpressionObject(actualVal)) {
        diffLockedTree(expectedVal, undefined, path, wholeObjectKeys, out)
      } else {
        diffLockedTree(expectedVal, actualVal, path, wholeObjectKeys, out)
      }
      continue
    }
    if (!hasKey || isJsExpressionObject(actualVal) || !isDeepStrictEqual(actualVal, expectedVal)) {
      out.push(path.join('.'))
    }
  }
}

function hasPathInTree(tree: Record<string, unknown>, segments: readonly string[], wholeObjectKeys: ReadonlySet<string>): boolean {
  let cursor: unknown = tree
  for (const [index, segment] of segments.entries()) {
    if (!isPlainRecord(cursor) || !Object.hasOwn(cursor, segment)) return false
    if (index === 0 && wholeObjectKeys.has(segment)) return true
    cursor = cursor[segment]
  }
  return true
}

function readValueAtPath(root: unknown, segments: readonly string[]): { readonly present: boolean; readonly value: unknown } {
  let cursor: unknown = root
  for (const segment of segments) {
    if (!isPlainRecord(cursor) || isJsExpressionObject(cursor) || !Object.hasOwn(cursor, segment)) {
      return { present: false, value: undefined }
    }
    cursor = cursor[segment]
  }
  return { present: true, value: cursor }
}

function collectScopedPatchLocks(
  rows: readonly unknown[],
  entryId: string,
  entryName: string,
  wholeObjectKeys: ReadonlySet<string>,
  expectedTree: Record<string, unknown>,
  presetPluginRules: Record<string, unknown>[],
): void {
  for (const raw of rows) {
    if (!isPlainRecord(raw)) continue
    if (Array.isArray(raw.insert)) {
      collectScopedPatchLocks(raw.insert, entryId, entryName, wholeObjectKeys, expectedTree, presetPluginRules)
      continue
    }
    if (isGroupRow(raw)) {
      if (Array.isArray(raw.config)) {
        collectScopedPatchLocks(raw.config, entryId, entryName, wholeObjectKeys, expectedTree, presetPluginRules)
      }
      continue
    }
    if (!targetMatchesRow(raw, entryId, entryName) || !isPlainRecord(raw.config)) continue
    const isPreset = raw.name === '@deepseek-ai/dsh-agent-preset'
    if (isPreset) {
      const { plugins: rawPlugins, ...rest } = raw.config
      mergeExpectedLockTree(expectedTree, rest, wholeObjectKeys)
      if (Array.isArray(rawPlugins)) {
        for (const item of rawPlugins) {
          if (isPlainRecord(item)) presetPluginRules.push(item)
        }
      }
    } else {
      mergeExpectedLockTree(expectedTree, raw.config, wholeObjectKeys)
    }
  }
}

function diffPresetPlugins(
  rules: readonly Record<string, unknown>[],
  nextPlugins: unknown,
  out: string[],
): void {
  if (!Array.isArray(nextPlugins)) {
    if (rules.length > 0) out.push('plugins')
    return
  }
  const childRows = nextPlugins.filter(isPlainRecord)
  for (const rule of rules) {
    const ruleId = typeof rule.id === 'string' && rule.id !== '' ? stripIncludePrefix(rule.id) : undefined
    const ruleName = typeof rule.name === 'string' && rule.name !== '' ? rule.name : undefined
    for (const child of childRows) {
      const childId = typeof child.id === 'string' && child.id !== '' ? stripIncludePrefix(child.id) : undefined
      const childName = typeof child.name === 'string' && child.name !== '' ? child.name : ''
      const matchesId = ruleId !== undefined && childId === ruleId
      const matchesName = ruleName !== undefined && childName === ruleName
      if (!matchesId && !matchesName) continue
      const label = childId ?? childName
      if (typeof rule.disabled === 'boolean' && child.disabled !== rule.disabled) {
        out.push(`plugins.${label}.disabled`)
      }
      if (isPlainRecord(rule.config)) {
        const subViolations: string[] = []
        diffLockedTree(rule.config, child.config, [], new Set(), subViolations)
        for (const sub of subViolations) out.push(`plugins.${label}.${sub}`)
      }
    }
  }
}

function findPolicyViolations(
  policy: SystemPolicy,
  entryId: string,
  entryName: string,
  current: Record<string, unknown>,
  next: Record<string, unknown>,
  options: { readonly shellApprovalLocked?: boolean; readonly entryDisabled?: boolean } = {},
): string[] {
  const normalizedId = stripIncludePrefix(entryId)
  const isPermission = normalizedId === 'permission' || entryName === '@deepseek-ai/dsh-permission-presets'
  const isApproval = normalizedId === 'approval' || entryName === '@deepseek-ai/dsh-user-approval'
  const isIntranet = normalizedId === 'llm-intranet-sync' || entryName === '@deepseek-ai/dsh-llm-intranet-sync'
  const wholeObjectKeys = isPermission ? new Set(['presets']) : new Set<string>()
  const expectedTree: Record<string, unknown> = {}
  const presetPluginRules: Record<string, unknown>[] = []
  collectScopedPatchLocks(policy.patches, entryId, entryName, wholeObjectKeys, expectedTree, presetPluginRules)

  const violations: string[] = []
  diffLockedTree(expectedTree, next, [], wholeObjectKeys, violations)
  if (presetPluginRules.length > 0) {
    diffPresetPlugins(presetPluginRules, next.plugins, violations)
  }

  const forbiddenKeys = new Set<string>()
  if (isIntranet && (policy.lockedGatewayBase !== undefined || policy.allowedModelIds !== undefined)) {
    for (const key of INTRANET_LOCKED_KEYS) {
      forbiddenKeys.add(key)
      if (Object.hasOwn(next, key) && next[key] !== undefined) violations.push(key)
    }
  }

  const isSandbox = normalizedId === 'sandbox' || entryName === SANDBOX_LOCAL_MODULE_NAME
  const isSandboxPolicy = normalizedId === 'sandbox-policy' || entryName === SANDBOX_POLICY_MODULE_NAME
  if (isSandbox || isSandboxPolicy) {
    const sandboxLocked = policyLocksSandboxPlugins(policy)
      || policy.lockedPlugins.some(rule => rule.id === 'sandbox' || rule.id === 'sandbox-policy'
        || rule.moduleName === SANDBOX_LOCAL_MODULE_NAME || rule.moduleName === SANDBOX_POLICY_MODULE_NAME)
      || policy.lockedConfigPaths['sandbox-policy'] !== undefined
      || policy.lockedConfigPaths['sandbox'] !== undefined
    if (sandboxLocked) {
      const lockedSandboxKeys = [...(isSandbox ? SANDBOX_LOCAL_LOCKED_KEYS : []), ...(isSandboxPolicy ? SANDBOX_POLICY_LOCKED_KEYS : [])]
      for (const key of lockedSandboxKeys) {
        if (hasPathInTree(expectedTree, [key], wholeObjectKeys)) continue
        const curVal = readValueAtPath(current, [key])
        const nextVal = readValueAtPath(next, [key])
        if (nextVal.present && (isJsExpressionObject(nextVal.value)
          || !curVal.present || !isDeepStrictEqual(curVal.value, nextVal.value))) {
          violations.push(key)
        }
        if (curVal.present && !nextVal.present) violations.push(key)
      }
    }
  }

  if (options.shellApprovalLocked === true && options.entryDisabled !== true
    && (SHELL_APPROVAL_LOCKED_IDS.has(normalizedId) || SHELL_APPROVAL_LOCKED_MODULES.has(entryName))) {
    if (next.requireApprovalPerCommand !== true) violations.push('requireApprovalPerCommand')
  }

  if (isPermission && policy.allowedPermissionPresets !== undefined) {
    const allowed = policy.allowedPermissionPresets
    if (Object.hasOwn(next, 'defaultPreset') && next.defaultPreset !== undefined) {
      if (typeof next.defaultPreset !== 'string' || !allowed.includes(next.defaultPreset)) {
        violations.push('defaultPreset')
      }
    } else if (allowed.length === 1 && current.defaultPreset === allowed[0]) {
      violations.push('defaultPreset')
    }
    if (!Object.hasOwn(expectedTree, 'presets') && isPlainRecord(next.presets)) {
      if (Object.keys(next.presets).some(preset => !allowed.includes(preset))) {
        violations.push('presets')
      }
    }
  }

  if (isApproval && policy.lockedApprovalPolicy !== undefined && !Object.hasOwn(expectedTree, 'policy')) {
    if (Object.hasOwn(next, 'policy') && next.policy !== undefined) {
      if (next.policy !== policy.lockedApprovalPolicy) violations.push('policy')
    } else if (current.policy === policy.lockedApprovalPolicy) {
      violations.push('policy')
    }
  }

  for (const segments of policy.lockedConfigPaths[normalizedId] ?? []) {
    if (segments.length === 0) continue
    if (segments.length === 1 && forbiddenKeys.has(segments[0] ?? '')) continue
    if (hasPathInTree(expectedTree, segments, wholeObjectKeys)) continue
    const curVal = readValueAtPath(current, segments)
    const nextVal = readValueAtPath(next, segments)
    if (curVal.present !== nextVal.present || !isDeepStrictEqual(curVal.value, nextVal.value) || isJsExpressionObject(nextVal.value)) {
      violations.push(segments.join('.'))
    }
  }

  return [...new Set(violations)]
}

/** Persist complete raw configs and profile rows, and apply them through the normal Loader path. */
export class ConfigEditor extends Service {
  static inject = ['loader', 'profileContext']

  constructor(private readonly ownerContext: Context) {
    super(ownerContext, 'configEditor')
  }

  /** The active profile's patch file. */
  get documentPath(): string { return this.ownerContext.profileContext.patchPath }

  /** Addressable profile rows; nested Includes have independent configuration ownership.
   * @returns Active entries with unique profile patch ids.
   */
  entries(): Entry[] {
    const candidates = [...this.ownerContext.loader.entries()].filter(entry => entry.parent.tree.ctx.fiber.entry?.id === 'include')
    const counts = new Map<string, number>()
    for (const entry of candidates) counts.set(entry.options.id, (counts.get(entry.options.id) ?? 0) + 1)
    return candidates.filter(entry => counts.get(entry.options.id) === 1)
  }

  /** The home patch shared by all profiles. */
  private get homePatchPath(): string { return join(this.ownerContext.profileContext.home, PROFILE_PATCH_FILENAME) }

  /** Read inherited and explicit values of each entry's written layer.
   * @returns Detached layer values alongside their Loader entries. `inserted` marks a row that an `insert` item of
   * the profile patch lists directly; `remove()` accepts only such a row.
   */
  configuration(): Array<{ entry: Entry; inherited: Record<string, unknown>; override: Record<string, unknown>; inserted: boolean }> {
    const loaded = this.load()
    const entries = this.entries()
    const inserted = new Set(loaded.profile.patches.flatMap(patch => patch.insert ?? []).map(row => row.id))
    const targets = entries.map((entry) => {
      const target = this.target(entry, loaded)
      const override = target.layer.findLast(row => overridesConfig(row, entry))
      return { entry, target, override }
    })
    const composed = new Map<string, EntryOptions>()
    if (targets.some(row => row.override === undefined)) {
      for (const row of flatten(composeEntries([...loaded.profile.layers.map(layer => layer.patches), loaded.profile.patches]))) {
        if (!composed.has(row.id)) composed.set(row.id, row)
      }
    }
    return targets.map(({ entry, target, override }) => {
      return {
        entry,
        inherited: override !== undefined
          ? inherited(entry, target)
          : structuredClone((composed.get(entry.options.id)?.config ?? {}) as Record<string, unknown>),
        override: structuredClone((override?.config ?? {}) as Record<string, unknown>),
        inserted: inserted.has(entry.options.id),
      }
    })
  }

  private load() {
    const context = this.ownerContext.profileContext
    const profile = loadProfileDirectory('dsh', context.dir, context.installAnchor)
    const home = loadOptionalPatches('dsh', this.homePatchPath) ?? []
    const prefix = [...profile.layers.flatMap(layer => layer.patches), ...profile.patches]
    const { index } = applyEntryPatches([], structuredClone([...prefix, ...home]))
    return { profile, home, index, prefix }
  }

  /** Select the home patch only when Loader records that it overrides an entry declared below it. */
  private target(entry: Entry, loaded: ReturnType<ConfigEditor['load']>): Target {
    const bundles = loaded.profile.layers.map(layer => layer.patches)
    const declaration = loaded.index.entry(entry.options.id)
    const config = loaded.index.key(entry.options.id, 'config')
    const homeStart = loaded.prefix.length
    const declaredBelowHome = declaration.type === 'embedded' && declaration.index < homeStart
    const overriddenByHome = config.type === 'patch' && config.index >= homeStart
    if (declaredBelowHome && overriddenByHome) {
      return { layer: loaded.home, below: [...bundles, loaded.profile.patches] }
    }
    return { layer: loaded.profile.patches, below: bundles }
  }

  /** Validate, persist, and reconcile a plugin's next config; ordinary fields keep normal lifecycle rules.
   * @param entry Current Loader entry, also used to detect replacement during the write.
   * @param change Derive a raw config from the current entry and its inherited layer.
   * @returns Fulfillment after Loader reconciliation completes.
   */
  async edit(
    entry: Entry,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    await this.replaceConfig(entry, change, true)
  }

  /** Persist and reconcile a row's next config whether or not its plugin runs. An active plugin validates the config
   * as {@link edit} requires. A row that is switched off or failed stores the config as given, and its plugin
   * validates it when the row next starts. A row that is switched on must be active after the reconciliation, so a
   * row that fails again, or that waits for a service, rejects the write.
   * @param entry Current Loader entry, also used to detect replacement during the write.
   * @param change Derive a raw config from the current entry and its inherited layer.
   * @returns Fulfillment after Loader reconciliation completes.
   * @throws When the entry is gone, an active plugin rejects the config, a higher layer overrides the stored config, or
   * a row that is switched on does not start. In the last case the file gets its prior content back, and the Loader is
   * reconciled with the prior patches.
   */
  async editRow(
    entry: Entry,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    await this.replaceConfig(entry, change, false)
  }

  /** Add a row at the end of the profile patch, where no existing profile patch item applies to it, and start it.
   * @param row Row id, module name of the row's plugin, and the row's complete raw config.
   * @returns Fulfillment after Loader reconciliation completes with the row active, or switched off by a higher layer.
   * @throws When a row of the composed profile uses the id, a higher layer overrides the stored config, or the row does
   * not start. In the last case the file gets its prior content back, and the Loader is reconciled with the prior
   * patches.
   */
  async insert(row: { id: string; name: string; config: Record<string, unknown> }): Promise<void> {
    await this.exclusive(async () => {
      const beforePatches = readProfilePatches('dsh', this.ownerContext.profileContext)
      await this.reconcile(beforePatches)
      if (flatten(composeEntries([beforePatches])).some(existing => existing.id === row.id)) {
        throw new Error(`Configuration entry "${row.id}" already exists`)
      }
      await this.commit(beforePatches, new Map([[row.id, row.config]]), (document, items) => {
        const node = { id: row.id, name: row.name, config: row.config }
        const last = items.items.at(-1)
        const list = isMap(last) && !last.has('id') && last.get('insert')
        if (isSeq(list)) list.add(document.createNode(node))
        else document.add(document.createNode({ insert: [node] }))
      })
    })
  }

  /** Remove a row that an `insert` item of the profile patch lists directly, together with the profile patch's
   * override items for that row.
   * @param entry Current Loader entry of the row.
   * @returns Fulfillment after Loader reconciliation completes.
   * @throws When the entry is gone, or no `insert` item of the profile patch lists the row: a bundle or a higher
   * layer adds it. After a rejected reconciliation the file gets its prior content back, and the Loader is reconciled
   * with the prior patches.
   */
  async remove(entry: Entry): Promise<void> {
    await this.exclusive(async () => {
      const beforePatches = await this.synchronize(entry)
      const id = entry.options.id
      await this.commit(beforePatches, new Map(), (document, items) => {
        let inserted = false
        for (let index = items.items.length - 1; index >= 0; index--) {
          const item = items.items[index]
          const list = isMap(item) && item.get('insert')
          if (isSeq(list)) {
            const position = list.items.findIndex(row => isMap(row) && row.get('id') === id)
            if (position < 0) continue
            inserted = true
            list.items.splice(position, 1)
            if (list.items.length === 0) deleteItem(document, items, index)
          } else if (isMap(item) && item.get('id') === id) deleteItem(document, items, index)
        }
        if (!inserted) throw new Error(`Configuration entry "${id}" is not a row this profile adds`)
      })
    })
  }

  private async replaceConfig(entry: Entry, change: Parameters<ConfigEditor['edit']>[1], requireActive: boolean): Promise<void> {
    await this.exclusive(async () => {
      if (requireActive && entry.fiber === undefined) throw new Error('Configuration entry is no longer available')
      const beforePatches = await this.synchronize(entry)
      const id = entry.options.id
      const current = structuredClone((entry.options.config ?? {}) as Record<string, unknown>)
      const loaded = this.load()
      const { index } = applyEntryPatches([], structuredClone(beforePatches))
      const declaration = index.entry(id)
      const config = index.key(id, 'config')
      if (declaration.type !== 'embedded' || declaration.index >= loaded.prefix.length) throw overridden(id)
      const target = this.target(entry, loaded)
      if (target.layer === loaded.home && config.type === 'patch' && config.index >= loaded.prefix.length + loaded.home.length) {
        throw overridden(id)
      }
      const base = inherited(entry, target)
      const next = change(current, base)
      const fiber = entry.fiber
      if (fiber?.state === FiberState.ACTIVE) {
        const policy = this.ownerContext.profileContext.systemPolicy ?? this.ownerContext.get('systemPolicy')
        if (policy !== undefined) {
          const violations = findPolicyViolations(policy, entry.options.id, entry.options.name, current, next, {
            shellApprovalLocked: policyLocksShellApprovalInPresets(policy)
              && [...this.ownerContext.loader.entries()].some(candidate =>
                candidate.options.name === AGENT_PRESET_MODULE_NAME && !candidate.disabled),
            entryDisabled: entry.disabled,
          })
          if (violations.length > 0) {
            throw new PolicyLockedError(entry.options.id, violations, policy.source, policy.sourcePath)
          }
        }
        fiber.resolveConfig(next)
      }
      else if (requireActive) throw new Error('Configuration plugin is no longer active')
      const home = target.layer === loaded.home ? { prefix: loaded.prefix, patches: loaded.home } : undefined
      await this.commit(beforePatches, new Map([[id, next]]), (document, items) => {
        const rows = parseEntryYaml(String(document)) as PatchOptions[]
        const matches = (item: unknown, index: number): boolean => {
          const patch = rows[index]
          return isMap(item) && matchesOverride(patch, entry)
        }
        const index = items.items.findLastIndex(matches)
        if (isDeepStrictEqual(next, base)) {
          for (let index = items.items.length - 1; index >= 0; index--) {
            const row = items.items[index]
            if (!isMap(row) || !row.has('config') || !matches(row, index)) continue
            row.delete('config')
            if (row.items.length === Number(row.has('id')) + Number(row.has('name'))) deleteItem(document, items, index)
          }
        } else if (index < 0) document.add(document.createNode({ id, name: entry.options.name, config: next }))
        else document.setIn([index, 'config'], document.createNode(next))
      }, home)
    })
  }

  /** Run one profile write under the profile lock and the lock of the home patch, which every profile shares, alone
   * with respect to hot reloads. */
  private async exclusive(run: () => Promise<void>): Promise<void> {
    const locked = async (): Promise<void> => {
      await withFileLock(join(this.ownerContext.profileContext.dir, 'package.json'), () => withFileLock(this.homePatchPath, run))
    }
    const hmr = this.ownerContext.get('hmr')
    await (hmr === undefined ? locked() : hmr.runExclusive(locked))
  }

  /** Reconcile the Loader with the patch files as they are; `entry` must exist before and after.
   * @returns The composed patches a rejected write restores.
   */
  private async synchronize(entry: Entry): Promise<PatchOptions[]> {
    if (!this.entries().includes(entry)) throw new Error('Configuration entry is no longer available')
    const patches = readProfilePatches('dsh', this.ownerContext.profileContext)
    await this.reconcile(patches)
    if (!this.entries().includes(entry)) throw new Error('Configuration entry changed during reload')
    return patches
  }

  /** Apply a complete patch list to the running Loader tree; a row in `requiredIds` that is switched on must be active afterwards. */
  private async reconcile(patches: PatchOptions[], requiredIds: readonly string[] = []): Promise<void> {
    await reconcileProfilePatches(this.ownerContext[Context.root], patches, 'dsh', requiredIds)
  }

  /** Validate and write a patch, then reconcile the Loader. A rejected reconciliation restores the file and reloads
   * the prior patches. If that reload fails, the caller still receives the original rejection and the reload failure
   * is logged. If the file cannot be restored, the caller receives the restore failure instead.
   * @param beforePatches Composed patches to restore after a rejected reconciliation.
   * @param expected Config each written row must have in the composed profile; these rows are required to start.
   * @param rewrite Edit the parsed patch in place.
   * @param home Home layer and its offset in `beforePatches` for a home edit. Otherwise writes the profile patch.
   */
  private async commit(
    beforePatches: PatchOptions[],
    expected: ReadonlyMap<string, Record<string, unknown>>,
    rewrite: (document: Document, items: YAMLSeq) => void,
    home?: HomeLayer,
  ): Promise<void> {
    const target = home === undefined ? this.documentPath : this.homePatchPath
    let existing: string | undefined
    try { existing = await readFile(target, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    // Preserve a home patch symlink managed outside DSH.
    const path = home === undefined ? target : realpathSync(target)
    const before = existing ?? '[]\n'
    const document = parseDocument(before, {
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
    })
    if (document.errors[0] !== undefined) throw document.errors[0]
    if (!isSeq(document.contents)) throw new Error(`Patch ${target} must be a YAML sequence`)
    document.contents.flow = false
    const anchoredInserts = new Map<unknown, EntryOptions[]>()
    for (const [index, patch] of home?.patches.entries() ?? []) {
      if (patch.insert !== undefined) anchoredInserts.set(document.contents.items[index], patch.insert)
    }
    rewrite(document, document.contents)
    visit(document, { Map(_key, node) {
      if (node.items.length !== 1 || typeof node.get('__jsExpr') !== 'string') return
      const expression = new Scalar(node.get('__jsExpr'))
      expression.tag = 'tag:yaml.org,2002:js'
      return expression
    } })
    const text = String(document)
    const edited = parseEntryYaml(text) as PatchOptions[]
    const profile = this.ownerContext.profileContext
    let patches: PatchOptions[]
    if (home === undefined) {
      const loaded = loadProfileDirectory('dsh', profile.dir, profile.installAnchor)
      patches = readProfilePatches('dsh', profile, { ...loaded, patches: edited })
    } else {
      // Home config edits leave insert nodes intact. Reuse their anchored names from the Loader's parsed layer.
      const prefix = [...home.prefix, ...home.patches]
      const current = [readProfilePatches('dsh', profile), readFileSync(target, 'utf8'), beforePatches.slice(0, prefix.length)]
      if (!isDeepStrictEqual(current, [beforePatches, before, prefix])) {
        throw new Error('Configuration changed during the edit; reload and try again')
      }
      for (const [index, patch] of edited.entries()) {
        const insert = anchoredInserts.get(document.contents.items[index])
        if (insert !== undefined) patch.insert = insert
      }
      patches = [...home.prefix, ...edited, ...beforePatches.slice(prefix.length)]
    }
    const effective = flatten(composeEntries([patches]))
    for (const [id, config] of expected) {
      if (!isDeepStrictEqual(effective.find(row => row.id === id)?.config ?? {}, config)) {
        const policy = profile.systemPolicy ?? this.ownerContext.get('systemPolicy')
        if (policy !== undefined) {
          const effectiveConfig: unknown = effective.find(row => row.id === id)?.config
          const lockedDiffs = (policy.lockedConfigPaths[stripIncludePrefix(id)] ?? [])
            .filter((segments) => {
              const eff = readValueAtPath(effectiveConfig, segments)
              const nxt = readValueAtPath(config, segments)
              return eff.present !== nxt.present || !isDeepStrictEqual(eff.value, nxt.value)
            })
            .map(segments => segments.join('.'))
          if (lockedDiffs.length > 0) {
            throw new PolicyLockedError(id, [...new Set(lockedDiffs)], policy.source, policy.sourcePath)
          }
        }
        throw overridden(id)
      }
    }
    await writeFileAtomic(path, text, { mode: 0o600 })
    try {
      await this.reconcile(patches, [...expected.keys()])
    } catch (error) {
      if (home !== undefined && readFileSync(path, 'utf8') !== text) {
        throw new Error('The home patch changed after the write was rejected; reload to apply the current file', { cause: error })
      }
      await writeFileAtomic(path, before, { mode: 0o600 })
      // A row that already failed before the write fails again under the prior patches; the caller needs the rejection of its own write.
      await this.reconcile(beforePatches).catch((restoreError: unknown) => {
        this.ownerContext.logger.warn('Prior profile patches did not reconcile after a rejected write', restoreError)
      })
      throw error
    }
  }
}

/** Match overrides the Loader applies to this entry, excluding rows for another plugin. */
function matchesOverride(patch: PatchOptions | undefined, entry: Entry): patch is PatchOptions {
  return patch?.id === entry.options.id && patch.insert === undefined && (!patch.name || patch.name === entry.options.name)
}

/** An own config key replaces inherited config even when its value is undefined. */
function overridesConfig(patch: PatchOptions, entry: Entry): boolean {
  return Object.hasOwn(patch, 'config') && matchesOverride(patch, entry)
}

/** Compose the write target with the entry's config overrides removed from its layer. */
function inherited(entry: Entry, target: Target): Record<string, unknown> {
  const layer = target.layer.map((patch) => {
    if (!overridesConfig(patch, entry)) return patch
    const rest = { ...patch }; Reflect.deleteProperty(rest, 'config')
    return rest
  })
  const row = flatten(composeEntries([...target.below, layer])).find(row => row.id === entry.options.id)
  return structuredClone((row?.config ?? {}) as Record<string, unknown>)
}

function overridden(id: string): Error {
  return new Error(`Configuration for "${id}" is overridden by a home patch or command-line overlay`)
}

export default ConfigEditor
