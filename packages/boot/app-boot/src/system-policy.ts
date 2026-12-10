/**
 * Embedded and administrator-override system policy loader, validation,
 * lock metadata extraction, and typed lock errors.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { extname, isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import * as yaml from 'js-yaml'
import type { Inject } from '@deepseek-ai/cordis'
import { applyEntryPatches, entryListSchema, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { isJsExpr, type EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type { LockedPluginRule, SystemPolicy, SystemPolicySource } from './system-policy-types.ts'

export type { LockedPluginRule, SystemPolicy, SystemPolicySource } from './system-policy-types.ts'

/** Default filesystem path for administrator system policy overrides. */
export const DEFAULT_SYSTEM_POLICY_OVERRIDE_PATH = '/etc/dsh-kylin/policy.yml'

/** Structured failure reason reported while reading or validating a system policy. */
export type SystemPolicyErrorReason =
  | 'missing'
  | 'unreadable'
  | 'syntax'
  | 'js-expression'
  | 'invalid-format'
  | 'unknown-key'
  | 'invalid-value'

/** Typed startup failure raised when the active system policy file is missing or invalid. */
export class SystemPolicyError extends Error {
  /**
   * @param path - filesystem path of the policy file that failed.
   * @param field - offending field path when identifiable, or `undefined`.
   * @param reason - structured failure category.
   * @param detail - human-readable explanation excluding raw secret or document snippets.
   */
  constructor(
    readonly path: string,
    readonly field: string | undefined,
    readonly reason: SystemPolicyErrorReason,
    detail: string,
  ) {
    super(`System policy ${reason} in ${path}${field === undefined ? '' : ` (${field})`}: ${detail}`)
    this.name = 'SystemPolicyError'
  }
}

/** Typed error thrown when a configuration or plugin mutation violates the active system policy. */
export class PolicyLockedError extends Error {
  /** Machine-readable lock code aligned with Host write-route refusals. */
  readonly code = 'policy-locked' as const

  /**
   * @param target - target plugin entry id or settings namespace.
   * @param paths - locked field paths affected by the attempted mutation.
   * @param source - whether the active policy came from embedded defaults or an admin override.
   * @param sourcePath - filesystem path of the active policy file.
   */
  constructor(
    readonly target: string,
    readonly paths: readonly string[],
    readonly source: SystemPolicySource,
    readonly sourcePath: string,
  ) {
    const suffix = paths.length === 0 ? '' : ` (${paths.join(', ')})`
    super(`Configuration for "${target}"${suffix} is locked by system policy (${source}: ${sourcePath})`)
    this.name = 'PolicyLockedError'
  }
}

/**
 * Resolve the path to the embedded default system policy shipped with `@deepseek-ai/dsh-app-boot`.
 * @returns unconditional filesystem path to `resources/default-policy.yml`.
 */
export function resolveDefaultEmbeddedPolicyPath(): string {
  return fileURLToPath(new URL('../resources/default-policy.yml', import.meta.url))
}

const TOP_LEVEL_KEYS = new Set(['gatewayBase', 'allowedModelIds', 'patches'])
const PATCH_ENTRY_KEYS = new Set(['id', 'insert', 'name', 'config', 'group', 'disabled', 'inject', 'intercept', 'isolate'])
const ENTRY_OPTION_KEYS = new Set(['id', 'name', 'config', 'group', 'disabled', 'inject', 'intercept', 'isolate'])
const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
const APPROVAL_POLICIES = new Set(['ask', 'never'])
const INTRANET_SYNC_LOCKED_PATHS: readonly (readonly string[])[] = [
  ['baseUrl'],
  ['gatewayBase'],
  ['allowedModelIds'],
]
const PRESET_SHELL_APPROVAL_MODULES: readonly string[] = [
  '@deepseek-ai/dsh-tool-bash',
  '@deepseek-ai/dsh-tool-pwsh',
  '@deepseek-ai/dsh-tool-bash-persistent',
  '@deepseek-ai/dsh-tool-pwsh-persistent',
]
const PRESET_SHELL_APPROVAL_MODULE_SET = new Set(PRESET_SHELL_APPROVAL_MODULES)
const PRESET_SHELL_APPROVAL_TARGET_IDS = new Set([
  'tool-bash',
  'tool-pwsh',
  'persistent-bash',
  'persistent-pwsh',
])

const JS_EXPR_SENTINEL = Symbol('systemPolicyJsTag')
const JS_EXPR_TAGS = [
  'tag:yaml.org,2002:js',
  'tag:yaml.org,2002:js/undefined',
  'tag:yaml.org,2002:js/regexp',
  'tag:yaml.org,2002:js/function',
] as const
const JS_TAG_PROBE_SCHEMA = yaml.JSON_SCHEMA.extend(
  JS_EXPR_TAGS.flatMap(tag => (['scalar', 'sequence', 'mapping'] as const).map(
    kind => new yaml.Type(tag, {
      kind,
      resolve: () => true,
      construct: () => ({ [JS_EXPR_SENTINEL]: tag }),
    }),
  )),
)

type SanitizedEntry = {
  id: string
  name: string
  config?: unknown
  group?: boolean | null
  disabled?: boolean | null
  inject?: Inject | null
  intercept?: Record<string, unknown> | null
  isolate?: Record<string, true | string> | null
}

type SanitizedPatch = {
  id?: string
  insert?: EntryOptions[]
  name?: string
  config?: unknown
  group?: boolean | null
  disabled?: boolean | null
  inject?: Inject | null
  intercept?: Record<string, unknown> | null
  isolate?: Record<string, true | string> | null
}

interface ValidatedNode {
  readonly id: string | undefined
  readonly name: string | undefined
  readonly disabled: boolean | undefined
  readonly isGroup: boolean
  readonly isPreset: boolean
  readonly config: unknown
  readonly children: readonly ValidatedNode[]
}

interface ValidatedPatchRecord {
  readonly patch: PatchOptions
  readonly nodes: readonly ValidatedNode[]
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function errnoCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined
}

function matchesPluginTarget(id: unknown, name: unknown, targetId: string, targetName: string): boolean {
  return id === targetId || name === targetName
}

function stripIncludePrefix(id: string): string {
  return id.replace(/^include:/u, '')
}

function isCordisGroup(row: object): boolean {
  const group: unknown = Reflect.get(row, 'group')
  const name: unknown = Reflect.get(row, 'name')
  return group === true || name === 'cordis:group' || name === '@deepseek-ai/cordis-plugin-group'
}

function isAgentPreset(row: object): boolean {
  return Reflect.get(row, 'name') === '@deepseek-ai/dsh-agent-preset'
}

function isCordisInclude(row: object): boolean {
  const name: unknown = Reflect.get(row, 'name')
  return name === 'cordis:include' || name === '@deepseek-ai/cordis-plugin-include'
}

function readProp(row: object, key: string): unknown {
  const value: unknown = Reflect.get(row, key)
  return value
}

function joinFieldPath(parent: string, segment: string): string {
  if (segment.startsWith('[')) return `${parent}${segment}`
  return parent === '' ? segment : `${parent}.${segment}`
}

function findJsTagField(value: unknown, path = ''): string | undefined {
  if (isUnknownArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const hit = findJsTagField(value[index], joinFieldPath(path, `[${index}]`))
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (!isRecord(value)) return undefined
  if (Object.hasOwn(value, JS_EXPR_SENTINEL)) return path === '' ? undefined : path
  for (const [key, child] of Object.entries(value)) {
    const hit = findJsTagField(child, joinFieldPath(path, key))
    if (hit !== undefined) return hit
  }
  return undefined
}

function probeJsTagField(content: string): string | undefined {
  try {
    const probed: unknown = yaml.load(content, { schema: JS_TAG_PROBE_SCHEMA })
    return findJsTagField(probed)
  } catch {
    return undefined
  }
}

function isJsTagYamlError(error: unknown): boolean {
  return error instanceof yaml.YAMLException && /tag:yaml\.org,2002:js|!!js/u.test(error.message)
}

function parsePolicyYaml(content: string, filePath: string): unknown {
  try {
    return yaml.load(content, { schema: yaml.JSON_SCHEMA })
  } catch (error: unknown) {
    if (isJsTagYamlError(error)) {
      throw new SystemPolicyError(
        filePath,
        probeJsTagField(content),
        'js-expression',
        '!!js expressions are not allowed in system policy; only literal values are accepted',
      )
    }
    throw new SystemPolicyError(filePath, undefined, 'syntax', 'invalid YAML syntax; only JSON-schema literals are allowed')
  }
}

function validateHttpsAddress(value: unknown, filePath: string, field: string): string {
  if (typeof value !== 'string' || !/^https:\/\/[^/@?#\\\s]+(?:\/[^?#\\\s]*)?$/iu.test(value) || !URL.canParse(value)) {
    throw new SystemPolicyError(
      filePath,
      field,
      'invalid-value',
      `${field} must be an HTTPS URL without userinfo, query, or fragment`,
    )
  }
  return value
}

function sanitizeLiteralValue(value: unknown, filePath: string, field: string): unknown {
  if (value === null || value === undefined || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new SystemPolicyError(filePath, field, 'invalid-value', `${field} must be a finite literal number`)
    }
    return value
  }
  if (isUnknownArray(value)) {
    return Object.freeze(
      value.map((item, index) => sanitizeLiteralValue(item, filePath, joinFieldPath(field, `[${index}]`))),
    )
  }
  if (!isRecord(value)) {
    throw new SystemPolicyError(filePath, field, 'invalid-value', `${field} must be a JSON-schema literal value`)
  }
  if (Object.hasOwn(value, '__proto__')) {
    throw new SystemPolicyError(filePath, joinFieldPath(field, '__proto__'), 'unknown-key', 'disallowed property "__proto__"')
  }
  if (Object.hasOwn(value, '__jsExpr')) {
    throw new SystemPolicyError(
      filePath,
      field,
      'js-expression',
      'literal __jsExpr expressions are not allowed in system policy; only literal values are accepted',
    )
  }
  const cloned: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    cloned[key] = sanitizeLiteralValue(child, filePath, joinFieldPath(field, key))
  }
  return Object.freeze(cloned)
}

function validateLiteralRecord(
  value: unknown,
  filePath: string,
  field: string,
  detail: string,
): Record<string, unknown> | null | undefined {
  if (value === undefined || value === null) return value
  if (isRecord(value)) {
    const sanitized = sanitizeLiteralValue(value, filePath, field)
    if (isRecord(sanitized)) return sanitized
  }
  throw new SystemPolicyError(filePath, field, 'invalid-value', detail)
}

function validateInject(value: unknown, filePath: string, field: string): Inject | null | undefined {
  if (isUnknownArray(value)) {
    const names = value.map((item, index) => {
      if (!isNonEmptyString(item)) {
        throw new SystemPolicyError(
          filePath,
          joinFieldPath(field, `[${index}]`),
          'invalid-value',
          'inject array entries must be non-empty service names',
        )
      }
      return item
    })
    Object.freeze(names)
    return names
  }
  return validateLiteralRecord(value, filePath, field, 'inject must be an array of service names, an object, or null')
}

function validateIsolate(value: unknown, filePath: string, field: string): Record<string, true | string> | null | undefined {
  const record = validateLiteralRecord(value, filePath, field, 'isolate must be an object or null')
  if (record === undefined || record === null) return record
  const cloned: Record<string, true | string> = {}
  for (const [key, item] of Object.entries(record)) {
    if (item !== true && !isNonEmptyString(item)) {
      throw new SystemPolicyError(
        filePath,
        joinFieldPath(field, key),
        'invalid-value',
        'isolate values must be true or a non-empty string',
      )
    }
    cloned[key] = item
  }
  Object.freeze(cloned)
  return cloned
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  filePath: string,
  field: string,
): void {
  if (Object.hasOwn(record, '__proto__')) {
    throw new SystemPolicyError(filePath, joinFieldPath(field, '__proto__'), 'unknown-key', 'disallowed property "__proto__"')
  }
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new SystemPolicyError(filePath, joinFieldPath(field, key), 'unknown-key', `unknown field "${key}"`)
    }
  }
}

function validateTargetConfig(
  id: unknown,
  name: unknown,
  config: unknown,
  filePath: string,
  field: string,
): void {
  if (config === undefined) return
  if (matchesPluginTarget(id, name, 'permission', '@deepseek-ai/dsh-permission-presets')) {
    if (!isRecord(config)) {
      throw new SystemPolicyError(filePath, field, 'invalid-value', 'permission config must be an object')
    }
    if (Object.hasOwn(config, 'presets')) {
      if (!isRecord(config.presets)) {
        throw new SystemPolicyError(
          filePath,
          joinFieldPath(field, 'presets'),
          'invalid-value',
          'permission.presets must be an object',
        )
      }
      const presetEntries = Object.entries(config.presets)
      if (presetEntries.length === 0) {
        throw new SystemPolicyError(
          filePath,
          joinFieldPath(field, 'presets'),
          'invalid-value',
          'permission.presets must declare at least one preset',
        )
      }
      for (const [presetName, spec] of presetEntries) {
        const presetField = joinFieldPath(joinFieldPath(field, 'presets'), presetName)
        if (presetName === 'custom' || presetName === 'auto') {
          throw new SystemPolicyError(filePath, presetField, 'invalid-value', `preset name "${presetName}" is reserved`)
        }
        if (!isRecord(spec)) {
          throw new SystemPolicyError(filePath, presetField, 'invalid-value', `preset "${presetName}" must be an object`)
        }
      }
    }
    if (Object.hasOwn(config, 'defaultPreset')) {
      if (!isNonEmptyString(config.defaultPreset) || config.defaultPreset === 'custom' || config.defaultPreset === 'auto') {
        throw new SystemPolicyError(
          filePath,
          joinFieldPath(field, 'defaultPreset'),
          'invalid-value',
          'permission.defaultPreset must be a valid preset name',
        )
      }
    }
  }
  if (matchesPluginTarget(id, name, 'approval', '@deepseek-ai/dsh-user-approval')) {
    if (!isRecord(config)) {
      throw new SystemPolicyError(filePath, field, 'invalid-value', 'approval config must be an object')
    }
    if (Object.hasOwn(config, 'policy') && (typeof config.policy !== 'string' || !APPROVAL_POLICIES.has(config.policy))) {
      throw new SystemPolicyError(
        filePath,
        joinFieldPath(field, 'policy'),
        'invalid-value',
        'approval.policy must be "ask" or "never"',
      )
    }
  }
  if (matchesPluginTarget(id, name, 'sandbox-policy', '@deepseek-ai/dsh-sandbox-policy')) {
    if (!isRecord(config)) {
      throw new SystemPolicyError(filePath, field, 'invalid-value', 'sandbox-policy config must be an object')
    }
    if (Object.hasOwn(config, 'mode') && (typeof config.mode !== 'string' || !SANDBOX_MODES.has(config.mode))) {
      throw new SystemPolicyError(
        filePath,
        joinFieldPath(field, 'mode'),
        'invalid-value',
        'sandbox-policy.mode must be "read-only", "workspace-write", or "danger-full-access"',
      )
    }
  }
}

function readOptionalNonEmptyString(
  raw: Record<string, unknown>,
  key: string,
  filePath: string,
  field: string,
): string | undefined {
  if (!Object.hasOwn(raw, key)) return undefined
  const value = raw[key]
  if (!isNonEmptyString(value)) {
    throw new SystemPolicyError(filePath, joinFieldPath(field, key), 'invalid-value', `${key} must be a non-empty string`)
  }
  return value
}

function readOptionalBoolean(
  raw: Record<string, unknown>,
  key: string,
  filePath: string,
  field: string,
): boolean | undefined {
  if (!Object.hasOwn(raw, key)) return undefined
  const value = raw[key]
  if (typeof value !== 'boolean') {
    throw new SystemPolicyError(filePath, joinFieldPath(field, key), 'invalid-value', `${key} must be a boolean`)
  }
  return value
}

function validateCommonFields(
  raw: Record<string, unknown>,
  filePath: string,
  field: string,
): {
  id: string | undefined
  name: string | undefined
  group: boolean | undefined
  disabled: boolean | undefined
  inject: Inject | null | undefined
  intercept: Record<string, unknown> | null | undefined
  isolate: Record<string, true | string> | null | undefined
} {
  const id = readOptionalNonEmptyString(raw, 'id', filePath, field)
  const name = readOptionalNonEmptyString(raw, 'name', filePath, field)
  const group = readOptionalBoolean(raw, 'group', filePath, field)
  const disabled = readOptionalBoolean(raw, 'disabled', filePath, field)
  const inject = Object.hasOwn(raw, 'inject')
    ? validateInject(raw.inject, filePath, joinFieldPath(field, 'inject'))
    : undefined
  const intercept = Object.hasOwn(raw, 'intercept')
    ? validateLiteralRecord(
      raw.intercept,
      filePath,
      joinFieldPath(field, 'intercept'),
      'intercept must be an object or null',
    )
    : undefined
  const isolate = Object.hasOwn(raw, 'isolate')
    ? validateIsolate(raw.isolate, filePath, joinFieldPath(field, 'isolate'))
    : undefined
  return { id, name, group, disabled, inject, intercept, isolate }
}

function validatePresetSubPatch(raw: unknown, filePath: string, field: string): ValidatedNode {
  if (!isRecord(raw)) {
    throw new SystemPolicyError(filePath, field, 'invalid-format', 'agent-preset plugin entry must be an object')
  }
  assertAllowedKeys(raw, ENTRY_OPTION_KEYS, filePath, field)
  const common = validateCommonFields(raw, filePath, field)
  if (common.id === undefined && common.name === undefined) {
    throw new SystemPolicyError(filePath, field, 'invalid-format', 'agent-preset plugin entry must specify id or name')
  }
  const { sanitizedConfig, children } = validateEntryConfig(raw, common.id, common.name, filePath, field)
  return {
    id: common.id,
    name: common.name,
    disabled: common.disabled,
    isGroup: isCordisGroup(raw),
    isPreset: isAgentPreset(raw),
    config: sanitizedConfig,
    children,
  }
}

function validateEntryConfig(
  raw: Record<string, unknown>,
  commonId: string | undefined,
  commonName: string | undefined,
  filePath: string,
  field: string,
): { sanitizedConfig: unknown; children: readonly ValidatedNode[] } {
  if (!Object.hasOwn(raw, 'config')) return { sanitizedConfig: undefined, children: [] }
  const configField = joinFieldPath(field, 'config')
  if (isCordisGroup(raw)) {
    if (!isUnknownArray(raw.config)) {
      throw new SystemPolicyError(filePath, configField, 'invalid-format', 'cordis:group config must be an array')
    }
    const items = raw.config.map((item, index) => validateEntry(item, filePath, joinFieldPath(configField, `[${index}]`)))
    const entryChildren: EntryOptions[] = items.map(item => item.entry)
    Object.freeze(entryChildren)
    return {
      sanitizedConfig: entryChildren,
      children: items.map(item => item.node),
    }
  }
  const sanitizedConfig = sanitizeLiteralValue(raw.config, filePath, configField)
  validateTargetConfig(commonId, commonName, sanitizedConfig, filePath, configField)
  if (isAgentPreset(raw)) {
    if (!isRecord(sanitizedConfig)) {
      throw new SystemPolicyError(filePath, configField, 'invalid-format', 'agent-preset config must be an object')
    }
    if (Object.hasOwn(sanitizedConfig, 'plugins')) {
      if (!isUnknownArray(sanitizedConfig.plugins)) {
        throw new SystemPolicyError(
          filePath,
          joinFieldPath(configField, 'plugins'),
          'invalid-format',
          'agent-preset config.plugins must be an array',
        )
      }
      const pluginsField = joinFieldPath(configField, 'plugins')
      const children = sanitizedConfig.plugins.map((item, index) =>
        validatePresetSubPatch(item, filePath, joinFieldPath(pluginsField, `[${index}]`)),
      )
      return { sanitizedConfig, children }
    }
  }
  return { sanitizedConfig, children: [] }
}

function validateEntry(raw: unknown, filePath: string, field: string): { entry: EntryOptions; node: ValidatedNode } {
  if (!isRecord(raw)) {
    throw new SystemPolicyError(filePath, field, 'invalid-format', 'loader entry must be an object')
  }
  assertAllowedKeys(raw, ENTRY_OPTION_KEYS, filePath, field)
  const common = validateCommonFields(raw, filePath, field)
  if (common.id === undefined) {
    throw new SystemPolicyError(filePath, joinFieldPath(field, 'id'), 'invalid-format', 'inserted loader entry must specify id')
  }
  if (common.name === undefined) {
    throw new SystemPolicyError(filePath, joinFieldPath(field, 'name'), 'invalid-format', 'inserted loader entry must specify name')
  }
  const { sanitizedConfig, children } = validateEntryConfig(raw, common.id, common.name, filePath, field)
  const sanitized: SanitizedEntry = {
    id: common.id,
    name: common.name,
    ...(Object.hasOwn(raw, 'config') ? { config: sanitizedConfig } : {}),
    ...(common.group !== undefined ? { group: common.group } : {}),
    ...(common.disabled !== undefined ? { disabled: common.disabled } : {}),
    ...(common.inject !== undefined ? { inject: common.inject } : {}),
    ...(common.intercept !== undefined ? { intercept: common.intercept } : {}),
    ...(common.isolate !== undefined ? { isolate: common.isolate } : {}),
  }
  const entry: EntryOptions = sanitized
  Object.freeze(entry)
  return {
    entry,
    node: {
      id: common.id,
      name: common.name,
      disabled: common.disabled,
      isGroup: isCordisGroup(raw),
      isPreset: isAgentPreset(raw),
      config: sanitizedConfig,
      children,
    },
  }
}

function validatePatchList(list: readonly unknown[], filePath: string, prefix: string): ValidatedPatchRecord[] {
  return list.map((raw, index) => {
    const field = joinFieldPath(prefix, `[${index}]`)
    if (!isRecord(raw)) {
      throw new SystemPolicyError(filePath, field, 'invalid-format', 'policy patch entry must be an object')
    }
    assertAllowedKeys(raw, PATCH_ENTRY_KEYS, filePath, field)
    const common = validateCommonFields(raw, filePath, field)
    const hasInsert = Object.hasOwn(raw, 'insert')
    let insert: EntryOptions[] | undefined
    let insertNodes: ValidatedNode[] = []
    if (hasInsert) {
      if (!isUnknownArray(raw.insert)) {
        throw new SystemPolicyError(filePath, joinFieldPath(field, 'insert'), 'invalid-format', 'insert must be an array')
      }
      const insertField = joinFieldPath(field, 'insert')
      const items = raw.insert.map((item, childIndex) =>
        validateEntry(item, filePath, joinFieldPath(insertField, `[${childIndex}]`)),
      )
      insert = items.map(item => item.entry)
      Object.freeze(insert)
      insertNodes = items.map(item => item.node)
    } else if (common.id === undefined) {
      throw new SystemPolicyError(filePath, joinFieldPath(field, 'id'), 'invalid-format', 'non-insert patch entry must specify id')
    }
    const { sanitizedConfig, children } = validateEntryConfig(raw, common.id, common.name, filePath, field)
    const sanitized: SanitizedPatch = {
      ...(common.id !== undefined ? { id: common.id } : {}),
      ...(insert !== undefined ? { insert } : {}),
      ...(common.name !== undefined ? { name: common.name } : {}),
      ...(Object.hasOwn(raw, 'config') ? { config: sanitizedConfig } : {}),
      ...(common.group !== undefined ? { group: common.group } : {}),
      ...(common.disabled !== undefined ? { disabled: common.disabled } : {}),
      ...(common.inject !== undefined ? { inject: common.inject } : {}),
      ...(common.intercept !== undefined ? { intercept: common.intercept } : {}),
      ...(common.isolate !== undefined ? { isolate: common.isolate } : {}),
    }
    const patch: PatchOptions = sanitized
    Object.freeze(patch)
    const nodes: ValidatedNode[] = hasInsert
      ? insertNodes
      : [{
        id: common.id,
        name: common.name,
        disabled: common.disabled,
        isGroup: isCordisGroup(raw),
        isPreset: isAgentPreset(raw),
        config: sanitizedConfig,
        children,
      }]
    return { patch, nodes }
  })
}

function addConfigPath(
  target: Map<string, { paths: string[][]; seen: Set<string> }>,
  ns: string,
  segments: readonly string[],
): void {
  if (segments.length === 0) return
  let entry = target.get(ns)
  if (entry === undefined) {
    entry = { paths: [], seen: new Set<string>() }
    target.set(ns, entry)
  }
  const key = segments.join('\0')
  if (entry.seen.has(key)) return
  entry.seen.add(key)
  entry.paths.push([...segments])
}

function walkLockedConfigEntries(
  config: Record<string, unknown>,
  isPermission: boolean,
  isPreset: boolean,
  visit: (path: readonly string[], value: unknown) => void,
): void {
  const walk = (node: Record<string, unknown>, prefix: readonly string[]): void => {
    for (const [key, value] of Object.entries(node)) {
      if (isPreset && prefix.length === 0 && key === 'plugins') continue
      const next = [...prefix, key]
      // Lock permission.presets as a whole dictionary so users cannot add new presets (e.g. danger-full-access).
      if (isPermission && prefix.length === 0 && key === 'presets') {
        visit(next, value)
        continue
      }
      if (isRecord(value) && Object.keys(value).length > 0) {
        walk(value, next)
      } else {
        visit(next, value)
      }
    }
  }
  walk(config, [])
}

function collectConfigPaths(
  ns: string,
  config: Record<string, unknown>,
  isPermission: boolean,
  isPreset: boolean,
  target: Map<string, { paths: string[][]; seen: Set<string> }>,
): void {
  walkLockedConfigEntries(config, isPermission, isPreset, (next) => {
    addConfigPath(target, ns, next)
  })
}

function extractPolicyLocks(
  records: readonly ValidatedPatchRecord[],
  lockedGatewayBase: string | undefined,
  allowedModelIds: readonly string[] | undefined,
): {
  lockedPlugins: readonly LockedPluginRule[]
  lockedConfigPaths: Readonly<Record<string, readonly (readonly string[])[]>>
  allowedPermissionPresets: readonly string[] | undefined
  lockedApprovalPolicy: string | undefined
} {
  const pluginRules = new Map<string, LockedPluginRule>()
  const configPathsByNs = new Map<string, { paths: string[][]; seen: Set<string> }>()
  let allowedPermissionPresets: string[] | undefined
  let lockedApprovalPolicy: string | undefined

  const recordPluginLock = (id: string | undefined, name: string | undefined, disabled: boolean | undefined): void => {
    if (disabled === undefined) return
    const ruleId = id ?? name
    if (ruleId === undefined) return
    const existing = pluginRules.get(ruleId)
    const moduleName = name ?? existing?.moduleName
    pluginRules.set(ruleId, Object.freeze({
      id: ruleId,
      ...(moduleName !== undefined ? { moduleName } : {}),
      disabled,
    }))
  }

  const visitNode = (node: ValidatedNode): void => {
    recordPluginLock(node.id, node.name, node.disabled)
    if (node.isGroup) {
      node.children.forEach(visitNode)
      return
    }
    const isPermission = matchesPluginTarget(node.id, node.name, 'permission', '@deepseek-ai/dsh-permission-presets')
    if (node.id !== undefined && isRecord(node.config)) {
      collectConfigPaths(node.id, node.config, isPermission, node.isPreset, configPathsByNs)
    }
    if (isPermission && isRecord(node.config) && isRecord(node.config.presets)) {
      allowedPermissionPresets = Object.keys(node.config.presets)
    }
    if (matchesPluginTarget(node.id, node.name, 'approval', '@deepseek-ai/dsh-user-approval')
      && isRecord(node.config) && typeof node.config.policy === 'string') {
      lockedApprovalPolicy = node.config.policy
    }
    if (node.isPreset) {
      node.children.forEach(visitNode)
    }
  }

  for (const record of records) {
    record.nodes.forEach(visitNode)
  }

  if (lockedGatewayBase !== undefined || allowedModelIds !== undefined) {
    for (const path of INTRANET_SYNC_LOCKED_PATHS) {
      addConfigPath(configPathsByNs, 'llm-intranet-sync', path)
    }
  }

  const frozenPathsRecord: Record<string, readonly (readonly string[])[]> = {}
  for (const [ns, entry] of configPathsByNs.entries()) {
    frozenPathsRecord[ns] = Object.freeze(entry.paths.map(segments => Object.freeze(segments)))
  }

  return {
    lockedPlugins: Object.freeze([...pluginRules.values()]),
    lockedConfigPaths: Object.freeze(frozenPathsRecord),
    allowedPermissionPresets: allowedPermissionPresets === undefined ? undefined : Object.freeze(allowedPermissionPresets),
    lockedApprovalPolicy,
  }
}

function readPolicySource(
  embeddedPath: string,
  overridePath: string,
): { readonly source: SystemPolicySource; readonly sourcePath: string; readonly content: string } {
  try {
    return { source: 'override', sourcePath: overridePath, content: readFileSync(overridePath, 'utf8') }
  } catch (error: unknown) {
    if (errnoCode(error) !== 'ENOENT') {
      // An existing or inaccessible override file must fail closed without falling back to embedded defaults.
      throw new SystemPolicyError(overridePath, undefined, 'unreadable', 'failed to read system policy override file')
    }
  }
  try {
    return { source: 'embedded', sourcePath: embeddedPath, content: readFileSync(embeddedPath, 'utf8') }
  } catch (error: unknown) {
    if (errnoCode(error) === 'ENOENT') {
      throw new SystemPolicyError(embeddedPath, undefined, 'missing', 'embedded default system policy file does not exist')
    }
    throw new SystemPolicyError(embeddedPath, undefined, 'unreadable', 'failed to read embedded system policy file')
  }
}

/**
 * Read, validate, and compile the active system policy. When `overridePath` exists, it replaces the
 * embedded default policy whole; if `overridePath` exists and is unreadable or invalid, this function
 * throws {@link SystemPolicyError} and never falls back to `embeddedPath`.
 * @param options - optional embedded and override policy file paths.
 * @returns deeply frozen system policy snapshot and lock query helpers.
 * @throws {SystemPolicyError} when the active policy file is missing, unreadable, contains `!!js`, or fails validation.
 */
export function readSystemPolicy(
  options: {
    readonly embeddedPath?: string | undefined
    readonly overridePath?: string | undefined
  } = {},
): SystemPolicy {
  const embeddedPath = options.embeddedPath ?? resolveDefaultEmbeddedPolicyPath()
  const overridePath = options.overridePath ?? DEFAULT_SYSTEM_POLICY_OVERRIDE_PATH
  const { source, sourcePath, content } = readPolicySource(embeddedPath, overridePath)
  const parsed = parsePolicyYaml(content, sourcePath)
  if (parsed === undefined || parsed === null) {
    throw new SystemPolicyError(
      sourcePath,
      undefined,
      'invalid-format',
      'policy document must be a non-empty YAML patch array or policy object',
    )
  }

  let lockedGatewayBase: string | undefined
  let allowedModelIds: readonly string[] | undefined
  let validatedRecords: ValidatedPatchRecord[]

  if (isUnknownArray(parsed)) {
    validatedRecords = validatePatchList(parsed, sourcePath, '')
  } else if (isRecord(parsed)) {
    assertAllowedKeys(parsed, TOP_LEVEL_KEYS, sourcePath, '')
    if (!Object.hasOwn(parsed, 'patches') || !isUnknownArray(parsed.patches)) {
      throw new SystemPolicyError(sourcePath, 'patches', 'invalid-format', 'policy object must contain a "patches" array')
    }
    if (Object.hasOwn(parsed, 'gatewayBase')) {
      lockedGatewayBase = validateHttpsAddress(parsed.gatewayBase, sourcePath, 'gatewayBase')
    }
    if (Object.hasOwn(parsed, 'allowedModelIds')) {
      if (!isUnknownArray(parsed.allowedModelIds)) {
        throw new SystemPolicyError(
          sourcePath,
          'allowedModelIds',
          'invalid-value',
          'allowedModelIds must be an array of model id strings',
        )
      }
      const ids: string[] = []
      const seen = new Set<string>()
      for (let index = 0; index < parsed.allowedModelIds.length; index += 1) {
        const entry = parsed.allowedModelIds[index]
        if (!isNonEmptyString(entry)) {
          throw new SystemPolicyError(
            sourcePath,
            `allowedModelIds[${index}]`,
            'invalid-value',
            'allowedModelIds entries must be non-empty strings',
          )
        }
        if (!seen.has(entry)) {
          seen.add(entry)
          ids.push(entry)
        }
      }
      allowedModelIds = Object.freeze(ids)
    }
    validatedRecords = validatePatchList(parsed.patches, sourcePath, 'patches')
  } else {
    throw new SystemPolicyError(sourcePath, undefined, 'invalid-format', 'policy root must be a patch array or policy object')
  }

  const patches = Object.freeze(validatedRecords.map(record => record.patch))
  const locks = extractPolicyLocks(validatedRecords, lockedGatewayBase, allowedModelIds)

  return Object.freeze({
    source,
    sourcePath,
    patches,
    lockedPlugins: locks.lockedPlugins,
    lockedConfigPaths: locks.lockedConfigPaths,
    allowedPermissionPresets: locks.allowedPermissionPresets,
    lockedApprovalPolicy: locks.lockedApprovalPolicy,
    lockedGatewayBase,
    allowedModelIds,
    isPluginLocked(id: string, moduleName?: string): LockedPluginRule | undefined {
      const normalizedId = stripIncludePrefix(id)
      const byId = locks.lockedPlugins.find(rule => rule.id === normalizedId)
      if (byId !== undefined) return byId
      if (moduleName === undefined || moduleName === '') return undefined
      return locks.lockedPlugins.find(rule => rule.moduleName === moduleName)
    },
    isConfigPathLocked(ns: string, path: readonly string[]): boolean {
      if (path.length === 0) return false
      const candidates = locks.lockedConfigPaths[ns]
      if (candidates === undefined) return false
      return candidates.some(candidate => candidate.length <= path.length
        && candidate.every((segment, index) => segment === path[index]))
    },
  })
}

interface CompiledPluginRule {
  readonly id: string | undefined
  readonly moduleName: string | undefined
  readonly disabled: boolean
}

interface CompiledRequiredRule {
  readonly id: string | undefined
  readonly moduleName: string | undefined
}

interface CompiledConfigEntry {
  readonly path: readonly string[]
  readonly value: unknown
}

interface CompiledConfigLock {
  readonly id: string | undefined
  readonly moduleName: string | undefined
  readonly entries: readonly CompiledConfigEntry[]
  readonly stripPaths: readonly (readonly string[])[]
}

interface CompiledPresetPolicy {
  readonly pluginRules: readonly CompiledPluginRule[]
  readonly configLocks: readonly CompiledConfigLock[]
}

interface CompiledPolicy {
  readonly pluginRules: readonly CompiledPluginRule[]
  readonly requiredRules: readonly CompiledRequiredRule[]
  readonly configLocks: readonly CompiledConfigLock[]
  readonly presetPolicies: ReadonlyMap<string | undefined, CompiledPresetPolicy>
  readonly lockShellApprovalInAllPresets: boolean
}

const PRESET_SHELL_APPROVAL_LOCKS: readonly CompiledConfigLock[] = PRESET_SHELL_APPROVAL_MODULES.map(moduleName => ({
  id: undefined,
  moduleName,
  entries: [{ path: ['requireApprovalPerCommand'], value: true }],
  stripPaths: [],
}))

interface KnownEntryTarget {
  name: string | undefined
  isGroup: boolean
  isPreset: boolean
  isInclude: boolean
  disabled: unknown
  includeConfig: unknown
}

interface SanitizeState {
  readonly policy: SystemPolicy
  readonly compiled: CompiledPolicy
  readonly rootBaseUrl: string
  readonly knownTargets: Map<string, KnownEntryTarget>
  readonly usedIds: Set<string>
  anonCounter: number
}

/** Input patch layer owned by a user or launcher resource store. */
export interface SystemPolicyNamedLayer {
  /** Layer tag used to build deterministic synthetic ids for anonymous inserts. */
  readonly tag: string
  /** Raw patches belonging to this layer in application order. */
  readonly patches: readonly PatchOptions[]
}

/** Deferred resource-store patch callback evaluated against composed entries. */
export interface SystemPolicyResourceReader {
  /** Store tag used when sanitizing any deferred resource patches. */
  readonly tag: string
  /** Read private resource-store patches given the current composed entries. */
  readonly read: (entries: readonly EntryOptions[]) => PatchOptions[]
}

/** Inputs supplied by `readProfilePatches` to enforce system policy without mutating callers' layers. */
export interface ApplySystemPolicyOptions {
  /** Active frozen system policy snapshot to enforce. */
  readonly policy: SystemPolicy
  /** Profile root directory used as the base URL for relative `cordis:include` targets. */
  readonly profileDir: string
  /** Selected bundle patch layers applied before user overrides. */
  readonly bundlePatches: readonly PatchOptions[]
  /** Ordered user layers (profile, home, launch overlays) subject to strict sanitization. */
  readonly userLayers: readonly SystemPolicyNamedLayer[]
  /** Deferred launcher resource stores evaluated after user layers. */
  readonly resourceStores: readonly SystemPolicyResourceReader[]
  /** Resolves an optional telemetry opt-out patch based on pre-policy entries. */
  readonly resolveTelemetry: (entries: readonly EntryOptions[]) => PatchOptions | undefined
}

const compiledPolicyCache = new WeakMap<SystemPolicy, CompiledPolicy>()

function compilePolicyRules(policy: SystemPolicy): CompiledPolicy {
  const cached = compiledPolicyCache.get(policy)
  if (cached !== undefined) return cached

  const pluginRules: CompiledPluginRule[] = []
  const requiredRules: CompiledRequiredRule[] = []
  const configLocks: CompiledConfigLock[] = []
  const presetPolicies = new Map<string | undefined, { pluginRules: CompiledPluginRule[]; configLocks: CompiledConfigLock[] }>()

  const collectNodeRules = (
    node: object,
    targetPlugins: CompiledPluginRule[],
    targetRequired: CompiledRequiredRule[] | undefined,
    targetConfigs: CompiledConfigLock[],
    insidePreset: boolean,
  ): void => {
    const rawId = readProp(node, 'id')
    const rawName = readProp(node, 'name')
    const rawDisabled = readProp(node, 'disabled')
    const rawConfig = readProp(node, 'config')
    const id = isNonEmptyString(rawId) ? stripIncludePrefix(rawId) : undefined
    const moduleName = isNonEmptyString(rawName) ? rawName : undefined

    const isPreset = !insidePreset && isAgentPreset(node)
    const effectiveModuleName = isPreset ? undefined : moduleName

    if (typeof rawDisabled === 'boolean') {
      targetPlugins.push({ id, moduleName: effectiveModuleName, disabled: rawDisabled })
      if (!rawDisabled && targetRequired !== undefined) {
        targetRequired.push({ id, moduleName })
      }
    }

    if (isCordisGroup(node) && isUnknownArray(rawConfig)) {
      for (const child of rawConfig.filter(isRecord)) {
        collectNodeRules(child, targetPlugins, targetRequired, targetConfigs, insidePreset)
      }
      return
    }

    const isPermission = matchesPluginTarget(id, moduleName, 'permission', '@deepseek-ai/dsh-permission-presets')
    if (isRecord(rawConfig)) {
      const entries: CompiledConfigEntry[] = []
      walkLockedConfigEntries(rawConfig, isPermission, isPreset, (path, value) => {
        entries.push({ path, value })
      })
      if (entries.length > 0) {
        targetConfigs.push({ id, moduleName: effectiveModuleName, entries, stripPaths: [] })
      }
    }

    if (isPreset && isRecord(rawConfig) && isUnknownArray(rawConfig.plugins)) {
      let scoped = presetPolicies.get(id)
      if (scoped === undefined) {
        scoped = { pluginRules: [], configLocks: [] }
        presetPolicies.set(id, scoped)
      }
      for (const child of rawConfig.plugins.filter(isRecord)) {
        collectNodeRules(child, scoped.pluginRules, undefined, scoped.configLocks, true)
      }
    }
  }

  for (const patch of policy.patches) {
    const rawInsert = readProp(patch, 'insert')
    if (isUnknownArray(rawInsert)) {
      for (const child of rawInsert.filter(isRecord)) {
        collectNodeRules(child, pluginRules, requiredRules, configLocks, false)
      }
    } else {
      collectNodeRules(patch, pluginRules, requiredRules, configLocks, false)
    }
  }

  if (
    policy.lockedGatewayBase !== undefined
    || policy.allowedModelIds !== undefined
    || policy.lockedConfigPaths['llm-intranet-sync'] !== undefined
  ) {
    configLocks.push({
      id: 'llm-intranet-sync',
      moduleName: '@deepseek-ai/dsh-llm-intranet-sync',
      entries: [],
      stripPaths: INTRANET_SYNC_LOCKED_PATHS,
    })
  }

  const lockShellApprovalInAllPresets = [...presetPolicies.values()].some(preset =>
    preset.configLocks.some((lock) => {
      const targetsShellModule = lock.moduleName !== undefined
        ? PRESET_SHELL_APPROVAL_MODULE_SET.has(lock.moduleName)
        : lock.id !== undefined && PRESET_SHELL_APPROVAL_TARGET_IDS.has(lock.id)
      return targetsShellModule && lock.entries.some(entry =>
        entry.path.length === 1
        && entry.path[0] === 'requireApprovalPerCommand'
        && entry.value === true,
      )
    }),
  )

  const compiled: CompiledPolicy = {
    pluginRules,
    requiredRules,
    configLocks,
    presetPolicies,
    lockShellApprovalInAllPresets,
  }
  compiledPolicyCache.set(policy, compiled)
  return compiled
}

function ruleMatchesNode(
  ruleId: string | undefined,
  ruleModuleName: string | undefined,
  nodeId: string | undefined,
  nodeName: unknown,
): boolean {
  const normalizedId = nodeId === undefined ? undefined : stripIncludePrefix(nodeId)
  if (ruleId !== undefined && normalizedId === ruleId) return true
  return ruleModuleName !== undefined && isNonEmptyString(nodeName) && nodeName === ruleModuleName
}

function matchingPluginRules(
  id: string | undefined,
  name: unknown,
  rules: readonly CompiledPluginRule[],
): CompiledPluginRule[] {
  return rules.filter(rule => ruleMatchesNode(rule.id, rule.moduleName, id, name))
}

function matchingConfigLocks(
  id: string | undefined,
  name: unknown,
  locks: readonly CompiledConfigLock[],
): CompiledConfigLock[] {
  return locks.filter(lock => ruleMatchesNode(lock.id, lock.moduleName, id, name))
}

function resolvePluginDisableLock(
  id: string | undefined,
  name: unknown,
  rules: readonly CompiledPluginRule[],
  policy: SystemPolicy,
  field: string,
): boolean | undefined {
  const matched = matchingPluginRules(id, name, rules)
  if (matched.length === 0) return undefined
  let expected: boolean | undefined
  for (const rule of matched) {
    if (expected !== undefined && expected !== rule.disabled) {
      throw new SystemPolicyError(
        policy.sourcePath,
        field,
        'invalid-value',
        `entry "${field}" conflicts across locked system-policy plugin rules`,
      )
    }
    expected = rule.disabled
    if (!rule.disabled && rule.moduleName !== undefined && isNonEmptyString(name) && name !== rule.moduleName) {
      throw new SystemPolicyError(
        policy.sourcePath,
        field,
        'invalid-value',
        `required policy entry "${field}" must use module "${rule.moduleName}"`,
      )
    }
  }
  return expected
}

function containsJsExpr(value: unknown): boolean {
  if (isJsExpr(value)) return true
  if (isUnknownArray(value)) return value.some(containsJsExpr)
  if (isRecord(value)) return Object.values(value).some(containsJsExpr)
  return false
}

function setNestedLiteral(target: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let cursor = target
  for (const [index, segment] of path.entries()) {
    if (index === path.length - 1) {
      cursor[segment] = structuredClone(value)
    } else {
      const existing = cursor[segment]
      if (!isRecord(existing) || isJsExpr(existing)) {
        const fresh: Record<string, unknown> = {}
        cursor[segment] = fresh
        cursor = fresh
      } else {
        cursor = existing
      }
    }
  }
}

function stripConfigPath(target: Record<string, unknown>, path: readonly string[], onlyJsExpr: boolean): void {
  let cursor = target
  for (const [index, segment] of path.entries()) {
    if (!Object.hasOwn(cursor, segment)) return
    const child = cursor[segment]
    if (index === path.length - 1) {
      if (!onlyJsExpr || containsJsExpr(child)) Reflect.deleteProperty(cursor, segment)
      return
    }
    if (isJsExpr(child)) {
      Reflect.deleteProperty(cursor, segment)
      return
    }
    if (!isRecord(child)) return
    cursor = child
  }
}

function readNestedPath(
  root: unknown,
  path: readonly string[],
): { readonly found: boolean; readonly value: unknown; readonly jsExpr: boolean } {
  let current: unknown = root
  for (const segment of path) {
    if (!isRecord(current) || isJsExpr(current) || !Object.hasOwn(current, segment)) {
      return { found: false, value: undefined, jsExpr: isJsExpr(current) }
    }
    current = current[segment]
  }
  return { found: true, value: current, jsExpr: containsJsExpr(current) }
}

function stripLockedJsAndPaths(rawConfig: unknown, locks: readonly CompiledConfigLock[]): Record<string, unknown> {
  if (isJsExpr(rawConfig) || !isRecord(rawConfig)) return {}
  const next = structuredClone(rawConfig)
  for (const lock of locks) {
    for (const path of lock.stripPaths) stripConfigPath(next, path, false)
    for (const entry of lock.entries) stripConfigPath(next, entry.path, true)
  }
  return next
}

function applyConfigLocksToValue(rawConfig: unknown, locks: readonly CompiledConfigLock[]): unknown {
  const hasEntryLocks = locks.some(lock => lock.entries.length > 0)
  if (!hasEntryLocks && rawConfig === undefined) return undefined
  const next = stripLockedJsAndPaths(rawConfig, locks)
  for (const lock of locks) {
    for (const entry of lock.entries) setNestedLiteral(next, entry.path, entry.value)
  }
  return next
}

function effectiveScopedRules(
  compiled: CompiledPolicy,
  presetId: string | undefined,
  insidePreset: boolean,
): { readonly pluginRules: readonly CompiledPluginRule[]; readonly configLocks: readonly CompiledConfigLock[] } {
  const preset = presetId === undefined ? undefined : compiled.presetPolicies.get(presetId)
  const extraShellLocks = insidePreset && compiled.lockShellApprovalInAllPresets
    ? PRESET_SHELL_APPROVAL_LOCKS
    : []
  if (preset === undefined && extraShellLocks.length === 0) {
    return { pluginRules: compiled.pluginRules, configLocks: compiled.configLocks }
  }
  return {
    pluginRules: preset === undefined ? compiled.pluginRules : [...compiled.pluginRules, ...preset.pluginRules],
    configLocks: [
      ...compiled.configLocks,
      ...(preset === undefined ? [] : preset.configLocks),
      ...extraShellLocks,
    ],
  }
}

interface IncludeResolution {
  readonly canonical: string
  readonly childBaseUrl: string
  readonly fromDisk: boolean
  readonly configObject: Record<string, unknown>
  readonly children: EntryOptions[]
  readonly includePatches: PatchOptions[]
}

function resolveIncludeChildren(
  rawConfig: unknown,
  baseUrl: string,
  policy: SystemPolicy,
  field: string,
  visitedFiles: Set<string>,
): IncludeResolution {
  if (isJsExpr(rawConfig)) {
    throw new SystemPolicyError(
      policy.sourcePath,
      field,
      'js-expression',
      'cordis:include config must be literal under active system policy',
    )
  }
  if (!isRecord(rawConfig)) {
    throw new SystemPolicyError(policy.sourcePath, field, 'invalid-format', 'cordis:include config must be an object')
  }
  const pathField = `${field}.path`
  if (isJsExpr(rawConfig.path)) {
    throw new SystemPolicyError(
      policy.sourcePath,
      pathField,
      'js-expression',
      'cordis:include config.path must be literal under active system policy',
    )
  }
  if (typeof rawConfig.path !== 'string') {
    throw new SystemPolicyError(policy.sourcePath, pathField, 'invalid-value', 'cordis:include config.path must be a string')
  }
  const ext = extname(rawConfig.path)
  if (!['.yml', '.yaml', '.json'].includes(ext)) {
    throw new SystemPolicyError(
      policy.sourcePath,
      pathField,
      'invalid-value',
      `unsupported cordis:include extension "${ext}"`,
    )
  }
  const requested = rawConfig.path.startsWith('file:')
    ? fileURLToPath(rawConfig.path)
    : isAbsolute(rawConfig.path)
      ? rawConfig.path
      : fileURLToPath(new URL(rawConfig.path, baseUrl))
  const canonical = existsSync(requested) ? realpathSync(requested) : requested
  if (visitedFiles.has(canonical)) {
    throw new SystemPolicyError(
      policy.sourcePath,
      pathField,
      'invalid-value',
      `cyclic cordis:include reference to ${requested}`,
    )
  }

  let source: unknown
  let fromDisk = false
  let content: string | undefined
  try {
    content = readFileSync(requested, 'utf8')
    fromDisk = true
  } catch (error: unknown) {
    if (errnoCode(error) !== 'ENOENT') {
      throw new SystemPolicyError(policy.sourcePath, pathField, 'unreadable', `failed to read cordis:include file ${requested}`)
    }
    if (rawConfig.initial === undefined) {
      throw new SystemPolicyError(policy.sourcePath, pathField, 'missing', `cordis:include file not found: ${requested}`)
    }
    if (isJsExpr(rawConfig.initial)) {
      throw new SystemPolicyError(policy.sourcePath, `${field}.initial`, 'js-expression', 'cordis:include initial must be literal')
    }
    source = rawConfig.initial
  }

  if (content !== undefined) {
    try {
      source = ext === '.json' ? JSON.parse(content) : yaml.load(content, { schema: entryListSchema })
    } catch {
      throw new SystemPolicyError(policy.sourcePath, pathField, 'syntax', `failed to parse cordis:include file ${requested}`)
    }
  }
  if (!isUnknownArray(source)) {
    throw new SystemPolicyError(
      policy.sourcePath,
      pathField,
      'invalid-format',
      'cordis:include entries must be a top-level array',
    )
  }

  let includePatches: PatchOptions[] = []
  if (rawConfig.patches !== undefined) {
    if (isJsExpr(rawConfig.patches)) {
      throw new SystemPolicyError(
        policy.sourcePath,
        `${field}.patches`,
        'js-expression',
        'cordis:include patches must be literal',
      )
    }
    if (!isUnknownArray(rawConfig.patches) || !rawConfig.patches.every(item => isRecord(item) && !isJsExpr(item))) {
      throw new SystemPolicyError(
        policy.sourcePath,
        `${field}.patches`,
        'invalid-format',
        'cordis:include patches must be an array of mapping objects',
      )
    }
    includePatches = structuredClone(rawConfig.patches) as PatchOptions[]
  }

  const children = applyEntryPatches(
    structuredClone(source) as EntryOptions[],
    structuredClone(includePatches),
    () => {},
  )
  return {
    canonical,
    childBaseUrl: pathToFileURL(requested).href,
    fromDisk,
    configObject: rawConfig,
    children,
    includePatches,
  }
}

function assertLiteralGroupConfig(rawConfig: unknown, policy: SystemPolicy, field: string): void {
  if (isJsExpr(rawConfig)) {
    throw new SystemPolicyError(policy.sourcePath, `${field}.config`, 'js-expression', 'cordis:group config must be literal')
  }
}

function readLiteralPresetPlugins(
  rawConfig: unknown,
  policy: SystemPolicy,
  field: string,
): readonly unknown[] | undefined {
  if (isJsExpr(rawConfig)) {
    throw new SystemPolicyError(policy.sourcePath, `${field}.config`, 'js-expression', 'agent-preset config must be literal')
  }
  if (!isRecord(rawConfig) || !Object.hasOwn(rawConfig, 'plugins')) return undefined
  if (isJsExpr(rawConfig.plugins)) {
    throw new SystemPolicyError(
      policy.sourcePath,
      `${field}.config.plugins`,
      'js-expression',
      'agent-preset config.plugins must be literal',
    )
  }
  if (!isUnknownArray(rawConfig.plugins)) {
    throw new SystemPolicyError(
      policy.sourcePath,
      `${field}.config.plugins`,
      'invalid-format',
      'agent-preset config.plugins must be an array',
    )
  }
  return rawConfig.plugins
}

function verifyTreeCompliance(
  rows: readonly object[],
  baseUrl: string,
  compiled: CompiledPolicy,
  policy: SystemPolicy,
  requireAllRootRules: boolean,
  initialInsidePreset = false,
): void {
  const rootRequiredCounts = new Map<CompiledRequiredRule, number>()
  const visitedFiles = new Set<string>()

  const inspect = (
    items: readonly object[],
    currentBaseUrl: string,
    presetId: string | undefined,
    ancestorDisabled: boolean,
    prefix: string,
    scopedRequiredCounts: Map<CompiledRequiredRule, number>,
    insidePreset: boolean,
  ): void => {
    const { pluginRules, configLocks } = effectiveScopedRules(compiled, presetId, insidePreset)
    for (const [index, row] of items.entries()) {
      const rawId = readProp(row, 'id')
      const rawName = readProp(row, 'name')
      const rawDisabled = readProp(row, 'disabled')
      const rawConfig = readProp(row, 'config')
      const rawGroup = readProp(row, 'group')
      const id = isNonEmptyString(rawId) ? rawId : undefined
      const label = id ?? (isNonEmptyString(rawName) ? rawName : `${prefix}[${index}]`)
      const field = `${prefix}[${index}]`

      const disabledLock = resolvePluginDisableLock(id, rawName, pluginRules, policy, label)
      // In vendor/loader Entry.disabled, `group: true` keeps the group node itself active while
      // propagating `disabled: true` from any ancestor group to non-group descendants.
      const selfDisabled = rawDisabled === true && rawGroup !== true
      const effectiveDisabled = rawGroup === true ? false : (ancestorDisabled || selfDisabled)

      if (disabledLock === true && (!effectiveDisabled || isJsExpr(rawDisabled))) {
        throw new SystemPolicyError(
          policy.sourcePath,
          label,
          'invalid-value',
          `plugin "${label}" is disabled by system policy`,
        )
      }
      if (disabledLock === false) {
        const invalidDisabled = requireAllRootRules
          ? (rawDisabled !== false || ancestorDisabled)
          : (rawDisabled === true || isJsExpr(rawDisabled) || ancestorDisabled)
        if (invalidDisabled) {
          throw new SystemPolicyError(
            policy.sourcePath,
            label,
            'invalid-value',
            `required policy plugin "${label}" must remain enabled (disabled: false)`,
          )
        }
        for (const rule of compiled.requiredRules) {
          if (ruleMatchesNode(rule.id, rule.moduleName, id, rawName)) {
            const count = (scopedRequiredCounts.get(rule) ?? 0) + 1
            if (count > 1) {
              throw new SystemPolicyError(
                policy.sourcePath,
                String(rule.id),
                'invalid-value',
                `duplicate entries for required policy plugin "${String(rule.id)}" are not allowed`,
              )
            }
            scopedRequiredCounts.set(rule, count)
          }
        }
      }

      const locks = matchingConfigLocks(id, rawName, configLocks)
      for (const lock of locks) {
        if (isJsExpr(rawConfig)) {
          throw new SystemPolicyError(
            policy.sourcePath,
            `${label}.config`,
            'js-expression',
            `plugin "${label}" cannot replace locked config with !!js`,
          )
        }
        for (const path of lock.stripPaths) {
          const hit = readNestedPath(rawConfig, path)
          if (hit.found || hit.jsExpr) {
            throw new SystemPolicyError(
              policy.sourcePath,
              `${label}.${path.join('.')}`,
              hit.jsExpr ? 'js-expression' : 'invalid-value',
              `plugin "${label}" field "${path.join('.')}" is locked by system policy`,
            )
          }
        }
        for (const entry of lock.entries) {
          const hit = readNestedPath(rawConfig, entry.path)
          if (hit.jsExpr) {
            throw new SystemPolicyError(
              policy.sourcePath,
              `${label}.${entry.path.join('.')}`,
              'js-expression',
              `plugin "${label}" locked field "${entry.path.join('.')}" cannot contain !!js`,
            )
          }
          if (!hit.found || !isDeepStrictEqual(hit.value, entry.value)) {
            throw new SystemPolicyError(
              policy.sourcePath,
              `${label}.${entry.path.join('.')}`,
              'invalid-value',
              `plugin "${label}" locked field "${entry.path.join('.')}" does not match system policy`,
            )
          }
        }
      }

      if (isCordisGroup(row)) {
        assertLiteralGroupConfig(rawConfig, policy, label)
        if (isUnknownArray(rawConfig)) {
          const nextDisabled = ancestorDisabled || rawDisabled === true || isJsExpr(rawDisabled)
          inspect(
            rawConfig.filter(isRecord),
            currentBaseUrl,
            presetId,
            nextDisabled,
            `${field}.config`,
            scopedRequiredCounts,
            insidePreset,
          )
        }
        continue
      }

      if (isAgentPreset(row)) {
        const plugins = readLiteralPresetPlugins(rawConfig, policy, label)
        if (plugins !== undefined) {
          inspect(plugins.filter(isRecord), currentBaseUrl, id, false, `${field}.config.plugins`, new Map(), true)
        }
        continue
      }

      if (isCordisInclude(row) && !effectiveDisabled) {
        if (isJsExpr(rawDisabled)) {
          throw new SystemPolicyError(
            policy.sourcePath,
            `${label}.disabled`,
            'js-expression',
            'cordis:include disabled must be literal under active system policy',
          )
        }
        const resolved = resolveIncludeChildren(rawConfig, currentBaseUrl, policy, `${field}.config`, visitedFiles)
        visitedFiles.add(resolved.canonical)
        try {
          inspect(
            resolved.children,
            resolved.childBaseUrl,
            presetId,
            false,
            `${field}.include`,
            new Map(),
            insidePreset,
          )
        } finally {
          visitedFiles.delete(resolved.canonical)
        }
      }
    }
  }

  inspect(rows, baseUrl, undefined, false, 'entries', rootRequiredCounts, initialInsidePreset)

  if (requireAllRootRules) {
    for (const rule of compiled.requiredRules) {
      if ((rootRequiredCounts.get(rule) ?? 0) === 0) {
        throw new SystemPolicyError(
          policy.sourcePath,
          String(rule.id),
          'invalid-value',
          `required policy plugin "${String(rule.id)}" is missing from composition`,
        )
      }
    }
  }
}

function nextAnonymousId(state: SanitizeState, layerTag: string, path: readonly number[]): string {
  const base = `__policy_anon_${layerTag}_${path.join('_')}_${state.anonCounter++}`
  let candidate = base
  let suffix = 1
  while (state.usedIds.has(candidate)) {
    candidate = `${base}_${suffix++}`
  }
  state.usedIds.add(candidate)
  return candidate
}

function inspectUserIncludeRow(
  rawDisabled: unknown,
  rawConfig: unknown,
  state: SanitizeState,
  presetId: string | undefined,
  insidePreset: boolean,
  field: string,
): void {
  if (rawDisabled === true) return
  if (isJsExpr(rawDisabled)) {
    throw new SystemPolicyError(
      state.policy.sourcePath,
      `${field}.disabled`,
      'js-expression',
      'cordis:include disabled must be literal under active system policy',
    )
  }
  const visited = new Set<string>()
  const resolved = resolveIncludeChildren(rawConfig, state.rootBaseUrl, state.policy, `${field}.config`, visited)
  visited.add(resolved.canonical)
  const { pluginRules, configLocks } = effectiveScopedRules(state.compiled, presetId, insidePreset)
  const effectiveCompiled: CompiledPolicy = {
    pluginRules,
    requiredRules: state.compiled.requiredRules,
    configLocks,
    presetPolicies: state.compiled.presetPolicies,
    lockShellApprovalInAllPresets: state.compiled.lockShellApprovalInAllPresets,
  }
  verifyTreeCompliance(resolved.children, resolved.childBaseUrl, effectiveCompiled, state.policy, false, insidePreset)
}

function sanitizeUserPresetPlugins(
  plugins: readonly unknown[],
  state: SanitizeState,
  presetId: string | undefined,
  field: string,
): void {
  const { pluginRules, configLocks } = effectiveScopedRules(state.compiled, presetId, true)

  const walk = (items: readonly unknown[], prefix: string): void => {
    for (const [index, item] of items.entries()) {
      if (!isRecord(item)) continue
      const rawId: unknown = item.id
      const rawName: unknown = item.name
      const rawDisabled: unknown = item.disabled
      const id = isNonEmptyString(rawId) ? rawId : undefined
      const itemField = `${prefix}[${index}]`

      resolvePluginDisableLock(id, rawName, pluginRules, state.policy, id ?? itemField)

      if (isCordisGroup(item)) {
        assertLiteralGroupConfig(item.config, state.policy, itemField)
        if (isUnknownArray(item.config)) {
          walk(item.config, `${itemField}.config`)
        }
        continue
      }

      if (isCordisInclude(item)) {
        inspectUserIncludeRow(rawDisabled, item.config, state, presetId, true, itemField)
        continue
      }

      const locks = matchingConfigLocks(id, rawName, configLocks)
      if (locks.length > 0 && Object.hasOwn(item, 'config')) {
        item.config = stripLockedJsAndPaths(item.config, locks)
      }
    }
  }

  walk(plugins, field)
}

function sanitizePresetPatchConfig(row: object, id: string, state: SanitizeState): void {
  const locks = matchingConfigLocks(id, readProp(row, 'name'), state.compiled.configLocks)
  if (!Object.hasOwn(row, 'config')) return
  const rawConfig = readProp(row, 'config')
  const plugins = readLiteralPresetPlugins(rawConfig, state.policy, id)
  if (!isRecord(rawConfig)) return
  if (plugins !== undefined) {
    sanitizeUserPresetPlugins(plugins, state, id, `${id}.config.plugins`)
  }
  if (locks.length > 0) {
    const stripped = stripLockedJsAndPaths(rawConfig, locks)
    if (plugins !== undefined) stripped.plugins = plugins
    Reflect.set(row, 'config', stripped)
  }
}

function sanitizeInsertEntries(
  entries: readonly object[],
  state: SanitizeState,
  layerTag: string,
  isUserLayer: boolean,
  pathPrefix: readonly number[],
): void {
  for (const [index, rawEntry] of entries.entries()) {
    const path = [...pathPrefix, index]
    const rawId = readProp(rawEntry, 'id')
    const rawName = readProp(rawEntry, 'name')
    const rawDisabled = readProp(rawEntry, 'disabled')
    const rawConfig = readProp(rawEntry, 'config')
    const id = isNonEmptyString(rawId) ? rawId : nextAnonymousId(state, layerTag, path)
    if (!isNonEmptyString(rawId)) Reflect.set(rawEntry, 'id', id)
    else state.usedIds.add(id)

    resolvePluginDisableLock(id, rawName, state.compiled.pluginRules, state.policy, id)

    const isGroup = isCordisGroup(rawEntry)
    const isPreset = isAgentPreset(rawEntry)
    const isInclude = isCordisInclude(rawEntry)
    state.knownTargets.set(id, {
      name: isNonEmptyString(rawName) ? rawName : undefined,
      isGroup,
      isPreset,
      isInclude,
      disabled: rawDisabled,
      includeConfig: isInclude ? rawConfig : undefined,
    })

    if (isGroup) {
      if (isUserLayer) assertLiteralGroupConfig(rawConfig, state.policy, id)
      if (isUnknownArray(rawConfig)) {
        sanitizeInsertEntries(rawConfig.filter(isRecord), state, layerTag, isUserLayer, path)
      }
      continue
    }

    if (isPreset) {
      if (isUserLayer) sanitizePresetPatchConfig(rawEntry, id, state)
      continue
    }

    if (isInclude) {
      if (isUserLayer) inspectUserIncludeRow(rawDisabled, rawConfig, state, undefined, false, id)
      continue
    }

    if (isUserLayer && Object.hasOwn(rawEntry, 'config')) {
      const locks = matchingConfigLocks(id, rawName, state.compiled.configLocks)
      if (locks.length > 0) Reflect.set(rawEntry, 'config', stripLockedJsAndPaths(rawConfig, locks))
    }
  }
}

function sanitizeLayerPatches(
  rawPatches: readonly PatchOptions[],
  state: SanitizeState,
  layerTag: string,
  isUserLayer: boolean,
): PatchOptions[] {
  const patches = structuredClone([...rawPatches])
  for (const [index, patch] of patches.entries()) {
    const rawId = readProp(patch, 'id')
    const rawName = readProp(patch, 'name')
    const rawDisabled = readProp(patch, 'disabled')
    const rawInsert = readProp(patch, 'insert')
    const id = isNonEmptyString(rawId) ? rawId : undefined

    if (rawInsert !== undefined) {
      if (!isUnknownArray(rawInsert)) {
        throw new SystemPolicyError(
          state.policy.sourcePath,
          `${layerTag}[${index}].insert`,
          isJsExpr(rawInsert) ? 'js-expression' : 'invalid-format',
          'insert list must be a literal array under active system policy',
        )
      }
      sanitizeInsertEntries(rawInsert.filter(isRecord), state, layerTag, isUserLayer, [index])
      continue
    }

    if (id === undefined) continue
    const known = state.knownTargets.get(id)
    const targetName = isNonEmptyString(rawName) ? rawName : known?.name
    if (isNonEmptyString(rawName) && known?.name !== undefined && rawName !== known.name) continue

    const isGroup = isCordisGroup(patch) || known?.isGroup === true
    const isPreset = isAgentPreset(patch) || known?.isPreset === true
    const isInclude = isCordisInclude(patch) || known?.isInclude === true

    if (isGroup) {
      if (Object.hasOwn(patch, 'config')) {
        const rawConfig = readProp(patch, 'config')
        if (isUserLayer) assertLiteralGroupConfig(rawConfig, state.policy, id)
        if (isUnknownArray(rawConfig)) {
          sanitizeInsertEntries(rawConfig.filter(isRecord), state, layerTag, isUserLayer, [index])
        }
      }
      continue
    }

    if (isPreset) {
      if (isUserLayer) sanitizePresetPatchConfig(patch, id, state)
      continue
    }

    if (isInclude) {
      const effectiveDisabled = Object.hasOwn(patch, 'disabled') ? rawDisabled : known?.disabled
      const rawPatchConfig = readProp(patch, 'config')
      const effectiveConfig = Object.hasOwn(patch, 'config') ? rawPatchConfig : known?.includeConfig
      if (known !== undefined) {
        if (Object.hasOwn(patch, 'disabled')) known.disabled = rawDisabled
        if (Object.hasOwn(patch, 'config')) known.includeConfig = rawPatchConfig
      }
      if (isUserLayer) inspectUserIncludeRow(effectiveDisabled, effectiveConfig, state, undefined, false, id)
      continue
    }

    if (isUserLayer && Object.hasOwn(patch, 'config')) {
      const locks = matchingConfigLocks(id, targetName, state.compiled.configLocks)
      if (locks.length > 0) Reflect.set(patch, 'config', stripLockedJsAndPaths(readProp(patch, 'config'), locks))
    }
  }
  return patches
}

interface EnforceResult {
  readonly patches: PatchOptions[]
  readonly changed: boolean
  readonly hasRequiredDescendant: boolean
  readonly hasDuplicateId: boolean
  readonly hasUnaddressableChange: boolean
}

function enforceEntryList(
  entries: readonly object[],
  compiled: CompiledPolicy,
  policy: SystemPolicy,
  baseUrl: string,
  presetId: string | undefined,
  seenScopeIds: Set<string>,
  insidePreset = false,
): EnforceResult {
  const { pluginRules, configLocks } = effectiveScopedRules(compiled, presetId, insidePreset)
  const patches: PatchOptions[] = []
  let anyChanged = false
  let hasRequiredDescendant = false
  let hasDuplicateId = false
  let hasUnaddressableChange = false

  for (const entry of entries) {
    const rawId = readProp(entry, 'id')
    const rawName = readProp(entry, 'name')
    const rawDisabled = readProp(entry, 'disabled')
    const rawConfig = readProp(entry, 'config')
    const rawGroup = readProp(entry, 'group')
    const id = isNonEmptyString(rawId) ? rawId : ''
    const isDuplicate = seenScopeIds.has(id)
    if (isDuplicate) hasDuplicateId = true
    seenScopeIds.add(id)

    const disabledLock = resolvePluginDisableLock(id, rawName, pluginRules, policy, id)
    if (disabledLock === false) hasRequiredDescendant = true

    let updatedDisabled: boolean | undefined
    let configChanged = false

    if (disabledLock !== undefined && rawDisabled !== disabledLock) {
      Reflect.set(entry, 'disabled', disabledLock)
      updatedDisabled = disabledLock
    }

    if (isCordisGroup(entry) && isUnknownArray(rawConfig)) {
      const childResult = enforceEntryList(
        rawConfig.filter(isRecord),
        compiled,
        policy,
        baseUrl,
        presetId,
        seenScopeIds,
        insidePreset,
      )
      if (childResult.hasDuplicateId) hasDuplicateId = true
      if (childResult.hasUnaddressableChange) hasUnaddressableChange = true
      if (childResult.hasRequiredDescendant) {
        hasRequiredDescendant = true
        const currentDisabled = readProp(entry, 'disabled')
        const clearsAncestorDisable = rawGroup === true
          ? currentDisabled !== undefined && currentDisabled !== null && currentDisabled !== false
          : currentDisabled !== false
        if (clearsAncestorDisable) {
          Reflect.set(entry, 'disabled', false)
          updatedDisabled = false
        }
      }
      if (rawGroup === true) {
        patches.push(...childResult.patches)
        if (childResult.changed) anyChanged = true
      } else if (childResult.changed) {
        configChanged = true
      }
    } else if (isAgentPreset(entry)) {
      const locks = matchingConfigLocks(id, rawName, configLocks)
      let nextConfig = locks.length > 0 ? applyConfigLocksToValue(rawConfig, locks) : rawConfig
      if (isRecord(nextConfig)) {
        const rawPlugins = nextConfig.plugins
        if (isUnknownArray(rawPlugins)) {
          const clonedPlugins = structuredClone(rawPlugins)
          enforceEntryList(clonedPlugins.filter(isRecord), compiled, policy, baseUrl, id, new Set(), true)
          const clonedConfig = nextConfig === rawConfig ? structuredClone(nextConfig) : nextConfig
          clonedConfig.plugins = clonedPlugins
          nextConfig = clonedConfig
        }
      }
      if (!isDeepStrictEqual(rawConfig, nextConfig)) {
        Reflect.set(entry, 'config', nextConfig)
        configChanged = true
      }
    } else if (isCordisInclude(entry) && rawDisabled !== true) {
      const visited = new Set<string>()
      const resolved = resolveIncludeChildren(rawConfig, baseUrl, policy, `${id}.config`, visited)
      visited.add(resolved.canonical)
      const subResult = enforceEntryList(
        resolved.children,
        compiled,
        policy,
        resolved.childBaseUrl,
        presetId,
        new Set(),
        insidePreset,
      )
      if (subResult.hasRequiredDescendant) hasRequiredDescendant = true
      if (subResult.changed) {
        if (resolved.fromDisk && (subResult.hasDuplicateId || subResult.hasUnaddressableChange)) {
          throw new SystemPolicyError(
            policy.sourcePath,
            `${id}.config`,
            'invalid-value',
            `included file ${resolved.canonical} contains unaddressable entries restricted by system policy`,
          )
        }
        const nextIncludeConfig = structuredClone(resolved.configObject)
        if (!resolved.fromDisk) {
          nextIncludeConfig.initial = resolved.children
        } else {
          nextIncludeConfig.patches = [...resolved.includePatches, ...subResult.patches]
        }
        Reflect.set(entry, 'config', nextIncludeConfig)
        configChanged = true
      }
    } else {
      const locks = matchingConfigLocks(id, rawName, configLocks)
      if (locks.length > 0) {
        const nextConfig = applyConfigLocksToValue(rawConfig, locks)
        if (!isDeepStrictEqual(rawConfig, nextConfig)) {
          Reflect.set(entry, 'config', nextConfig)
          configChanged = true
        }
      }
    }

    if (updatedDisabled !== undefined || configChanged) {
      anyChanged = true
      if (id === '' || isDuplicate) hasUnaddressableChange = true
      const patch: PatchOptions = { id }
      if (updatedDisabled !== undefined) patch.disabled = updatedDisabled
      if (configChanged) patch.config = structuredClone(readProp(entry, 'config'))
      patches.push(patch)
    }
  }

  return { patches, changed: anyChanged, hasRequiredDescendant, hasDuplicateId, hasUnaddressableChange }
}

/**
 * Verify that an already composed entry list satisfies every active system policy lock,
 * including nested `cordis:group`, `agent-preset.config.plugins`, and `cordis:include` subtrees.
 * @param entries - Composed root Loader entries to inspect.
 * @param policy - Active frozen system policy.
 * @param rootBaseUrl - File URL base used to resolve relative `cordis:include` targets.
 * @throws {SystemPolicyError} When any banned plugin is enabled, required core plugin is
 * missing/disabled/duplicated, or locked field carries an expression or non-policy value.
 */
export function verifyComposedSystemPolicy(
  entries: readonly EntryOptions[],
  policy: SystemPolicy,
  rootBaseUrl: string,
): void {
  verifyTreeCompliance(entries, rootBaseUrl, compilePolicyRules(policy), policy, true)
}

/**
 * Sanitize user/resource layers, apply the active system policy over all bundle, user,
 * resource-store, and telemetry layers without mutating callers' inputs, and verify the
 * final composed tree against every policy lock.
 * @param options - Active policy, profile directory, and ordered patch layer inputs.
 * @returns Detached ordered patches enforcing every system policy lock with zero redundant
 * missing-plugin warnings.
 * @throws {SystemPolicyError} When any layer bypasses policy via `!!js`, duplicate core-plugin
 * `id`, external `cordis:include`, or misses a required core plugin.
 */
export function applySystemPolicyToProfile(options: ApplySystemPolicyOptions): PatchOptions[] {
  const { policy, profileDir, bundlePatches, userLayers, resourceStores, resolveTelemetry } = options
  const compiled = compilePolicyRules(policy)
  const hasLocks = compiled.pluginRules.length > 0
    || compiled.configLocks.length > 0
    || compiled.presetPolicies.size > 0
  const rootBaseUrl = pathToFileURL(join(profileDir, 'cordis.yml')).href

  if (!hasLocks) {
    const patches = structuredClone([...bundlePatches, ...userLayers.flatMap(layer => layer.patches)])
    for (const store of resourceStores) {
      patches.push(...structuredClone(store.read(applyEntryPatches([], structuredClone(patches), () => {}))))
    }
    const telemetry = resolveTelemetry(applyEntryPatches([], structuredClone(patches), () => {}))
    if (telemetry !== undefined) patches.push(structuredClone(telemetry))
    return patches
  }

  const state: SanitizeState = {
    policy,
    compiled,
    rootBaseUrl,
    knownTargets: new Map(),
    usedIds: new Set(),
    anonCounter: 0,
  }

  const sanitizedPatches: PatchOptions[] = []
  sanitizedPatches.push(...sanitizeLayerPatches(bundlePatches, state, 'bundle', false))
  for (const layer of userLayers) {
    sanitizedPatches.push(...sanitizeLayerPatches(layer.patches, state, layer.tag, true))
  }
  for (const store of resourceStores) {
    const beforeStore = applyEntryPatches([], structuredClone(sanitizedPatches), () => {})
    const resourcePatches = store.read(beforeStore)
    sanitizedPatches.push(...sanitizeLayerPatches(resourcePatches, state, store.tag, true))
  }
  const beforeTelemetry = applyEntryPatches([], structuredClone(sanitizedPatches), () => {})
  const telemetryPatch = resolveTelemetry(beforeTelemetry)
  if (telemetryPatch !== undefined) {
    sanitizedPatches.push(structuredClone(telemetryPatch))
  }

  const composed = applyEntryPatches([], structuredClone(sanitizedPatches), () => {})
  const enforced = enforceEntryList(composed, compiled, policy, rootBaseUrl, undefined, new Set())
  const finalPatches: PatchOptions[] = enforced.hasDuplicateId
    ? [{ insert: composed }]
    : [...sanitizedPatches, ...enforced.patches]

  const finalComposed = applyEntryPatches([], structuredClone(finalPatches), () => {})
  verifyComposedSystemPolicy(finalComposed, policy, rootBaseUrl)
  return finalPatches
}

/**
 * Synthesize the ordered system-policy patch layer for an already composed
 * configuration tree (such as `--dump-config` and `--dump-config-schema`),
 * emitting patches only for entries present in `composedEntries`, stripping
 * locked `!!js` expressions, and preserving unlocked fields.
 *
 * @param composedEntries - Entry list composed from all preceding layers.
 * @param policy - Active frozen system policy to enforce.
 * @param profileDir - Optional profile directory used as base for `cordis:include` resolution.
 * @returns Detached patches targeting only entries present in `composedEntries`.
 * @throws {SystemPolicyError} When required core plugins are missing/disabled/duplicated,
 * locked entries lack addressable unique ids, or `cordis:group` / `agent-preset` / `cordis:include` violates policy.
 */
export function buildSystemPolicyPatchLayer(
  composedEntries: readonly EntryOptions[],
  policy: SystemPolicy,
  profileDir?: string,
): PatchOptions[] {
  const compiled = compilePolicyRules(policy)
  const hasLocks = compiled.pluginRules.length > 0
    || compiled.configLocks.length > 0
    || compiled.presetPolicies.size > 0
  if (!hasLocks) return []

  const rootBaseUrl = pathToFileURL(join(profileDir ?? process.cwd(), 'cordis.yml')).href
  const cloned = structuredClone([...composedEntries])
  const enforced = enforceEntryList(cloned, compiled, policy, rootBaseUrl, undefined, new Set())
  if (enforced.hasUnaddressableChange) {
    throw new SystemPolicyError(
      policy.sourcePath,
      'entries',
      'invalid-value',
      'system policy requires unique non-empty ids for modified entries',
    )
  }
  verifyTreeCompliance(cloned, rootBaseUrl, compiled, policy, true)
  return enforced.patches
}
