/** Profile-owned configuration edits, serialized with Loader hot reload. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Context, FiberState, Service } from '@deepseek-ai/cordis'
import { entryListSchema, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import yaml from 'js-yaml'
import type { Entry, EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-hmr'
import {
  composeEntries,
  loadProfileDirectory,
  PolicyLockedError,
  readProfilePatches,
  reconcileProfilePatches,
  type SystemPolicy,
} from '@deepseek-ai/dsh-app-boot'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { isMap, isSeq, parseDocument, Scalar, visit } from 'yaml'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Persistent edits to the active profile's plugin configuration. */
    configEditor: ConfigEditor
  }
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

/**
 * Whether any policy patch row locks a sandbox plugin by id or module name (with a declared
 * `disabled` or non-empty `config`), mirroring app-boot's compiled `locksSandboxPlugins`.
 */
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

/** Whether the active policy pins per-command approval on shell tools inside every agent preset. */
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

function flatten(rows: EntryOptions[]): EntryOptions[] {
  return rows.flatMap(row => [row, ...row.group && Array.isArray(row.config) ? flatten(row.config as EntryOptions[]) : []])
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

  // The sandbox runner and writable-root grants are operator-owned: a profile edit can never
  // introduce or change them while the system policy pins the sandbox plugins.
  const isSandbox = normalizedId === 'sandbox' || entryName === SANDBOX_LOCAL_MODULE_NAME
  const isSandboxPolicy = normalizedId === 'sandbox-policy' || entryName === SANDBOX_POLICY_MODULE_NAME
  if (isSandbox || isSandboxPolicy) {
    const sandboxLocked = policyLocksSandboxPlugins(policy)
      || policy.lockedPlugins.some(rule => rule.id === 'sandbox' || rule.id === 'sandbox-policy'
        || rule.moduleName === SANDBOX_LOCAL_MODULE_NAME || rule.moduleName === SANDBOX_POLICY_MODULE_NAME)
      || policy.lockedConfigPaths['sandbox-policy'] !== undefined
      || policy.lockedConfigPaths['sandbox'] !== undefined
    if (sandboxLocked) {
      // Cross-identity rows (id `sandbox` with the sandbox-policy module name) lock both sets.
      const lockedSandboxKeys = [...(isSandbox ? SANDBOX_LOCAL_LOCKED_KEYS : []), ...(isSandboxPolicy ? SANDBOX_POLICY_LOCKED_KEYS : [])]
      for (const key of lockedSandboxKeys) {
        if (hasPathInTree(expectedTree, [key], wholeObjectKeys)) continue
        const curVal = readValueAtPath(current, [key])
        const nextVal = readValueAtPath(next, [key])
        if (nextVal.present && (isJsExpressionObject(nextVal.value)
          || !curVal.present || !isDeepStrictEqual(curVal.value, nextVal.value))) {
          violations.push(key)
        }
        // Deleting a reserved key the entry already carries is just as much a widening.
        if (curVal.present && !nextVal.present) violations.push(key)
      }
    }
  }

  // With an agent preset active, a top-level shell tool must keep per-command approval.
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

/** Persist complete raw configs and apply them through the normal Loader path. */
export class ConfigEditor extends Service {
  static inject = ['loader', 'profileContext']

  constructor(private readonly ownerContext: Context) {
    super(ownerContext, 'configEditor')
  }

  /** The profile patch edited by this service. */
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

  /** Read inherited and explicit profile values for the active entries.
   * @returns Detached layer values alongside their Loader entries.
   */
  configuration(): Array<{ entry: Entry; inherited: Record<string, unknown>; override: Record<string, unknown> }> {
    const profile = this.ownerContext.profileContext
    const loaded = loadProfileDirectory('dsh', profile.dir, profile.installAnchor)
    const entries = this.entries()
    // An own config key can replace inherited config even when its value is undefined.
    const overridden = new Set(loaded.patches.filter(patch => patch.insert === undefined && Object.hasOwn(patch, 'config')).map(patch => patch.id))
    const composed = new Map<string, EntryOptions>()
    if (entries.some(entry => !overridden.has(entry.options.id))) {
      for (const row of flatten(composeEntries([...loaded.layers.map(layer => layer.patches), loaded.patches]))) {
        if (!composed.has(row.id)) composed.set(row.id, row)
      }
    }
    return entries.map(entry => ({
      entry,
      inherited: overridden.has(entry.options.id)
        ? this.inherited(entry, loaded)
        : structuredClone((composed.get(entry.options.id)?.config ?? {}) as Record<string, unknown>),
      override: structuredClone((loaded.patches.findLast(
        row => row.id === entry.options.id && row.config !== undefined,
      )?.config ?? {}) as Record<string, unknown>),
    }))
  }

  private inherited(entry: Entry, loaded: ReturnType<typeof loadProfileDirectory>): Record<string, unknown> {
    const patches = loaded.patches.map((patch) => {
      if (patch.id !== entry.options.id || patch.insert !== undefined) return patch
      const rest = { ...patch }; Reflect.deleteProperty(rest, 'config')
      return rest
    })
    const row = flatten(composeEntries([...loaded.layers.map(layer => layer.patches), patches])).find(row => row.id === entry.options.id)
    return structuredClone((row?.config ?? {}) as Record<string, unknown>)
  }

  /** Validate, persist, and reconcile a plugin's next config; ordinary fields keep normal lifecycle rules.
   * @param entry Current Loader entry, also used to detect replacement during the write.
   * @param change Derive a raw config from the current entry and its inherited layer.
   * @returns Fulfillment after Loader reconciliation completes.
   * @throws {PolicyLockedError} When the derived configuration alters a field locked by system policy.
   */
  async edit(
    entry: Entry,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    const run = async (): Promise<void> => {
      const path = this.documentPath
      const profile = this.ownerContext.profileContext
      await withFileLock(join(profile.dir, 'package.json'), async () => {
        if (!this.entries().includes(entry) || entry.fiber === undefined) throw new Error('Configuration entry is no longer available')
        const beforePatches = readProfilePatches('dsh', profile)
        await reconcileProfilePatches(this.ownerContext.root, beforePatches, 'dsh')
        if (!this.entries().includes(entry)) throw new Error('Configuration entry changed during reload')
        const current = structuredClone((entry.options.config ?? {}) as Record<string, unknown>)
        const inherited = this.inherited(entry, loadProfileDirectory('dsh', profile.dir, profile.installAnchor))
        const next = change(current, inherited)
        const fiber = entry.fiber
        if (fiber.state !== FiberState.ACTIVE) throw new Error('Configuration plugin is no longer active')
        const policy = profile.systemPolicy ?? this.ownerContext.get('systemPolicy')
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
        let before: string
        try { before = await readFile(path, 'utf8') }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          before = '[]\n'
        }
        const document = parseDocument(before, {
          customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
        })
        if (document.errors[0] !== undefined) throw document.errors[0]
        if (!isSeq(document.contents)) throw new Error('Profile patch must be a YAML sequence')
        document.contents.flow = false
        const index = document.contents.items.findLastIndex((item, index) => isMap(item)
          && document.getIn([index, 'id']) === entry.options.id && !item.has('insert')
          && (!item.has('name') || document.getIn([index, 'name']) === entry.options.name))
        if (isDeepStrictEqual(next, inherited)) {
          for (let index = document.contents.items.length - 1; index >= 0; index--) {
            const row = document.contents.items[index]
            if (!isMap(row) || document.getIn([index, 'id']) !== entry.options.id || row.has('insert')) continue
            row.delete('config')
            if (row.items.length === Number(row.has('id')) + Number(row.has('name'))) document.delete(index)
          }
        } else if (index < 0) document.add(document.createNode({ id: entry.options.id, name: entry.options.name, config: next }))
        else document.setIn([index, 'config'], document.createNode(next))
        visit(document, { Map(_key, node) {
          if (node.items.length !== 1 || typeof node.get('__jsExpr') !== 'string') return
          const expression = new Scalar(node.get('__jsExpr'))
          expression.tag = 'tag:yaml.org,2002:js'
          return expression
        } })
        const loaded = loadProfileDirectory('dsh', profile.dir, profile.installAnchor)
        const patches = readProfilePatches('dsh', profile, { ...loaded, patches: yaml.load(String(document), { schema: entryListSchema }) as PatchOptions[] })
        const effective = flatten(composeEntries([patches])).find(row => row.id === entry.options.id)
        if (!isDeepStrictEqual(effective?.config ?? {}, next)) {
          if (policy !== undefined) {
            const lockedDiffs = (policy.lockedConfigPaths[stripIncludePrefix(entry.options.id)] ?? [])
              .filter((segments) => {
                const eff = readValueAtPath(effective?.config, segments)
                const nxt = readValueAtPath(next, segments)
                return eff.present !== nxt.present || !isDeepStrictEqual(eff.value, nxt.value)
              })
              .map(segments => segments.join('.'))
            if (lockedDiffs.length > 0) {
              throw new PolicyLockedError(entry.options.id, [...new Set(lockedDiffs)], policy.source, policy.sourcePath)
            }
          }
          throw new Error(`Configuration for "${entry.options.id}" is overridden by a home patch or command-line overlay`)
        }
        await writeFileAtomic(path, String(document), { mode: 0o600 })
        try {
          await reconcileProfilePatches(this.ownerContext.root, patches, 'dsh', [entry.options.id])
        } catch (error) {
          await writeFileAtomic(path, before, { mode: 0o600 })
          await reconcileProfilePatches(this.ownerContext.root, beforePatches, 'dsh')
          throw error
        }
      })
    }
    const hmr = this.ownerContext.get('hmr')
    await (hmr === undefined ? run() : hmr.runExclusive(run))
  }
}

export default ConfigEditor
