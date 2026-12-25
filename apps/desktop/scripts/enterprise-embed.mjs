/** Linux Desktop packaging of the enterprise client installation settings. */
import { randomUUID, X509Certificate } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const filename = 'enterprise.json'
const policyFilename = 'policy.yml'
const caFilename = 'ca.pem'
const defaultPolicyPath = fileURLToPath(new URL('../../../packages/boot/app-boot/resources/default-policy.yml', import.meta.url))
const settings = {
  authBase: 'DSH_ENTERPRISE_AUTH_BASE',
  gatewayBase: 'DSH_ENTERPRISE_GATEWAY_BASE',
  clientKey: 'DSH_ENTERPRISE_CLIENT_KEY',
}

function invalid(field, target = filename) {
  throw new Error('Invalid or missing enterprise configuration (' + field + ') in ' + target)
}

function parseJson(text, field) {
  try {
    return JSON.parse(text)
  } catch {
    // SyntaxError may quote the input beside a client key.
    return invalid(field + ' JSON')
  }
}

async function readText(path, field, optional = false, target = filename) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(path))
  } catch (error) {
    if (optional && error.code === 'ENOENT') return undefined
    return invalid(field, target)
  }
}

function record(value, field) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(field)
  return value
}

function fields(value, allowed, parent, keys) {
  const row = record(value, parent)
  for (const name of Object.keys(row)) {
    if (allowed.includes(name)) continue
    // Unexpected names can be pasted credentials or fragments of them.
    const printable = /^[\p{L}_][\p{L}\p{N}_.-]*$/u.test(name)
      && !keys.some(key => typeof key === 'string' && key.length && (key.includes(name) || name.includes(key)))
    invalid(printable ? parent + '.' + name : parent)
  }
  return row
}

function nonblank(value, field, target = filename) {
  if (typeof value !== 'string' || !value.trim()) invalid(field, target)
  return value
}

function address(value, field) {
  if (typeof value !== 'string' || !/^https:\/\/[^/@?#\\\s]+(?:\/[^?#\\\s]*)?$/iu.test(value) || !URL.canParse(value)) invalid(field)
  return value
}

function count(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) invalid(field)
  return value
}

function model(value, index, keys) {
  const path = 'models[' + index + ']'
  const row = fields(value, ['id', 'displayName', 'contextLength', 'maxOutputTokens', 'capabilities'], path, keys)
  const caps = fields(row.capabilities, ['tools', 'image', 'reasoning'], path + '.capabilities', keys)
  const capabilities = {}
  for (const name of ['tools', 'image', 'reasoning']) {
    if (typeof caps[name] !== 'boolean') invalid(path + '.capabilities.' + name)
    capabilities[name] = caps[name]
  }
  return {
    id: nonblank(row.id, path + '.id'),
    ...(row.displayName === undefined ? {} : { displayName: nonblank(row.displayName, path + '.displayName') }),
    contextLength: count(row.contextLength, path + '.contextLength'),
    ...(row.maxOutputTokens === undefined ? {} : { maxOutputTokens: count(row.maxOutputTokens, path + '.maxOutputTokens') }),
    capabilities,
  }
}

function validate(value, localKey) {
  const keys = [value?.clientKey, localKey]
  const row = fields(value, ['schema', 'authBase', 'gatewayBase', 'clientKey', 'models'], filename, keys)
  if (row.schema !== 1) invalid('schema')
  if (row.models !== undefined && !Array.isArray(row.models)) invalid('models')
  return {
    schema: 1,
    authBase: address(row.authBase, 'authBase'),
    gatewayBase: address(row.gatewayBase, 'gatewayBase'),
    clientKey: nonblank(row.clientKey, 'clientKey'),
    ...(row.models === undefined ? {} : { models: row.models.map((item, i) => model(item, i, keys)) }),
  }
}

async function resolveEnterpriseEmbedConfig(env, localPath) {
  const source = await readText(localPath, 'local JSON', true)
  const local = source === undefined ? { schema: 1 } : record(parseJson(source, 'local'), 'local JSON')
  const merged = { ...local }
  for (const [field, name] of Object.entries(settings)) {
    if (env[name]?.trim()) merged[field] = env[name]
  }
  if (env.DSH_ENTERPRISE_MODELS_JSON?.trim()) {
    merged.models = parseJson(env.DSH_ENTERPRISE_MODELS_JSON, 'models')
  } else if (env.DSH_ENTERPRISE_MODELS_FILE?.trim()) {
    merged.models = parseJson(await readText(env.DSH_ENTERPRISE_MODELS_FILE, 'models file'), 'models')
  }
  return validate(merged, local.clientKey)
}

async function writeAtomicFile(directory, targetName, contents) {
  const temporary = join(directory, '.' + randomUUID() + '.tmp')
  try {
    await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 })
    await chmod(temporary, 0o644)
    await rename(temporary, join(directory, targetName))
  } finally {
    await rm(temporary, { force: true })
  }
}

async function validatePolicyText(text) {
  nonblank(text, policyFilename, policyFilename)
  const { JSON_SCHEMA, load } = await import('js-yaml')
  let parsed
  try {
    parsed = load(text, { schema: JSON_SCHEMA })
  } catch {
    invalid(policyFilename + ' YAML', policyFilename)
  }
  const validObject = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    && Array.isArray(parsed.patches)
  if (!Array.isArray(parsed) && !validObject) {
    invalid(policyFilename, policyFilename)
  }
}

function extractPemCertificates(text, target = caFilename) {
  nonblank(text, 'caCert', target)
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/gu)
  if (!blocks || blocks.length === 0) invalid('caCert', target)
  const remainder = text.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/gu, '').trim()
  if (remainder !== '') invalid('caCert', target)
  for (const block of blocks) {
    try {
      const cert = new X509Certificate(block)
      if (!cert.subject) invalid('caCert', target)
    } catch {
      invalid('caCert', target)
    }
  }
  return blocks.join('\n') + '\n'
}

/**
 * Write the merged installation configuration and embedded system policy atomically with mode 0644.
 * @param {string} runtime Prepared target runtime directory.
 * @param {NodeJS.ProcessEnv} env Packaging inputs supplied by the operator.
 * @param {string} localPath Optional local configuration file location.
 * @param {string} [policyPath] Optional source path for the embedded default system policy.
 * @returns {Promise<void>} Resolves after the complete files replace any previous resources.
 */
export async function writeEnterpriseEmbedResources(runtime, env, localPath, policyPath = defaultPolicyPath) {
  const config = await resolveEnterpriseEmbedConfig(env, localPath)
  const policyText = await readText(policyPath, policyFilename, false, policyFilename)
  nonblank(policyText, policyFilename, policyFilename)
  let rawCa
  if (env.DSH_ENTERPRISE_CA_CERT?.trim()) {
    rawCa = env.DSH_ENTERPRISE_CA_CERT
  } else if (env.DSH_ENTERPRISE_CA_CERT_FILE?.trim()) {
    rawCa = await readText(env.DSH_ENTERPRISE_CA_CERT_FILE, 'caCert file', false, caFilename)
  }
  const caPem = rawCa === undefined ? undefined : extractPemCertificates(rawCa, caFilename)
  const directory = join(runtime, 'enterprise')
  await mkdir(directory, { recursive: true })
  await writeAtomicFile(directory, filename, JSON.stringify(config, undefined, 2) + '\n')
  await writeAtomicFile(directory, policyFilename, policyText)
  if (caPem === undefined) {
    await rm(join(directory, caFilename), { force: true })
  } else {
    await writeAtomicFile(directory, caFilename, caPem)
  }
}

/**
 * Validate staged or installed enterprise resources and, after copying, compare the installed bytes.
 * @param {string} runtime Directory containing the enterprise resources.
 * @param {string} [preparedRuntime] Original target runtime for installed-copy verification.
 * @returns {Promise<void>} Resolves when validation and any requested comparisons succeed.
 */
export async function verifyEnterpriseEmbedResources(runtime, preparedRuntime) {
  const relative = join('enterprise', filename)
  const text = await readText(join(runtime, relative), filename)
  validate(parseJson(text, filename))
  if (preparedRuntime !== undefined && text !== await readText(join(preparedRuntime, relative), filename)) {
    throw new Error('Installed enterprise.json differs from the prepared resource')
  }
  const policyRelative = join('enterprise', policyFilename)
  const policyText = await readText(join(runtime, policyRelative), policyFilename, false, policyFilename)
  await validatePolicyText(policyText)
  if (preparedRuntime !== undefined
    && policyText !== await readText(join(preparedRuntime, policyRelative), policyFilename, false, policyFilename)) {
    throw new Error('Installed policy.yml differs from the prepared resource')
  }
  const caRelative = join('enterprise', caFilename)
  const caText = await readText(join(runtime, caRelative), 'caCert', true, caFilename)
  if (caText !== undefined) extractPemCertificates(caText, caFilename)
  if (preparedRuntime !== undefined) {
    const preparedCaText = await readText(join(preparedRuntime, caRelative), 'caCert', true, caFilename)
    if (caText !== preparedCaText) {
      throw new Error('Installed ca.pem differs from the prepared resource')
    }
  }
}
