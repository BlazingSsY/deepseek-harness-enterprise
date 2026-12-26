/**
 * Host Remote owner for the configuration surfaces over the settings-domain
 * services. Settings owns redacted reads and writes. Its sibling controllers
 * expose credentials and the model catalog.
 *
 * @module @deepseek-ai/dsh-api-settings-controller
 */

import { isDeepStrictEqual } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import type { SystemPolicy, SystemPolicySource } from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-llm'
import {
  openNativeTextFile,
} from '@deepseek-ai/dsh-native-command'
import type { SettingsDescriptor, SettingsPathOp, SettingsForms } from '@deepseek-ai/dsh-settings'
import type {
  SettingsDescribeValue, SettingsNamespaceView, SettingsPathOpView,
} from '@deepseek-ai/dsh-settings/types'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { z } from 'zod'
import { CredentialsController } from './credentials.ts'
import { ModelController } from './models.ts'
import type { SettingsDocumentOpenValue } from './types.ts'

export { CredentialsController } from './credentials.ts'
export { ModelController } from './models.ts'
export type * from './types.ts'

const settingsNamespaceRequestSchema = z.object({ ns: z.string().min(1) })
const PROTECTED_MODEL_NAMESPACES = new Set([
  'llm-intranet-sync',
  'intranet',
  'llm-deepseek',
])
const CUSTOM_MODEL_NAMESPACE = 'llm-pi-ai'
const RESERVED_CUSTOM_PROVIDER_PATH = ['providers', 'intranet'] as const
const INTRANET_FORBIDDEN_FIELDS = ['baseUrl', 'gatewayBase', 'allowedModelIds'] as const

type LockedFieldEntry = {
  readonly path: readonly string[]
  readonly key: string
  readonly value: JsonValue
}

interface NamespacePolicyLocks {
  readonly source: SystemPolicySource
  readonly entries: readonly LockedFieldEntry[]
  readonly forbiddenKeys: readonly string[]
  readonly pathOnlyLocks: readonly (readonly string[])[]
  readonly allowedPermissionPresets: readonly string[] | undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toJsonValue(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (Array.isArray(value)) {
    const items: JsonValue[] = []
    for (const item of value) {
      const converted = toJsonValue(item)
      if (converted !== undefined) items.push(converted)
    }
    return items
  }
  if (isPlainObject(value)) {
    const out: Record<string, JsonValue> = {}
    for (const [key, child] of Object.entries(value)) {
      const converted = toJsonValue(child)
      if (converted !== undefined) out[key] = converted
    }
    return out
  }
  return undefined
}

function normalizeNs(ns: string): string {
  return ns.replace(/^include:/u, '')
}

function isPolicyGroupRow(row: Record<string, unknown>): boolean {
  if (row.group === true) return true
  if (typeof row.name !== 'string') return false
  if (
    row.name === 'cordis:group'
    || row.name === '@deepseek-ai/cordis-plugin-group'
    || row.name === '@deepseek-ai/dsh-cua/runtime-group'
  ) {
    return true
  }
  const normalized = row.name.replaceAll('\\', '/')
  if (normalized === '@deepseek-ai/dsh-cua' && Array.isArray(row.config)) return true
  if (normalized.startsWith('@deepseek-ai/dsh-cua/') && Array.isArray(row.config)) return true
  if (/\/packages\/computer-use\/cua(?:\/|$)/iu.test(normalized) && Array.isArray(row.config)) return true
  if (/(?:^|\/)(?:(?:src|lib)\/)?runtime-group(?:\.(?:ts|tsx|mts|cts|js|mjs|cjs))?$/iu.test(normalized)
    && (normalized.includes('dsh-cua') || normalized.includes('/computer-use/cua/'))) {
    return true
  }
  return false
}

function unwrapPolicyRows(patches: readonly unknown[]): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = []
  const queue = [...patches]
  while (queue.length > 0) {
    const item = queue.shift()
    if (!isPlainObject(item)) continue
    if (Array.isArray(item.insert)) {
      queue.unshift(...(item.insert as unknown[]))
    } else if (isPolicyGroupRow(item)) {
      if (Array.isArray(item.config)) queue.unshift(...(item.config as unknown[]))
    } else {
      result.push(item)
    }
  }
  return result
}

function collectLockedEntries(
  config: Record<string, unknown>,
  wholeObjectKeys: ReadonlySet<string>,
  omitTopKeys: ReadonlySet<string>,
  prefix: readonly string[],
  sink: Map<string, LockedFieldEntry>,
): void {
  for (const [key, rawVal] of Object.entries(config)) {
    if (prefix.length === 0 && omitTopKeys.has(key)) continue
    const path = [...prefix, key]
    const dotted = path.join('.')
    if (prefix.length === 0 && wholeObjectKeys.has(key)) {
      const jsonVal = toJsonValue(rawVal)
      if (jsonVal !== undefined) sink.set(dotted, { path, key: dotted, value: jsonVal })
      continue
    }
    if (isPlainObject(rawVal) && Object.keys(rawVal).length > 0) {
      collectLockedEntries(rawVal, wholeObjectKeys, omitTopKeys, path, sink)
    } else {
      const jsonVal = toJsonValue(rawVal)
      if (jsonVal !== undefined) sink.set(dotted, { path, key: dotted, value: jsonVal })
    }
  }
}

function resolveNamespacePolicyLocks(policy: SystemPolicy, namespace: string): NamespacePolicyLocks {
  const normalizedNs = normalizeNs(namespace)
  const isPermission = normalizedNs === 'permission'
  const isApproval = normalizedNs === 'approval'
  const isIntranet = normalizedNs === 'llm-intranet-sync'
  const wholeKeys = isPermission ? new Set(['presets']) : new Set<string>()
  const byKey = new Map<string, LockedFieldEntry>()

  for (const row of unwrapPolicyRows(policy.patches)) {
    if (typeof row.id !== 'string' || normalizeNs(row.id) !== normalizedNs || !isPlainObject(row.config)) continue
    const omitTop = row.name === '@deepseek-ai/dsh-agent-preset' ? new Set(['plugins']) : new Set<string>()
    collectLockedEntries(row.config, wholeKeys, omitTop, [], byKey)
  }

  if (isPermission && policy.allowedPermissionPresets !== undefined
    && policy.allowedPermissionPresets.length === 1 && !byKey.has('defaultPreset')) {
    const solePreset = policy.allowedPermissionPresets[0]
    if (solePreset !== undefined) {
      byKey.set('defaultPreset', { path: ['defaultPreset'], key: 'defaultPreset', value: solePreset })
    }
  }
  if (isApproval && policy.lockedApprovalPolicy !== undefined && !byKey.has('policy')) {
    byKey.set('policy', { path: ['policy'], key: 'policy', value: policy.lockedApprovalPolicy })
  }

  const forbiddenKeys: readonly string[] = isIntranet
    && (policy.lockedGatewayBase !== undefined || policy.allowedModelIds !== undefined)
    ? [...INTRANET_FORBIDDEN_FIELDS]
    : []

  const pathOnlyLocks: (readonly string[])[] = []
  for (const segments of policy.lockedConfigPaths[normalizedNs] ?? []) {
    if (segments.length === 0) continue
    const dotted = segments.join('.')
    if (forbiddenKeys.includes(dotted) || byKey.has(dotted)) continue
    const head = segments[0]
    if (head !== undefined && wholeKeys.has(head) && byKey.has(head)) continue
    pathOnlyLocks.push(segments)
  }

  return {
    source: policy.source,
    entries: [...byKey.values()],
    forbiddenKeys,
    pathOnlyLocks,
    allowedPermissionPresets: isPermission ? policy.allowedPermissionPresets : undefined,
  }
}

function resolveSchemaRoot(schema: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(schema)) return undefined
  if (typeof schema.uid === 'number' && isPlainObject(schema.refs)) {
    const root = schema.refs[String(schema.uid)]
    return isPlainObject(root) ? root : undefined
  }
  return typeof schema.type === 'string' ? schema : undefined
}

function isPathInFormSchema(schema: unknown, path: readonly string[]): boolean {
  const root = resolveSchemaRoot(schema)
  if (root === undefined) return true
  const refs = isPlainObject(schema) && isPlainObject(schema.refs) ? schema.refs : undefined
  const deref = (node: unknown): Record<string, unknown> | undefined => {
    if (typeof node === 'number' && refs !== undefined) {
      const resolved = refs[String(node)]
      return isPlainObject(resolved) ? resolved : undefined
    }
    return isPlainObject(node) ? node : undefined
  }
  const match = (node: Record<string, unknown> | undefined, rest: readonly string[]): boolean => {
    if (node === undefined) return false
    if (rest.length === 0) return true
    const type = node.type
    if (type === 'any') return true
    if (type === 'transform') return match(deref(node.inner), rest)
    if (type === 'union' || type === 'intersect') {
      return Array.isArray(node.list) && node.list.some(branch => match(deref(branch), rest))
    }
    if (type === 'dict') return match(deref(node.inner), rest.slice(1))
    if (type === 'object' && isPlainObject(node.dict)) {
      const [head, ...tail] = rest
      if (head === undefined || !Object.hasOwn(node.dict, head)) return false
      return match(deref(node.dict[head]), tail)
    }
    return false
  }
  return match(root, path)
}

function lookupPath(root: unknown, segments: readonly string[]): { readonly present: boolean; readonly value: unknown } {
  let cursor: unknown = root
  for (const segment of segments) {
    if (Array.isArray(cursor)) {
      if (!/^(?:0|[1-9][0-9]*)$/u.test(segment)) return { present: false, value: undefined }
      const index = Number(segment)
      if (index >= cursor.length) return { present: false, value: undefined }
      cursor = cursor[index]
      continue
    }
    if (!isPlainObject(cursor) || !Object.hasOwn(cursor, segment) || cursor[segment] === undefined) {
      return { present: false, value: undefined }
    }
    cursor = cursor[segment]
  }
  return { present: true, value: cursor }
}

function mergePlain(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(over)) {
    if (value === undefined || key === '__proto__') continue
    const prev = out[key]
    out[key] = isPlainObject(value) && isPlainObject(prev) ? mergePlain(prev, value) : value
  }
  return out
}

function pathsOverlap(left: readonly string[], right: readonly string[]): boolean {
  const len = Math.min(left.length, right.length)
  for (let index = 0; index < len; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function applyMutateOps(
  initial: unknown,
  base: unknown,
  ops: readonly SettingsPathOpView[],
): Record<string, unknown> {
  let root: Record<string, unknown> = isPlainObject(initial) ? structuredClone(initial) : {}
  for (const op of ops) {
    if (op.path.length === 0) {
      if (op.op === 'set') root = isPlainObject(op.value) ? structuredClone(op.value) : {}
      else root = isPlainObject(base) ? structuredClone(base) : {}
      continue
    }
    const baseFallback = op.op === 'unset' ? lookupPath(base, op.path) : { present: false, value: undefined }
    const effectiveMode = op.op === 'unset' && baseFallback.present ? 'set' : op.op
    const effectiveValue = op.op === 'unset' && baseFallback.present ? baseFallback.value : (op.op === 'set' ? op.value : undefined)

    let cursor: Record<string, unknown> = root
    let reached = true
    for (let i = 0; i < op.path.length - 1; i += 1) {
      const seg = op.path[i]
      if (seg === undefined || seg === '__proto__') {
        reached = false
        break
      }
      const next = cursor[seg]
      if (isPlainObject(next)) {
        cursor = next
      } else if (effectiveMode === 'set') {
        const fresh: Record<string, unknown> = {}
        cursor[seg] = fresh
        cursor = fresh
      } else {
        reached = false
        break
      }
    }
    if (!reached) continue
    const leaf = op.path[op.path.length - 1]
    if (leaf === undefined || leaf === '__proto__') continue
    if (effectiveMode === 'set') {
      cursor[leaf] = structuredClone(effectiveValue)
    } else {
      Reflect.deleteProperty(cursor, leaf)
    }
  }
  return root
}

function lockedFieldsForDescriptor(
  descriptor: SettingsDescriptor,
  policy: SystemPolicy | undefined,
): SettingsNamespaceView['lockedFields'] | undefined {
  if (policy === undefined) return undefined
  const locks = resolveNamespacePolicyLocks(policy, String(descriptor.ns))
  const secretPaths = new Set((descriptor.secrets ?? []).map(secret => secret.path.join('.')))
  const result: Record<string, { readonly value: JsonValue; readonly source: SystemPolicySource }> = {}

  for (const entry of locks.entries) {
    if (secretPaths.has(entry.key) || !isPathInFormSchema(descriptor.schema, entry.path)) continue
    result[entry.key] = { value: entry.value, source: locks.source }
  }
  for (const segments of locks.pathOnlyLocks) {
    const key = segments.join('.')
    if (secretPaths.has(key) || !isPathInFormSchema(descriptor.schema, segments)) continue
    const existing = lookupPath(descriptor.value, segments)
    if (!existing.present) continue
    const jsonVal = toJsonValue(existing.value)
    if (jsonVal !== undefined) result[key] = { value: jsonVal, source: locks.source }
  }

  return Object.keys(result).length > 0 ? result : undefined
}

function inspectPatchAgainstEntry(
  patch: Record<string, unknown>,
  entry: LockedFieldEntry,
): { readonly touched: boolean; readonly matches: boolean; readonly touchedValue: unknown } {
  let cursor: unknown = patch
  for (let i = 0; i < entry.path.length; i += 1) {
    const seg = entry.path[i]
    if (seg === undefined) break
    if (!isPlainObject(cursor)) return { touched: true, matches: false, touchedValue: undefined }
    if (!Object.hasOwn(cursor, seg) || cursor[seg] === undefined) return { touched: false, matches: true, touchedValue: undefined }
    if (i === entry.path.length - 1) {
      const val = cursor[seg]
      return { touched: true, matches: isDeepStrictEqual(val, entry.value), touchedValue: val }
    }
    cursor = cursor[seg]
  }
  return { touched: false, matches: true, touchedValue: undefined }
}

function detectPolicyWriteViolations(
  policy: SystemPolicy,
  namespace: string,
  mode: 'update' | 'replace' | 'mutate',
  input: Record<string, JsonValue> | SettingsPathOpView[],
  descriptor: SettingsDescriptor | undefined,
): string[] {
  const locks = resolveNamespacePolicyLocks(policy, namespace)
  const violations: string[] = []
  const allowedPresets = locks.allowedPermissionPresets

  if (mode === 'update') {
    const patch = isPlainObject(input) ? input : {}
    for (const key of locks.forbiddenKeys) {
      if (Object.hasOwn(patch, key) && patch[key] !== undefined) violations.push(key)
    }
    for (const entry of locks.entries) {
      const status = inspectPatchAgainstEntry(patch, entry)
      if (status.touched && !status.matches) violations.push(entry.key)
    }
    if (allowedPresets !== undefined && Object.hasOwn(patch, 'defaultPreset') && patch.defaultPreset !== undefined) {
      if (typeof patch.defaultPreset !== 'string' || !allowedPresets.includes(patch.defaultPreset)) {
        violations.push('defaultPreset')
      }
    }
    for (const segments of locks.pathOnlyLocks) {
      const dummy: LockedFieldEntry = { path: segments, key: segments.join('.'), value: null }
      const status = inspectPatchAgainstEntry(patch, dummy)
      if (!status.touched) continue
      const currentHit = descriptor !== undefined ? lookupPath(descriptor.value, segments) : { present: false, value: undefined }
      if (!currentHit.present || !isDeepStrictEqual(currentHit.value, status.touchedValue)) {
        violations.push(dummy.key)
      }
    }
    return [...new Set(violations)]
  }

  if (mode === 'replace') {
    const rawSection = isPlainObject(input) ? input : {}
    const baseObj = descriptor !== undefined && isPlainObject(descriptor.base) ? descriptor.base : {}
    const nextSection = mergePlain(baseObj, rawSection)
    for (const key of locks.forbiddenKeys) {
      if (Object.hasOwn(nextSection, key) && nextSection[key] !== undefined) {
        violations.push(key)
      }
    }
    for (const entry of locks.entries) {
      const inSchema = descriptor === undefined || isPathInFormSchema(descriptor.schema, entry.path)
      if (inSchema) {
        const hit = lookupPath(nextSection, entry.path)
        if (!hit.present || !isDeepStrictEqual(hit.value, entry.value)) violations.push(entry.key)
      } else {
        const explicit = lookupPath(rawSection, entry.path)
        if (explicit.present && !isDeepStrictEqual(explicit.value, entry.value)) violations.push(entry.key)
      }
    }
    if (allowedPresets !== undefined) {
      const nextPreset = lookupPath(nextSection, ['defaultPreset'])
      if (nextPreset.present && (typeof nextPreset.value !== 'string' || !allowedPresets.includes(nextPreset.value))) {
        violations.push('defaultPreset')
      }
    }
    for (const segments of locks.pathOnlyLocks) {
      if (descriptor !== undefined && !isPathInFormSchema(descriptor.schema, segments)) continue
      const nextHit = lookupPath(nextSection, segments)
      const curHit = descriptor !== undefined ? lookupPath(descriptor.value, segments) : { present: false, value: undefined }
      if ((nextHit.present || curHit.present)
        && (!nextHit.present || !curHit.present || !isDeepStrictEqual(nextHit.value, curHit.value))) {
        violations.push(segments.join('.'))
      }
    }
    return [...new Set(violations)]
  }

  const ops = Array.isArray(input) ? input : []
  const currentObj = descriptor !== undefined && isPlainObject(descriptor.value) ? descriptor.value : {}
  const baseObj = descriptor !== undefined && isPlainObject(descriptor.base) ? descriptor.base : {}
  for (const op of ops) {
    if (op.op !== 'set') continue
    if (op.path.length === 0 && isPlainObject(op.value)) {
      for (const key of locks.forbiddenKeys) {
        if (Object.hasOwn(op.value, key) && op.value[key] !== undefined) violations.push(key)
      }
    } else if (op.path[0] !== undefined && locks.forbiddenKeys.includes(op.path[0])) {
      violations.push(op.path[0])
    }
  }

  const simulated = applyMutateOps(currentObj, baseObj, ops)
  const hasRootUnset = ops.some(op => op.op === 'unset' && op.path.length === 0)
  for (const entry of locks.entries) {
    const inSchema = descriptor === undefined || isPathInFormSchema(descriptor.schema, entry.path)
    const directUnset = ops.some(op => op.op === 'unset' && op.path.length > 0 && pathsOverlap(op.path, entry.path))
    if (directUnset) {
      violations.push(entry.key)
      continue
    }
    if (hasRootUnset && inSchema) {
      const baseHit = lookupPath(baseObj, entry.path)
      if (!baseHit.present || !isDeepStrictEqual(baseHit.value, entry.value)) {
        violations.push(entry.key)
        continue
      }
    }
    if (ops.some(op => op.op === 'set' && pathsOverlap(op.path, entry.path))) {
      const simHit = lookupPath(simulated, entry.path)
      if (!simHit.present || !isDeepStrictEqual(simHit.value, entry.value)) {
        violations.push(entry.key)
      }
    }
  }

  if (allowedPresets !== undefined && ops.some(op => pathsOverlap(op.path, ['defaultPreset']))) {
    const candidate = lookupPath(simulated, ['defaultPreset'])
    if (candidate.present && (typeof candidate.value !== 'string' || !allowedPresets.includes(candidate.value))) {
      violations.push('defaultPreset')
    }
  }

  for (const segments of locks.pathOnlyLocks) {
    if (!ops.some(op => pathsOverlap(op.path, segments))) continue
    if (ops.some(op => op.op === 'unset' && pathsOverlap(op.path, segments))) {
      violations.push(segments.join('.'))
      continue
    }
    const simHit = lookupPath(simulated, segments)
    const curHit = descriptor !== undefined ? lookupPath(currentObj, segments) : { present: false, value: undefined }
    if (!simHit.present || !curHit.present || !isDeepStrictEqual(simHit.value, curHit.value)) {
      violations.push(segments.join('.'))
    }
  }

  return [...new Set(violations)]
}

/** Check whether a settings namespace configures model providers in enterprise mode. */
function isProtectedModelNamespace(ctx: Context, namespace: string): boolean {
  if (PROTECTED_MODEL_NAMESPACES.has(namespace)) return true
  if (namespace === CUSTOM_MODEL_NAMESPACE) return false
  const providers = ctx.get('llm')?.listConfigurableProviders() ?? []
  return providers.some(provider => provider.settingsNs === namespace)
}

/** Whether a write input touches the reserved enterprise `intranet` custom-provider route. */
function touchesReservedIntranetProvider(
  mode: 'update' | 'replace' | 'mutate',
  input: Record<string, JsonValue> | SettingsPathOpView[],
  descriptor: SettingsDescriptor | undefined,
): boolean {
  const hasReservedProvider = (value: unknown): boolean =>
    isPlainObject(value)
    && Object.hasOwn(value, 'providers')
    && (!isPlainObject(value.providers)
      || Object.hasOwn(value.providers, RESERVED_CUSTOM_PROVIDER_PATH[1]))
  const currentHasReserved = descriptor !== undefined && hasReservedProvider(descriptor.value)
  if (mode === 'update') {
    // A non-object `providers` (null, array, primitive) replaces the whole
    // providers map during merge, taking the reserved route with it.
    if (!isPlainObject(input)) return currentHasReserved
    return hasReservedProvider(input)
  }
  if (mode === 'replace') {
    if (!isPlainObject(input)) return currentHasReserved
    return hasReservedProvider(input) || currentHasReserved
  }
  const ops = Array.isArray(input) ? input : []
  return ops.some((op) => {
    if (op.path.length === 0) {
      return currentHasReserved || (op.op === 'set' && hasReservedProvider(op.value))
    }
    return pathsOverlap(op.path, RESERVED_CUSTOM_PROVIDER_PATH)
  })
}

/** Read abort state afresh after an awaited provider or opener call. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

/** Host integrations replaceable by direct unit tests. */
export interface SettingsControllerInternals {
  /** Host text-editor integration used to open the settings document. */
  readonly openTextFile?: (path: string, signal: AbortSignal) => Promise<void>
}

/**
 * Project one redacted descriptor onto its wire view, field by field. The
 * Gateway returns a business result without decoding it, so a provider whose
 * descriptor carried extra enumerable properties would otherwise serialize them
 * to the caller.
 * @param descriptor - one descriptor read under `redactSecrets`.
 * @param policy - optional active system policy for attaching `lockedFields`.
 * @returns the same facts with nothing else attached.
 */
function namespaceView(descriptor: SettingsDescriptor, policy?: SystemPolicy): SettingsNamespaceView {
  const lockedFields = lockedFieldsForDescriptor(descriptor, policy)
  return {
    ns: String(descriptor.ns),
    autoGenerate: descriptor.autoGenerate,
    schema: descriptor.schema as JsonValue,
    value: descriptor.value as JsonValue,
    ...descriptor.base === undefined ? {} : { base: descriptor.base as JsonValue },
    ...descriptor.user === undefined ? {} : { user: descriptor.user as JsonValue },
    applies: descriptor.applies,
    secrets: (descriptor.secrets ?? []).map(secret => ({ path: [...secret.path], set: secret.set })),
    revision: descriptor.revision,
    ...lockedFields === undefined ? {} : { lockedFields },
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the `settings` Remote namespace. */
    settingsController: SettingsController
  }
}

/**
 * Host service backing the generated `ctx.remote.settings` namespace. Every
 * remote read uses `redactSecrets: true`, so a `role('secret')` field cannot
 * ride a response. Writes expose the settings service's merge, replacement,
 * and path-addressed operations, and classify every provider refusal as
 * `settings/conflict`, `settings/policy-locked`, or `settings/rejected`.
 */
export class SettingsController extends TypertRemoteService {
  private readonly openTextFile: (path: string, signal: AbortSignal) => Promise<void>

  /**
   * Register the settings namespace and mount the credentials and models
   * namespaces beside it. Settings and credentials stay registered when a
   * provider is absent so calls can return the configuration API's actionable
   * missing-provider diagnostic; models is registered only while the LLM
   * registry and the Agent default-model service are present.
   * @param ctx - Host context where settings and credential providers may be mounted.
   */
  constructor(ctx: Context, internals: SettingsControllerInternals = {}) {
    super(ctx, 'settingsController', { namespace: 'settings' })
    this.openTextFile = internals.openTextFile ?? openNativeTextFile
    ctx.plugin(CredentialsController)
    ctx.plugin(ModelController)
  }

  /**
   * Describe every registered namespace for a configuration page: redacted
   * layered values plus the serialized schema the page renders its form from.
   * @returns provider writability, local-document presence, and one view per namespace.
   * @throws RemoteError when no settings provider is mounted.
   */
  @Remote
  describe(): SettingsDescribeValue {
    const settings = this.provider()
    const policy = this.activeSystemPolicy()
    return {
      writable: settings.writable,
      hasDocument: true,
      namespaces: settings.describe({ redactSecrets: true }).map(descriptor => namespaceView(descriptor, policy)),
    }
  }

  /**
   * Merge a patch into one namespace's stored user section.
   * @param ns - namespace key to write.
   * @param patch - fields to merge into the user section.
   * @param expectedRevision - revision the caller read; `undefined` writes unconditionally.
   * @returns the namespace's redacted view after the write.
   * @throws RemoteError when the request is invalid, no provider is mounted, or the provider refuses the write.
   */
  @Remote
  update(
    ns: string,
    patch: Record<string, JsonValue>,
    expectedRevision: number | undefined,
  ): Promise<SettingsNamespaceView> {
    return this.write(ns, 'update', patch, expectedRevision)
  }

  /**
   * Replace one namespace's stored user section wholesale.
   * @param ns - namespace key to write.
   * @param section - complete replacement user section.
   * @param expectedRevision - revision the caller read; `undefined` writes unconditionally.
   * @returns the namespace's redacted view after the write.
   * @throws RemoteError when the request is invalid, no provider is mounted, or the provider refuses the write.
   */
  @Remote
  replace(
    ns: string,
    section: Record<string, JsonValue>,
    expectedRevision: number | undefined,
  ): Promise<SettingsNamespaceView> {
    return this.write(ns, 'replace', section, expectedRevision)
  }

  /**
   * Apply path-addressed edits to one namespace's user section, resolved against
   * the section as stored rather than against whatever the caller last read,
   * then answer with that namespace's new redacted view.
   * @param ns - namespace key to write.
   * @param ops - the edits to apply, in order.
   * @param expectedRevision - revision the caller read; `undefined` writes unconditionally.
   * @returns the namespace's redacted view after the write.
   * @throws RemoteError when the request is invalid, no provider is mounted, or the provider refuses the write.
   */
  @Remote
  async mutate(
    ns: string,
    ops: SettingsPathOpView[],
    expectedRevision: number | undefined,
  ): Promise<SettingsNamespaceView> {
    return this.write(ns, 'mutate', ops, expectedRevision)
  }

  /**
   * Materialize the provider-owned settings document and open it in a native text editor.
   * @param signal - caller lifetime; abort terminates preparation or the native command.
   * @returns confirmation after the native opener accepts the document.
   * @throws RemoteError when no document exists, preparation fails, or opening fails.
   */
  @Remote
  async openSettingsDocument(signal: AbortSignal): Promise<SettingsDocumentOpenValue> {
    const settings = this.provider()
    if (isAborted(signal)) throw new RemoteError('gateway/cancelled', 'settings document open was aborted', {})
    let path: string
    try {
      path = await settings.prepareDocument()
    } catch (error: unknown) {
      if (isAborted(signal)) throw new RemoteError('gateway/cancelled', 'settings document preparation was aborted', {})
      throw new RemoteError('gateway/internal', `settings document preparation failed: ${messageOf(error)}`, {}, { cause: error })
    }
    if (isAborted(signal)) throw new RemoteError('gateway/cancelled', 'settings document open was aborted', {})
    try {
      await this.openTextFile(path, signal)
      return { opened: true }
    } catch (error: unknown) {
      if (isAborted(signal)) throw new RemoteError('gateway/cancelled', 'settings document open was aborted', {})
      throw new RemoteError('gateway/internal', `path open failed: ${messageOf(error)}`, {}, { cause: error })
    }
  }

  private activeSystemPolicy(): SystemPolicy | undefined {
    return this.ctx.get('systemPolicy') ?? this.ctx.get('profileContext')?.systemPolicy
  }

  private async write(
    ns: string,
    mode: 'update' | 'replace' | 'mutate',
    input: Record<string, JsonValue> | SettingsPathOpView[],
    expectedRevision: number | undefined,
  ): Promise<SettingsNamespaceView> {
    const parsed = settingsNamespaceRequestSchema.safeParse({ ns })
    if (!parsed.success) {
      throw new RemoteError('gateway/bad-request', `invalid payload for settings.${mode}`, { issues: parsed.error.issues })
    }
    const namespace = parsed.data.ns
    if (this.ctx.get('enterpriseConfig') !== undefined && isProtectedModelNamespace(this.ctx, namespace)) {
      this.ctx.logger.warn(`model.config.write_rejected op=settings.${mode} ns=${namespace}`)
      throw new RemoteError(
        'settings/rejected',
        'Model provider configuration is managed by the enterprise deployment',
        { ns: namespace },
      )
    }
    const settings = this.provider()
    const policy = this.activeSystemPolicy()
    const currentDescriptor = settings.describe({ redactSecrets: true }).find(candidate => candidate.ns === namespace)
    if (
      this.ctx.get('enterpriseConfig') !== undefined
      && namespace === CUSTOM_MODEL_NAMESPACE
      && touchesReservedIntranetProvider(mode, input, currentDescriptor)
    ) {
      this.ctx.logger.warn(`model.config.write_rejected op=settings.${mode} ns=${namespace} reason=reserved-provider`)
      throw new RemoteError(
        'settings/rejected',
        'Model provider route "intranet" is reserved by the enterprise deployment',
        { ns: namespace },
      )
    }
    if (policy !== undefined) {
      const violations = detectPolicyWriteViolations(policy, namespace, mode, input, currentDescriptor)
      if (violations.length > 0) {
        this.ctx.logger.info(`settings.write.policy_locked op=settings.${mode} ns=${namespace} fields=${violations.join(',')}`)
        throw new RemoteError(
          'settings/policy-locked',
          `Configuration for "${namespace}" (${violations.join(', ')}) is locked by system policy and configured by administrator`,
          { ns: namespace, fields: violations, reason: 'policy-locked', source: policy.source },
        )
      }
    }
    try {
      if (mode === 'update') await settings.update(namespace, input, expectedRevision)
      else if (mode === 'replace') await settings.replace(namespace, input, expectedRevision)
      else await settings.mutate(namespace, input as SettingsPathOp[], expectedRevision)
    } catch (error: unknown) {
      const policyLocked = policyLockedOf(error)
      if (policyLocked !== undefined) {
        const fields = policyLocked.paths.length > 0 ? [...policyLocked.paths] : [namespace]
        this.ctx.logger.info(`settings.write.policy_locked op=settings.${mode} ns=${namespace} fields=${fields.join(',')}`)
        throw new RemoteError(
          'settings/policy-locked',
          policyLocked.message,
          { ns: namespace, fields, reason: 'policy-locked', source: policyLocked.source },
          { cause: error },
        )
      }
      throw rejected(ns, error)
    }
    const descriptor = settings.describe({ redactSecrets: true }).find(candidate => candidate.ns === namespace)
    if (descriptor === undefined) {
      // The write committed but the namespace vanished before this read: only a
      // concurrent registrant disposal can produce it.
      throw new RemoteError('gateway/internal', `settings namespace "${ns}" was disposed after the ${mode}`, {})
    }
    return namespaceView(descriptor, policy)
  }

  /** Resolve the optional provider or report how to supply it. */
  private provider(): SettingsForms {
    const settings = this.ctx.get('settings')
    if (settings === undefined) {
      throw new RemoteError(
        'gateway/internal',
        'settings service is absent: mount @deepseek-ai/dsh-settings with @deepseek-ai/dsh-config-editor in the profile composition',
        {},
      )
    }
    return settings
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface PolicyLockedFailure {
  readonly code: 'policy-locked'
  readonly message: string
  readonly target: string
  readonly paths: readonly string[]
  readonly source: SystemPolicySource
}

function policyLockedOf(error: unknown): PolicyLockedFailure | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  if (Reflect.get(error, 'code') !== 'policy-locked') return undefined
  const message: unknown = Reflect.get(error, 'message')
  const target: unknown = Reflect.get(error, 'target')
  const paths: unknown = Reflect.get(error, 'paths')
  const source: unknown = Reflect.get(error, 'source')
  if (typeof message !== 'string' || typeof target !== 'string' || !Array.isArray(paths)) return undefined
  if (source !== 'embedded' && source !== 'override') return undefined
  if (!paths.every((item: unknown): item is string => typeof item === 'string')) return undefined
  return { code: 'policy-locked', message, target, paths, source }
}

interface SettingsConflict {
  readonly code: 'SETTINGS_CONFLICT'
  readonly message: string
  readonly expected: number
  readonly actual: number
}

function settingsConflictOf(error: unknown): SettingsConflict | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  if (Reflect.get(error, 'code') !== 'SETTINGS_CONFLICT'
    || typeof Reflect.get(error, 'message') !== 'string'
    || typeof Reflect.get(error, 'expected') !== 'number'
    || typeof Reflect.get(error, 'actual') !== 'number') return undefined
  return error as SettingsConflict
}

/**
 * Classify one seam refusal. A stale writer is its own outcome, not a malformed
 * request: the client must re-read and re-apply rather than treat the write as
 * invalid.
 * @param ns - the namespace the write addressed.
 * @param error - whatever the seam threw.
 * @returns the failure to raise for that refusal.
 */
function rejected(ns: string, error: unknown): RemoteError {
  const conflict = settingsConflictOf(error)
  if (conflict !== undefined) {
    return new RemoteError(
      'settings/conflict',
      conflict.message,
      { ns, expected: conflict.expected, actual: conflict.actual },
      { cause: error },
    )
  }
  return new RemoteError('settings/rejected', messageOf(error), { ns }, { cause: error })
}

export default SettingsController
