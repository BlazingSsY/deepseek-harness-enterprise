/** Enterprise client configuration supplied by the installation and its administrator. */
import { readFileSync } from 'node:fs'
import { JSON_SCHEMA, load } from 'js-yaml'
import type { SystemPolicy } from './system-policy-types.ts'

/** Enterprise configuration supplied to client profiles before plugins mount. */
export interface EnterpriseConfig {
  readonly authBase: string
  readonly gatewayBase: string
  readonly clientKey: string
  readonly models: readonly EnterpriseModelCapability[]
}

/** Embedded fallback capabilities for a model returned by the gateway. */
export interface EnterpriseModelCapability {
  readonly id: string
  readonly displayName?: string
  readonly contextLength: number
  readonly maxOutputTokens?: number
  readonly capabilities: {
    readonly tools: boolean
    readonly image: boolean
    readonly reasoning: boolean
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Frozen client configuration provided by the enterprise launcher. */
    enterpriseConfig?: EnterpriseConfig
  }
}

/** Whether startup configuration is absent or unusable. */
export type EnterpriseConfigErrorCode = 'missing' | 'invalid'

/** Startup failure carrying only the source path and the affected field. */
export class EnterpriseConfigError extends Error {
  constructor(
    readonly code: EnterpriseConfigErrorCode,
    readonly path: string,
    readonly field: string | undefined = undefined,
  ) {
    super(`Enterprise configuration ${code} in ${path}${field === undefined ? '' : ` (${field})`}`)
    this.name = 'EnterpriseConfigError'
  }
}

function readFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new EnterpriseConfigError('invalid', path)
  }
}

function fields(
  value: unknown, allowed: readonly string[], path: string, parent?: string, embeddedKey?: string,
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new EnterpriseConfigError('invalid', path, parent)
  }
  const row = value as Record<string, unknown>
  const key = Object.keys(row).find(name => !allowed.includes(name))
  if (key !== undefined) {
    // An unexpected property name can itself contain a pasted credential or a source excerpt.
    const privateName = [embeddedKey, row.clientKey].some(secret => typeof secret === 'string' && secret !== ''
      && (key.includes(secret) || secret.includes(key)))
    if (privateName || !/^[\p{L}_][\p{L}\p{N}_.-]*$/u.test(key)) throw new EnterpriseConfigError('invalid', path, parent)
    throw new EnterpriseConfigError('invalid', path, parent === undefined ? key : `${parent}.${key}`)
  }
  return row
}

function address(value: unknown, path: string, field: string): string {
  // URL parsing normalizes empty userinfo, query and fragment delimiters. Check the original spelling too.
  if (typeof value !== 'string' || !/^https:\/\/[^/@?#\\\s]+(?:\/[^?#\\\s]*)?$/iu.test(value) || !URL.canParse(value)) {
    throw new EnterpriseConfigError('invalid', path, field)
  }
  return value
}

function requiredText(value: unknown, path: string, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new EnterpriseConfigError('invalid', path, field)
  return value
}

function tokenCount(value: unknown, path: string, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new EnterpriseConfigError('invalid', path, field)
  return value
}

function model(value: unknown, path: string, index: number, embeddedKey: string): EnterpriseModelCapability {
  const field = `models[${index}]`
  const row = fields(value, ['id', 'displayName', 'contextLength', 'maxOutputTokens', 'capabilities'], path, field, embeddedKey)
  const caps = fields(row.capabilities, ['tools', 'image', 'reasoning'], path, `${field}.capabilities`, embeddedKey)
  const flag = (key: string): boolean => {
    const enabled = caps[key]
    if (typeof enabled !== 'boolean') throw new EnterpriseConfigError('invalid', path, `${field}.capabilities.${key}`)
    return enabled
  }
  return Object.freeze({
    id: requiredText(row.id, path, `${field}.id`),
    ...(row.displayName === undefined ? {} : { displayName: requiredText(row.displayName, path, `${field}.displayName`) }),
    contextLength: tokenCount(row.contextLength, path, `${field}.contextLength`),
    ...(row.maxOutputTokens === undefined ? {} : { maxOutputTokens: tokenCount(row.maxOutputTokens, path, `${field}.maxOutputTokens`) }),
    capabilities: Object.freeze({ tools: flag('tools'), image: flag('image'), reasoning: flag('reasoning') }),
  })
}

/**
 * Read and validate the embedded configuration, then apply the deployment's HTTPS address overrides.
 * @param options - Embedded JSON and deployment YAML paths.
 * @returns The deeply frozen enterprise client configuration.
 * @throws {EnterpriseConfigError} When the embedded file is missing or either file is invalid.
 */
export function readEnterpriseConfig(options: { embeddedPath: string; deployPath: string }): EnterpriseConfig {
  const { embeddedPath, deployPath } = options
  const source = readFile(embeddedPath)
  if (source === undefined) throw new EnterpriseConfigError('missing', embeddedPath)
  let json: unknown
  try {
    json = JSON.parse(source)
  } catch {
    // Parser exceptions can include the client key in the source excerpt.
    throw new EnterpriseConfigError('invalid', embeddedPath)
  }
  const row = fields(json, ['schema', 'authBase', 'gatewayBase', 'clientKey', 'models'], embeddedPath)
  if (row.schema !== 1) throw new EnterpriseConfigError('invalid', embeddedPath, 'schema')
  let authBase = address(row.authBase, embeddedPath, 'authBase')
  let gatewayBase = address(row.gatewayBase, embeddedPath, 'gatewayBase')
  const clientKey = requiredText(row.clientKey, embeddedPath, 'clientKey')
  if (row.models !== undefined && !Array.isArray(row.models)) throw new EnterpriseConfigError('invalid', embeddedPath, 'models')
  const models = Object.freeze((row.models ?? []).map((entry: unknown, index: number) => model(entry, embeddedPath, index, clientKey)))

  const deployment = readFile(deployPath)
  if (deployment !== undefined) {
    let yaml: unknown
    try {
      yaml = load(deployment, { schema: JSON_SCHEMA })
    } catch {
      // A YAML exception also retains the input document in its mark.
      throw new EnterpriseConfigError('invalid', deployPath)
    }
    const empty = yaml === undefined || (yaml === null && deployment.split(/\r?\n/u)
      .every(line => /^(?:---|\.\.\.)?(?:\s*#.*)?$/u.test(line.trim())))
    if (!empty) {
      const overrides = fields(yaml, ['authBase', 'gatewayBase'], deployPath, undefined, clientKey)
      if (Object.hasOwn(overrides, 'authBase')) authBase = address(overrides.authBase, deployPath, 'authBase')
      if (Object.hasOwn(overrides, 'gatewayBase')) gatewayBase = address(overrides.gatewayBase, deployPath, 'gatewayBase')
    }
  }
  return Object.freeze({ authBase, gatewayBase, clientKey, models })
}

/**
 * Merges system policy gateway locks into a resolved enterprise configuration.
 *
 * @param enterprise Enterprise configuration read from installation or deployment sources.
 * @param policy Resolved system policy, or undefined when policy governance is absent.
 * @returns Frozen enterprise configuration with `lockedGatewayBase` applied when configured.
 */
export function applySystemPolicyToEnterpriseConfig(
  enterprise: EnterpriseConfig,
  policy?: SystemPolicy,
): EnterpriseConfig {
  if (policy?.lockedGatewayBase === undefined) {
    return enterprise
  }
  return Object.freeze({
    ...enterprise,
    gatewayBase: policy.lockedGatewayBase,
  })
}
