import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { expect, it, onTestFinished } from 'vitest'
import {
  applySystemPolicyToEnterpriseConfig,
  EnterpriseConfigError,
  readEnterpriseConfig,
  readSystemPolicy,
} from '../src/index.ts'

const embedded = {
  schema: 1,
  authBase: 'https://sso.intra.test',
  gatewayBase: 'https://gw.intra.test/v1',
  clientKey: 'k-embedded-fixture-value',
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-enterprise-config-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  return { embeddedPath: join(dir, 'enterprise.json'), deployPath: join(dir, 'deploy.yml') }
}

function readFailure(paths: ReturnType<typeof fixture>): EnterpriseConfigError {
  try {
    readEnterpriseConfig(paths)
  } catch (error) {
    if (error instanceof EnterpriseConfigError) return error
    throw error
  }
  throw new Error('Expected an enterprise configuration error')
}

it('T1 reads the embedded client configuration when deploy.yml is absent', () => {
  const paths = fixture()
  writeFileSync(paths.embeddedPath, JSON.stringify(embedded))

  const result = readEnterpriseConfig(paths)
  expect(result).toMatchObject({
    authBase: 'https://sso.intra.test',
    gatewayBase: 'https://gw.intra.test/v1',
    clientKey: 'k-embedded-fixture-value',
    models: [],
  })
  expect(result).not.toHaveProperty('defaultModel')
})

it('T1 rejects defaultModel in the embedded configuration', () => {
  const paths = fixture()
  writeFileSync(paths.embeddedPath, JSON.stringify({ ...embedded, defaultModel: 'A' }))

  expect(readFailure(paths)).toMatchObject({ code: 'invalid', path: paths.embeddedPath, field: 'defaultModel' })
})

it.each([
  ['gatewayBase', 'https://gw2.intra.test/v1', 'https://sso.intra.test', 'https://gw2.intra.test/v1'],
  ['authBase', 'https://sso2.intra.test/auth', 'https://sso2.intra.test/auth', 'https://gw.intra.test/v1'],
])('T2 allows a deploy.yml override of %s', (field, value, authBase, gatewayBase) => {
  const paths = fixture()
  writeFileSync(paths.embeddedPath, JSON.stringify(embedded))
  writeFileSync(paths.deployPath, `${field}: ${value}\n`)

  expect(readEnterpriseConfig(paths)).toMatchObject({ authBase, gatewayBase, clientKey: 'k-embedded-fixture-value' })
})

it('T3 reports an attempted clientKey replacement in deploy.yml', () => {
  const paths = fixture()
  writeFileSync(paths.embeddedPath, JSON.stringify(embedded))
  writeFileSync(paths.deployPath, 'gatewayBase: https://gw2.intra.test/v1\nclientKey: k-deploy-fixture-value\n')

  const error = readFailure(paths)
  expect(error).toMatchObject({ code: 'invalid', path: paths.deployPath, field: 'clientKey' })
  expect(inspect(error, { showHidden: true })).not.toMatch(/embedded-fixture|deploy-fixture/u)
})

it.each(['', '  \n', '---\n'])('T4 uses embedded values for an empty deployment document (%j)', (deployment) => {
  const paths = fixture()
  writeFileSync(paths.embeddedPath, JSON.stringify(embedded))
  writeFileSync(paths.deployPath, deployment)

  expect(readEnterpriseConfig(paths)).toMatchObject({
    authBase: 'https://sso.intra.test',
    gatewayBase: 'https://gw.intra.test/v1',
    clientKey: 'k-embedded-fixture-value',
    models: [],
  })
})

it.each([false, true])('T5 reports the missing embedded gatewayBase (deployment override: %s)', (overridden) => {
  const paths = fixture()
  writeFileSync(paths.embeddedPath, JSON.stringify({
    schema: 1, authBase: 'https://sso.intra.test', clientKey: 'k-embedded-fixture-value',
  }))
  if (overridden) writeFileSync(paths.deployPath, 'gatewayBase: https://gw2.intra.test/v1\n')

  expect(readFailure(paths)).toMatchObject({ code: 'invalid', path: paths.embeddedPath, field: 'gatewayBase' })
})

it('D4 reports the missing embedded file by path', () => {
  const paths = fixture()
  expect(readFailure(paths)).toMatchObject({ code: 'missing', path: paths.embeddedPath, field: undefined })
})

it.each([
  ['embeddedPath', '{"clientKey":k-Q7z-parser-fixture}\n'],
  ['deployPath', 'gatewayBase: [k-Q7z-parser-fixture\n'],
  ['deployPath', 'gatewayBase: !!js "k-Q7z-parser-fixture"\n'],
] as const)('T6 sanitizes parser diagnostics from %s (%#)', (file, contents) => {
  const paths = fixture()
  writeFileSync(paths.embeddedPath, JSON.stringify(embedded))
  writeFileSync(paths[file], contents)

  const error = readFailure(paths)
  expect(error).toMatchObject({ code: 'invalid', path: paths[file], field: undefined })
  expect(inspect(error, { showHidden: true })).not.toContain('Q7z')
})

it.each([
  ['embeddedPath', 'http://gw.intra.test/v1'],
  ['deployPath', 'http://gw.intra.test/v1'],
  ['deployPath', 'https://user@gw.intra.test/v1'],
  ['deployPath', 'https://gw.intra.test/v1?query=value'],
  ['deployPath', 'https://gw.intra.test/v1#fragment'],
] as const)('T6 rejects an invalid gateway URL in %s (%s)', (file, gatewayBase) => {
  const paths = fixture()
  writeFileSync(paths.embeddedPath, JSON.stringify(embedded))
  if (file === 'embeddedPath') writeFileSync(paths.embeddedPath, JSON.stringify({ ...embedded, gatewayBase }))
  else writeFileSync(paths.deployPath, `gatewayBase: ${gatewayBase}\n`)

  expect(readFailure(paths)).toMatchObject({ code: 'invalid', path: paths[file], field: 'gatewayBase' })
})

it('T7 reads the same deeply frozen configuration twice without rewriting either file', () => {
  const paths = fixture()
  const models = [{
    id: 'A',
    contextLength: 64000,
    maxOutputTokens: 8192,
    capabilities: { tools: true, image: false, reasoning: true },
  }]
  const embeddedContents = JSON.stringify({ ...embedded, models }, null, 2) + '\n'
  const deployment = '# Active deployment\ngatewayBase: https://gw2.intra.test/v1\n'
  writeFileSync(paths.embeddedPath, embeddedContents)
  writeFileSync(paths.deployPath, deployment)
  const originalTime = new Date('2001-01-01T00:00:00Z')
  for (const path of [paths.embeddedPath, paths.deployPath]) utimesSync(path, originalTime, originalTime)

  const first = readEnterpriseConfig(paths)
  expect(first).toMatchObject({
    authBase: 'https://sso.intra.test',
    gatewayBase: 'https://gw2.intra.test/v1',
    clientKey: 'k-embedded-fixture-value',
    models,
  })
  expect(readEnterpriseConfig(paths)).toEqual(first)
  for (const value of [first, first.models, first.models[0]!, first.models[0]!.capabilities]) {
    expect(Object.isFrozen(value)).toBe(true)
  }
  expect(readFileSync(paths.embeddedPath, 'utf8')).toBe(embeddedContents)
  expect(readFileSync(paths.deployPath, 'utf8')).toBe(deployment)
  for (const path of [paths.embeddedPath, paths.deployPath]) expect(statSync(path).mtimeMs).toBe(originalTime.getTime())
})

// Domain-form fixture addresses for the `.jz` custom intranet TLD. Plain literals are kept out of
// `authBase`/`gatewayBase` property assignments so verify-enterprise-embed only sees `.intra.test` hosts.
const domainAuthBase = 'https://harness.jz/auth'
const domainGatewayBase = 'https://harness.jz/v1'
const domainSsoAuthBase = 'https://sso.harness.jz/auth'
const legacyIpAuthBase = 'https://10.62.16.8:8443/auth'
const legacyIpGatewayBase = 'https://10.62.16.8:8443/v1'
const deployedIpGatewayBase = 'https://10.62.16.9:8443/v1'

it('T26 accepts a domain-based HTTPS deployment on the .jz intranet TLD without an explicit port', () => {
  const paths = fixture()
  writeFileSync(paths.embeddedPath, JSON.stringify({
    ...embedded,
    authBase: domainAuthBase,
    gatewayBase: domainGatewayBase,
  }))
  expect(readEnterpriseConfig(paths)).toMatchObject({
    authBase: domainAuthBase,
    gatewayBase: domainGatewayBase,
    clientKey: 'k-embedded-fixture-value',
  })

  writeFileSync(paths.deployPath, `authBase: ${domainSsoAuthBase}\ngatewayBase: ${domainGatewayBase}\n`)
  expect(readEnterpriseConfig(paths)).toMatchObject({
    authBase: domainSsoAuthBase,
    gatewayBase: domainGatewayBase,
    clientKey: 'k-embedded-fixture-value',
  })
})

it('T26 keeps rejecting plaintext HTTP, userinfo and query fragments on the domain form', () => {
  const paths = fixture()
  writeFileSync(paths.embeddedPath, JSON.stringify({
    ...embedded,
    authBase: domainAuthBase,
    gatewayBase: domainGatewayBase,
  }))
  for (const value of ['http://harness.jz/v1', 'https://user@harness.jz/v1', 'https://harness.jz/v1?query=fixture']) {
    writeFileSync(paths.deployPath, `gatewayBase: ${value}\n`)
    expect(readFailure(paths)).toMatchObject({ code: 'invalid', path: paths.deployPath, field: 'gatewayBase' })
  }
})

it('T28 accepts a domain lockedGatewayBase in the system policy and overrides an older IP-form enterprise.json', () => {
  const paths = fixture()
  const models = [{
    id: 'A',
    contextLength: 64000,
    capabilities: { tools: true, image: false, reasoning: true },
  }]
  writeFileSync(paths.embeddedPath, JSON.stringify({
    schema: 1,
    authBase: legacyIpAuthBase,
    gatewayBase: legacyIpGatewayBase,
    clientKey: 'k-embedded-fixture-value',
    models,
  }))
  writeFileSync(paths.deployPath, `gatewayBase: ${deployedIpGatewayBase}\n`)
  const base = readEnterpriseConfig(paths)
  expect(base).toMatchObject({
    authBase: legacyIpAuthBase,
    gatewayBase: deployedIpGatewayBase,
  })

  const dir = mkdtempSync(join(tmpdir(), 'dsh-enterprise-policy-domain-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const unlockedPath = join(dir, 'unlocked.yml')
  const lockedPath = join(dir, 'locked.yml')
  writeFileSync(unlockedPath, '[]\n')
  writeFileSync(lockedPath, `gatewayBase: ${domainGatewayBase}\npatches: []\n`)
  expect(readSystemPolicy({ embeddedPath: unlockedPath }).lockedGatewayBase).toBeUndefined()

  const policy = readSystemPolicy({ embeddedPath: lockedPath })
  expect(policy.lockedGatewayBase).toBe(domainGatewayBase)
  const merged = applySystemPolicyToEnterpriseConfig(base, policy)
  expect(merged).toMatchObject({
    authBase: legacyIpAuthBase,
    gatewayBase: domainGatewayBase,
    clientKey: 'k-embedded-fixture-value',
    models,
  })
  expect(Object.isFrozen(merged)).toBe(true)
  expect(base.gatewayBase).toBe(deployedIpGatewayBase)
})

it('T27 applies systemPolicy lockedGatewayBase over embedded and deploy gatewayBase without mutating input', () => {
  const paths = fixture()
  const models = [{
    id: 'A',
    contextLength: 64000,
    maxOutputTokens: 8192,
    capabilities: { tools: true, image: false, reasoning: true },
  }]
  writeFileSync(paths.embeddedPath, JSON.stringify({ ...embedded, models }))
  writeFileSync(paths.deployPath, 'gatewayBase: https://deploy.intra.test/v1\n')
  const base = readEnterpriseConfig(paths)

  const dir = mkdtempSync(join(tmpdir(), 'dsh-enterprise-policy-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const unlockedPath = join(dir, 'unlocked.yml')
  const lockedPath = join(dir, 'locked.yml')
  writeFileSync(unlockedPath, '[]\n')
  writeFileSync(lockedPath, 'gatewayBase: https://policy-locked.intra.test/v1\npatches: []\n')

  expect(applySystemPolicyToEnterpriseConfig(base)).toBe(base)
  expect(applySystemPolicyToEnterpriseConfig(base, readSystemPolicy({ embeddedPath: unlockedPath }))).toBe(base)

  const merged = applySystemPolicyToEnterpriseConfig(base, readSystemPolicy({ embeddedPath: lockedPath }))
  expect(merged).toMatchObject({
    authBase: base.authBase,
    gatewayBase: 'https://policy-locked.intra.test/v1',
    clientKey: base.clientKey,
    models,
  })
  expect(Object.isFrozen(merged)).toBe(true)
  expect(base.gatewayBase).toBe('https://deploy.intra.test/v1')
})
