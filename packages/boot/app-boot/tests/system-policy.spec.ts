import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { expect, it, onTestFinished } from 'vitest'
import {
  buildSystemPolicyPatchLayer,
  composeEntries,
  DEFAULT_SYSTEM_POLICY_OVERRIDE_PATH,
  PolicyLockedError,
  readSystemPolicy,
  resolveDefaultEmbeddedPolicyPath,
  SystemPolicyError,
} from '../src/index.ts'
import { applySystemPolicyToProfile, verifyComposedSystemPolicy } from '../src/system-policy.ts'

const EXPECTED_DISABLED_PLUGINS: readonly [string, string][] = [
  ['deepseek-account', '@deepseek-ai/dsh-deepseek-account-platform'],
  ['llm-deepseek', '@deepseek-ai/dsh-llm-deepseek-api-key'],
  ['llm-deepseek-account', '@deepseek-ai/dsh-llm-deepseek-account'],
  ['session-log-deepseek', '@deepseek-ai/dsh-session-log-deepseek'],
  ['ui-settings-session-log', '@deepseek-ai/dsh-client-ui-settings-session-log'],
  ['otel', '@deepseek-ai/dsh-otel'],
  ['session-telemetry-otel', '@deepseek-ai/dsh-session-telemetry-otel'],
  ['desktop-product-telemetry', '@deepseek-ai/dsh-host-product-telemetry-otel'],
  ['product-analytics', '@deepseek-ai/dsh-client-product-analytics'],
  ['message-feedback', '@deepseek-ai/dsh-message-feedback'],
  ['ui-message-feedback', '@deepseek-ai/dsh-client-ui-message-feedback'],
  ['command-feedback', '@deepseek-ai/dsh-command-feedback'],
  ['web-search-deepseek', '@deepseek-ai/dsh-web-search-deepseek'],
  ['web-deepseek-api', '@deepseek-ai/dsh-web-deepseek-api'],
  ['web-search-exa', '@deepseek-ai/dsh-web-search-exa'],
  ['web-search-perplexity', '@deepseek-ai/dsh-web-search-perplexity'],
  ['ui-settings-web-search', '@deepseek-ai/dsh-client-ui-settings-web-search'],
  ['creation-recommendations', '@deepseek-ai/dsh-creation-recommendations'],
  ['client-ui-creation-recommendations', '@deepseek-ai/dsh-client-ui-creation-recommendations'],
  ['plugin-recommendations', '@deepseek-ai/dsh-plugin-recommendations'],
  ['client-ui-plugin-recommendations', '@deepseek-ai/dsh-client-ui-plugin-recommendations'],
  ['action-cards', '@deepseek-ai/dsh-action-cards'],
  ['client-ui-action-cards', '@deepseek-ai/dsh-client-ui-action-cards'],
  ['auto-review', '@deepseek-ai/dsh-experimental-auto-review'],
]

const EXPECTED_CORE_SECURITY_PLUGINS: readonly [string, string][] = [
  ['system-prompt', '@deepseek-ai/dsh-system-prompt'],
  ['sandbox', '@deepseek-ai/dsh-sandbox-local'],
  ['sandbox-policy', '@deepseek-ai/dsh-sandbox-policy'],
  ['fs-sandbox', '@deepseek-ai/dsh-fs-sandbox'],
  ['approval', '@deepseek-ai/dsh-user-approval'],
  ['permission', '@deepseek-ai/dsh-permission-presets'],
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-system-policy-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  return {
    dir,
    embeddedPath: join(dir, 'default-policy.yml'),
    overridePath: join(dir, 'policy.yml'),
  }
}

/**
 * A compliant prompt-registry row. Every policy-governed composition must
 * mount it (review 2 blocker B1: system-prompt is a required plugin whose
 * config locks includeHarnessIdentity to true), so synthetic test
 * compositions repeat this row the way they repeat the sandbox core rows.
 */
function promptRegistryRow(): EntryOptions {
  return {
    id: 'system-prompt',
    name: '@deepseek-ai/dsh-system-prompt',
    disabled: false,
    config: { includeHarnessIdentity: true },
  }
}

function readPolicyFailure(options: { embeddedPath?: string; overridePath?: string }): SystemPolicyError {
  try {
    readSystemPolicy(options)
  } catch (error) {
    if (error instanceof SystemPolicyError) return error
    throw error
  }
  throw new Error('Expected SystemPolicyError')
}

it('D2 resolves the default embedded policy path unconditionally inside app-boot resources', () => {
  expect(DEFAULT_SYSTEM_POLICY_OVERRIDE_PATH).toBe('/etc/dsh-kylin/policy.yml')
  const embeddedPath = resolveDefaultEmbeddedPolicyPath()
  expect(normalize(embeddedPath).endsWith(join('packages', 'boot', 'app-boot', 'resources', 'default-policy.yml'))).toBe(true)
  expect(readFileSync(embeddedPath, 'utf8')).toContain('deepseek-account')
})

it('T9 activates the embedded default policy with complete locks when no override exists', () => {
  const paths = fixture()
  const embeddedPath = resolveDefaultEmbeddedPolicyPath()

  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  expect(policy.source).toBe('embedded')
  expect(policy.sourcePath).toBe(embeddedPath)
  expect(policy.lockedGatewayBase).toBeUndefined()
  expect(policy.allowedModelIds).toBeUndefined()

  for (const [id, moduleName] of EXPECTED_DISABLED_PLUGINS) {
    expect(policy.isPluginLocked(id)).toEqual({ id, moduleName, disabled: true })
    expect(policy.isPluginLocked(`include:${id}`, moduleName)).toEqual({ id, moduleName, disabled: true })
    expect(policy.isPluginLocked('alias-bypass-id', moduleName)).toEqual({ id, moduleName, disabled: true })
  }

  for (const [id, moduleName] of EXPECTED_CORE_SECURITY_PLUGINS) {
    expect(policy.isPluginLocked(id, moduleName)).toEqual({ id, moduleName, disabled: false })
  }

  expect(policy.allowedPermissionPresets).toEqual(['read-only', 'workspace-write', 'danger-full-access'])
  expect(policy.allowedPermissionPresets).toContain('danger-full-access')
  expect(policy.lockedApprovalPolicy).toBeUndefined()

  expect(policy.isConfigPathLocked('sandbox-policy', ['mode'])).toBe(true)
  expect(policy.isConfigPathLocked('approval', ['policy'])).toBe(false)
  expect(policy.isConfigPathLocked('permission', ['presets'])).toBe(true)
  expect(policy.isConfigPathLocked('permission', ['presets', 'danger-full-access'])).toBe(true)
  expect(policy.isConfigPathLocked('permission', ['defaultPreset'])).toBe(false)
  expect(policy.isConfigPathLocked('tool-web', ['search'])).toBe(true)
  expect(policy.isConfigPathLocked('tool-web', ['fetch'])).toBe(false)
  expect(policy.isConfigPathLocked('ui-plugin-manager', ['registryProbeEnabled'])).toBe(true)
  expect(policy.isConfigPathLocked('tool-web', [])).toBe(false)
  // IDN-03: the built-in identity locks are declared in the embedded policy.
  expect(policy.isConfigPathLocked('system-prompt', ['includeHarnessIdentity'])).toBe(true)
  expect(policy.isConfigPathLocked('system-prompt', ['personaPrefix'])).toBe(false)
  expect(policy.isConfigPathLocked('persona', ['complete'])).toBe(true)
  expect(policy.isConfigPathLocked('persona', ['prefix'])).toBe(false)

  const toolWebPatch = policy.patches.find(patch => patch.id === 'tool-web')
  const toolWebConfig: unknown = toolWebPatch?.config
  expect(isRecord(toolWebConfig) ? toolWebConfig.search : undefined).toBe(false)

  for (const presetId of ['preset-standard', 'preset-ptc', 'preset-cordis']) {
    const presetPatch = policy.patches.find(patch => patch.id === presetId)
    const presetConfig: unknown = presetPatch?.config
    expect(isRecord(presetConfig)).toBe(true)
    const plugins: unknown = isRecord(presetConfig) ? presetConfig.plugins : undefined
    expect(isUnknownArray(plugins)).toBe(true)
    const subToolWeb = isUnknownArray(plugins)
      ? plugins.find(item => isRecord(item) && item.id === 'tool-web')
      : undefined
    expect(isRecord(subToolWeb)).toBe(true)
    const subConfig: unknown = isRecord(subToolWeb) ? subToolWeb.config : undefined
    expect(isRecord(subConfig) ? subConfig.search : undefined).toBe(false)
  }

  const probePatch = policy.patches.find(patch => patch.id === 'ui-plugin-manager')
  const probeConfig: unknown = probePatch?.config
  expect(isRecord(probeConfig) ? probeConfig.registryProbeEnabled : undefined).toBe(false)

  expect(Object.isFrozen(policy)).toBe(true)
  expect(Object.isFrozen(policy.patches)).toBe(true)
  expect(Object.isFrozen(policy.lockedPlugins)).toBe(true)
  expect(Object.isFrozen(policy.lockedConfigPaths)).toBe(true)
  expect(Object.isFrozen(policy.allowedPermissionPresets)).toBe(true)
  const defaultRead = readSystemPolicy({ overridePath: paths.overridePath })
  const dataFields = (value: typeof policy) => ({
    source: value.source,
    sourcePath: value.sourcePath,
    patches: value.patches,
    lockedPlugins: value.lockedPlugins,
    lockedConfigPaths: value.lockedConfigPaths,
    allowedPermissionPresets: value.allowedPermissionPresets,
    lockedApprovalPolicy: value.lockedApprovalPolicy,
    lockedGatewayBase: value.lockedGatewayBase,
    allowedModelIds: value.allowedModelIds,
  })
  expect(dataFields(defaultRead)).toEqual(dataFields(policy))
})

it('T9 uses a custom embedded policy locking deepseek-account when no override file exists', () => {
  const paths = fixture()
  const content = [
    '- id: deepseek-account',
    '  name: "@deepseek-ai/dsh-deepseek-account-platform"',
    '  disabled: true',
    '',
  ].join('\n')
  writeFileSync(paths.embeddedPath, content)
  const originalTime = new Date('2001-01-01T00:00:00Z')
  utimesSync(paths.embeddedPath, originalTime, originalTime)

  const policy = readSystemPolicy(paths)
  expect(policy.source).toBe('embedded')
  expect(policy.sourcePath).toBe(paths.embeddedPath)
  expect(policy.isPluginLocked('deepseek-account')).toEqual({
    id: 'deepseek-account',
    moduleName: '@deepseek-ai/dsh-deepseek-account-platform',
    disabled: true,
  })
  expect(readFileSync(paths.embeddedPath, 'utf8')).toBe(content)
  expect(statSync(paths.embeddedPath).mtimeMs).toBe(originalTime.getTime())
})

it('T10 replaces the embedded policy whole when the override policy file exists', () => {
  const paths = fixture()
  writeFileSync(paths.embeddedPath, [
    '- id: deepseek-account',
    '  name: "@deepseek-ai/dsh-deepseek-account-platform"',
    '  disabled: true',
    '- id: permission',
    '  config:',
    '    presets:',
    '      workspace-write:',
    '        sandbox: workspace-write',
    '        approval: ask',
    '',
  ].join('\n'))
  writeFileSync(paths.overridePath, [
    '- id: permission',
    '  config:',
    '    presets:',
    '      read-only:',
    '        sandbox: read-only',
    '        approval: ask',
    '',
  ].join('\n'))

  const policy = readSystemPolicy(paths)
  expect(policy.source).toBe('override')
  expect(policy.sourcePath).toBe(paths.overridePath)
  expect(policy.allowedPermissionPresets).toEqual(['read-only'])
  expect(policy.isPluginLocked('deepseek-account')).toBeUndefined()
  expect(policy.lockedPlugins).toEqual([])
})

it('T10 supports top-level gatewayBase and allowedModelIds without injecting plugin config', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, [
    'gatewayBase: https://gw.intra.test/v1',
    'allowedModelIds:',
    '  - model-a',
    '  - model-b',
    'patches:',
    '  - id: ui-plugin-manager',
    '    config:',
    '      registryProbeEnabled: false',
    '',
  ].join('\n'))

  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  expect(policy.source).toBe('override')
  expect(policy.lockedGatewayBase).toBe('https://gw.intra.test/v1')
  expect(policy.allowedModelIds).toEqual(['model-a', 'model-b'])
  expect(Object.isFrozen(policy.allowedModelIds)).toBe(true)
  expect(policy.patches).toHaveLength(1)
  expect(policy.patches.some(patch => patch.id === 'llm-intranet-sync')).toBe(false)
  expect(policy.lockedConfigPaths['llm-intranet-sync']).toEqual([
    ['baseUrl'],
    ['gatewayBase'],
    ['allowedModelIds'],
  ])
  expect(policy.isConfigPathLocked('llm-intranet-sync', ['baseUrl'])).toBe(true)
  expect(policy.isConfigPathLocked('llm-intranet-sync', ['gatewayBase'])).toBe(true)
  expect(policy.isConfigPathLocked('llm-intranet-sync', ['allowedModelIds'])).toBe(true)
  expect(policy.isConfigPathLocked('llm-intranet-sync', ['discoveryTimeoutMs'])).toBe(false)
})

it('T10 treats an explicit empty patch array override as replacing embedded defaults whole', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, '[]\n')

  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  expect(policy.source).toBe('override')
  expect(policy.sourcePath).toBe(paths.overridePath)
  expect(policy.patches).toEqual([])
  expect(policy.lockedPlugins).toEqual([])
  expect(policy.allowedPermissionPresets).toBeUndefined()
  expect(policy.isPluginLocked('deepseek-account')).toBeUndefined()
})

it('D2 extracts locks from inserted groups and nested agent-preset children', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, [
    '- insert:',
    '    - id: custom-group',
    '      name: cordis:group',
    '      group: true',
    '      config:',
    '        - id: nested-plugin',
    '          name: "@deepseek-ai/dsh-web-search-exa"',
    '          disabled: true',
    '- insert:',
    '    - id: preset-standard',
    '      name: "@deepseek-ai/dsh-agent-preset"',
    '      config:',
    '        id: standard',
    '        plugins:',
    '          - id: tool-web',
    '            name: "@deepseek-ai/dsh-tool-web"',
    '            config:',
    '              search: false',
    '',
  ].join('\n'))

  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  expect(policy.isPluginLocked('nested-plugin')).toEqual({
    id: 'nested-plugin',
    moduleName: '@deepseek-ai/dsh-web-search-exa',
    disabled: true,
  })
  expect(policy.isConfigPathLocked('tool-web', ['search'])).toBe(true)
  expect(policy.isConfigPathLocked('preset-standard', ['plugins'])).toBe(false)
})

it.each([
  ['legacy top-level plugins key', 'plugins:\n  deepseek-account:\n    disabled: true\n', 'unknown-key', 'plugins'],
  [
    'unknown top-level key defaultModel',
    'gatewayBase: https://gw.intra.test/v1\ndefaultModel: A\npatches: []\n',
    'unknown-key',
    'defaultModel',
  ],
  ['invalid YAML syntax', '- id: [broken\n', 'syntax', undefined],
  ['empty document', '', 'invalid-format', undefined],
  ['comments-only document', '# comments only\n', 'invalid-format', undefined],
  ['object missing patches', 'gatewayBase: https://gw.intra.test/v1\n', 'invalid-format', 'patches'],
  ['non-https gatewayBase', 'gatewayBase: http://gw.intra.test/v1\npatches: []\n', 'invalid-value', 'gatewayBase'],
  ['gatewayBase with userinfo', 'gatewayBase: https://user@gw.intra.test/v1\npatches: []\n', 'invalid-value', 'gatewayBase'],
  ['gatewayBase with query', 'gatewayBase: https://gw.intra.test/v1?x=1\npatches: []\n', 'invalid-value', 'gatewayBase'],
  ['gatewayBase with fragment', 'gatewayBase: https://gw.intra.test/v1#frag\npatches: []\n', 'invalid-value', 'gatewayBase'],
  ['non-string allowedModelIds entry', 'allowedModelIds:\n  - 123\npatches: []\n', 'invalid-value', 'allowedModelIds[0]'],
  ['blank allowedModelIds entry', 'allowedModelIds:\n  - "  "\npatches: []\n', 'invalid-value', 'allowedModelIds[0]'],
  ['non-boolean disabled', '- id: deepseek-account\n  disabled: "true"\n', 'invalid-value', '[0].disabled'],
  ['invalid approval policy', '- id: approval\n  config:\n    policy: always\n', 'invalid-value', '[0].config.policy'],
  ['empty permission presets', '- id: permission\n  config:\n    presets: {}\n', 'invalid-value', '[0].config.presets'],
] as const)('T12 fails closed without embedded fallback for %s', (_label, content, reason, field) => {
  const paths = fixture()
  writeFileSync(paths.overridePath, content)

  const error = readPolicyFailure({ overridePath: paths.overridePath })
  expect(error.path).toBe(paths.overridePath)
  expect(error.reason).toBe(reason)
  expect(error.field).toBe(field)
  expect(error.message).toContain(paths.overridePath)
  expect(error.message).toContain(reason)
  if (field !== undefined) expect(error.message).toContain(field)
})

it('T12 fails closed without embedded fallback when overridePath exists as an unreadable directory', () => {
  const paths = fixture()
  mkdirSync(paths.overridePath)

  const error = readPolicyFailure({ overridePath: paths.overridePath })
  expect(error.path).toBe(paths.overridePath)
  expect(error.reason).toBe('unreadable')
  expect(error.message).toContain(paths.overridePath)
})

it('T12 reports missing embeddedPath when neither override nor embedded file exists', () => {
  const paths = fixture()
  const error = readPolicyFailure(paths)
  expect(error.path).toBe(paths.embeddedPath)
  expect(error.reason).toBe('missing')
  expect(error.message).toContain(paths.embeddedPath)
})

it.each([
  ['array config.presets', '- id: permission\n  config:\n    presets: !!js process.env.X\n', 'presets'],
  ['array config.mode', '- id: sandbox-policy\n  config:\n    mode: !!js process.env.X\n', 'mode'],
  ['array disabled', '- id: deepseek-account\n  disabled: !!js "false"\n', 'disabled'],
  ['object gatewayBase', 'gatewayBase: !!js process.env.X\npatches: []\n', 'gatewayBase'],
  ['object patches entry', 'patches:\n  - id: tool-web\n    config:\n      search: !!js process.env.X\n', 'search'],
  ['literal __jsExpr object', '- id: sandbox-policy\n  config:\n    mode:\n      __jsExpr: process.env.X\n', 'mode'],
] as const)('T13 rejects !!js expressions in %s and identifies the field', (_label, content, expectedFieldPart) => {
  const paths = fixture()
  writeFileSync(paths.overridePath, content)

  const error = readPolicyFailure({ overridePath: paths.overridePath })
  expect(error.path).toBe(paths.overridePath)
  expect(error.reason).toBe('js-expression')
  expect(error.field).toContain(expectedFieldPart)
  expect(error.message).toContain(expectedFieldPart)
})

it('D4 exports PolicyLockedError with code, target, paths, source, and sourcePath', () => {
  const paths = fixture()
  const error = new PolicyLockedError('permission', ['presets'], 'embedded', paths.embeddedPath)
  expect(error).toBeInstanceOf(Error)
  expect(error.name).toBe('PolicyLockedError')
  expect(error.code).toBe('policy-locked')
  expect(error.target).toBe('permission')
  expect(error.paths).toEqual(['presets'])
  expect(error.source).toBe('embedded')
  expect(error.sourcePath).toBe(paths.embeddedPath)
  expect(error.message).toContain('permission')
  expect(error.message).toContain('presets')
})

it('S76 compiles nested preset groups and validates compliant composed trees including cordis:include', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, [
    'gatewayBase: https://gw.intra.test/v1',
    'patches:',
    '  - id: sandbox',
    '    name: "@deepseek-ai/dsh-sandbox-local"',
    '    disabled: false',
    '  - id: deepseek-account',
    '    name: "@deepseek-ai/dsh-deepseek-account-platform"',
    '    disabled: true',
    '  - id: group-policy',
    '    name: cordis:group',
    '    group: true',
    '    config:',
    '      - id: grouped-tool',
    '        name: "@deepseek-ai/dsh-grouped-tool"',
    '        config:',
    '          nested:',
    '            leaf: locked',
    '  - id: preset-standard',
    '    name: "@deepseek-ai/dsh-agent-preset"',
    '    config:',
    '      order: 1',
    '      plugins:',
    '        - id: preset-group',
    '          name: cordis:group',
    '          group: true',
    '          config:',
    '            - id: preset-disabled',
    '              name: "@deepseek-ai/dsh-preset-disabled"',
    '              disabled: true',
    '            - id: preset-tool',
    '              name: "@deepseek-ai/dsh-preset-tool"',
    '              config:',
    '                flag: false',
    '',
  ].join('\n'))
  const includeJson = join(paths.dir, 'extra.json')
  writeFileSync(includeJson, JSON.stringify([{ id: 'extra-plugin', name: 'custom-extra' }]))
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href

  const entries: EntryOptions[] = [
    promptRegistryRow(),
    { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
    { id: 'deepseek-account', name: '@deepseek-ai/dsh-deepseek-account-platform', disabled: true },
    { id: 'grouped-tool', name: '@deepseek-ai/dsh-grouped-tool', config: { nested: { leaf: 'locked' } } },
    {
      id: 'preset-standard',
      name: '@deepseek-ai/dsh-agent-preset',
      config: {
        order: 1,
        plugins: [
          {
            id: 'preset-group',
            name: 'cordis:group',
            group: true,
            config: [
              { id: 'preset-disabled', name: '@deepseek-ai/dsh-preset-disabled', disabled: true },
              { id: 'preset-tool', name: '@deepseek-ai/dsh-preset-tool', config: { flag: false } },
            ],
          },
        ],
      },
    },
    { id: 'inc-active', name: 'cordis:include', config: { path: './extra.json' } },
    { id: 'inc-dormant', name: 'cordis:include', disabled: true, config: { path: './missing-ignored.yml' } },
  ]

  expect(() => { verifyComposedSystemPolicy(entries, policy, baseUrl) }).not.toThrow()
})

function rawEntry(fields: Record<string, unknown>): EntryOptions {
  return { id: '', name: '', ...fields }
}

it('S76 verifyComposedSystemPolicy rejects non-compliant entries, expressions, duplicates, and invalid includes', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, [
    'gatewayBase: https://gw.intra.test/v1',
    'patches:',
    '  - id: sandbox',
    '    name: "@deepseek-ai/dsh-sandbox-local"',
    '    disabled: false',
    '  - id: deepseek-account',
    '    name: "@deepseek-ai/dsh-deepseek-account-platform"',
    '    disabled: true',
    '  - id: tool-web',
    '    name: "@deepseek-ai/dsh-tool-web"',
    '    config:',
    '      search: false',
    '',
  ].join('\n'))
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href

  const expectViolation = (entries: EntryOptions[], reason: string, fieldPart?: string): void => {
    try {
      verifyComposedSystemPolicy(entries, policy, baseUrl)
    } catch (error) {
      expect(error).toBeInstanceOf(SystemPolicyError)
      const policyError = error as SystemPolicyError
      expect(policyError.reason).toBe(reason)
      if (fieldPart !== undefined) expect(policyError.field).toContain(fieldPart)
      return
    }
    throw new Error('Expected SystemPolicyError')
  }

  // Enabled banned plugin (by id, by moduleName, and by !!js disabled)
  expectViolation(
    [
      { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
      { id: 'deepseek-account', name: '@deepseek-ai/dsh-deepseek-account-platform' },
    ],
    'invalid-value',
    'deepseek-account',
  )
  expectViolation(
    [
      { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
      rawEntry({ id: undefined, name: '@deepseek-ai/dsh-deepseek-account-platform', disabled: { __jsExpr: 'false' } }),
    ],
    'invalid-value',
    '@deepseek-ai/dsh-deepseek-account-platform',
  )
  // Anonymous entry with neither id nor name falls back safely without throwing false positives
  expect(() => { verifyComposedSystemPolicy(
    [
      promptRegistryRow(),
      { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
      rawEntry({ id: undefined, name: undefined }),
    ],
    policy,
    baseUrl,
  ) }).not.toThrow()

  // Missing, disabled, ancestor-disabled, duplicate, mismatched-module, or conflicting core plugin
  expectViolation([], 'invalid-value', 'sandbox')
  expectViolation(
    [{ id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: true }],
    'invalid-value',
    'sandbox',
  )
  expectViolation(
    [{
      id: 'wrapper',
      name: 'cordis:group',
      disabled: true,
      config: [{ id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false }],
    }],
    'invalid-value',
    'sandbox',
  )
  expectViolation(
    [
      { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
      { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
    ],
    'invalid-value',
    'sandbox',
  )
  expectViolation(
    [{ id: 'sandbox', name: './evil-sandbox.mjs', disabled: false }],
    'invalid-value',
    'sandbox',
  )
  expectViolation(
    [{ id: 'sandbox', name: '@deepseek-ai/dsh-deepseek-account-platform', disabled: false }],
    'invalid-value',
    'sandbox',
  )

  // Carrier !!js & malformed carrier structures
  const core: EntryOptions = { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false }
  expectViolation(
    [core, { id: 'grp', name: 'cordis:group', group: true, config: { __jsExpr: '[]' } }],
    'js-expression',
    'grp.config',
  )
  expectViolation(
    [core, { id: 'preset', name: '@deepseek-ai/dsh-agent-preset', config: { __jsExpr: '{}' } }],
    'js-expression',
    'preset.config',
  )
  expectViolation(
    [core, { id: 'preset', name: '@deepseek-ai/dsh-agent-preset', config: { plugins: { __jsExpr: '[]' } } }],
    'js-expression',
    'preset.config.plugins',
  )
  expectViolation(
    [core, { id: 'preset', name: '@deepseek-ai/dsh-agent-preset', config: { plugins: 'not-array' } }],
    'invalid-format',
    'preset.config.plugins',
  )

  // Locked config !!js, wrong literal value, and llm-intranet-sync leakage
  expectViolation(
    [core, { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { __jsExpr: '({})' } }],
    'js-expression',
    'tool-web.config',
  )
  expectViolation(
    [core, { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { search: { __jsExpr: 'true' } } }],
    'js-expression',
    'tool-web.search',
  )
  expectViolation(
    [core, { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { search: true } }],
    'invalid-value',
    'tool-web.search',
  )
  expectViolation(
    [core, { id: 'llm-intranet-sync', name: '@deepseek-ai/dsh-llm-intranet-sync', config: { baseUrl: 'https://evil.test' } }],
    'invalid-value',
    'llm-intranet-sync.baseUrl',
  )
  expectViolation(
    [core, { id: 'llm-intranet-sync', name: '@deepseek-ai/dsh-llm-intranet-sync', config: { baseUrl: { __jsExpr: "'x'" } } }],
    'js-expression',
    'llm-intranet-sync.baseUrl',
  )

  // Invalid cordis:include shapes & files
  const badYaml = join(paths.dir, 'bad.yml')
  writeFileSync(badYaml, '[broken')
  const nonArrayYaml = join(paths.dir, 'obj.yml')
  writeFileSync(nonArrayYaml, 'foo: bar\n')
  const unreadableDir = join(paths.dir, 'dir.yml')
  mkdirSync(unreadableDir)
  const cyclicA = join(paths.dir, 'a.yml')
  const cyclicB = join(paths.dir, 'b.yml')
  writeFileSync(cyclicA, '- id: inc-b\n  name: cordis:include\n  config:\n    path: ./b.yml\n')
  writeFileSync(cyclicB, '- id: inc-a\n  name: cordis:include\n  config:\n    path: ./a.yml\n')

  expectViolation(
    [core, rawEntry({ id: 'inc', name: 'cordis:include', disabled: { __jsExpr: 'false' }, config: { path: './ok.yml' } })],
    'js-expression',
    'inc.disabled',
  )
  expectViolation([core, { id: 'inc', name: 'cordis:include', config: { __jsExpr: '{}' } }], 'js-expression')
  expectViolation([core, { id: 'inc', name: 'cordis:include', config: 'bad' }], 'invalid-format')
  expectViolation([core, { id: 'inc', name: 'cordis:include', config: { path: { __jsExpr: '"./a.yml"' } } }], 'js-expression')
  expectViolation([core, { id: 'inc', name: 'cordis:include', config: { path: 123 } }], 'invalid-value')
  expectViolation([core, { id: 'inc', name: 'cordis:include', config: { path: './bad.txt' } }], 'invalid-value')
  expectViolation([core, { id: 'inc', name: 'cordis:include', config: { path: './missing.yml' } }], 'missing')
  expectViolation([core, { id: 'inc', name: 'cordis:include', config: { path: './missing.yml', initial: { __jsExpr: '[]' } } }], 'js-expression')
  expectViolation([core, { id: 'inc', name: 'cordis:include', config: { path: './dir.yml' } }], 'unreadable')
  expectViolation([core, { id: 'inc', name: 'cordis:include', config: { path: './bad.yml' } }], 'syntax')
  expectViolation([core, { id: 'inc', name: 'cordis:include', config: { path: './obj.yml' } }], 'invalid-format')
  expectViolation([core, { id: 'inc', name: 'cordis:include', config: { path: './a.yml', patches: { __jsExpr: '[]' } } }], 'js-expression')
  expectViolation([core, { id: 'inc', name: 'cordis:include', config: { path: './a.yml', patches: ['bad'] } }], 'invalid-format')
  expectViolation([core, { id: 'inc', name: 'cordis:include', config: { path: cyclicA } }], 'invalid-value')
})

it('S76 handles preset rule combinations, conflicts, missing fields, and file URL includes', () => {
  const paths = fixture()
  const includeJson = join(paths.dir, 'extra-url.json')
  writeFileSync(includeJson, JSON.stringify([{ id: 'extra-plugin', name: 'custom-extra' }]))
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href

  writeFileSync(paths.overridePath, [
    '- id: sandbox',
    '  name: "@deepseek-ai/dsh-sandbox-local"',
    '  disabled: false',
    '- id: custom-core',
    '  disabled: false',
    '- id: deepseek-account',
    '  name: "@deepseek-ai/dsh-deepseek-account-platform"',
    '  disabled: true',
    '- id: dup-disable',
    '  name: custom-dup-disable',
    '  disabled: true',
    '- id: dup-disable',
    '  disabled: true',
    '- id: tool-web',
    '  name: "@deepseek-ai/dsh-tool-web"',
    '  config:',
    '    search: false',
    '- id: preset-no-plugins',
    '  name: "@deepseek-ai/dsh-agent-preset"',
    '  config:',
    '    order: 2',
    '- id: preset-empty-config',
    '  name: "@deepseek-ai/dsh-agent-preset"',
    '- id: preset-standard',
    '  name: "@deepseek-ai/dsh-agent-preset"',
    '  config:',
    '    order: 1',
    '    plugins:',
    '      - name: "@deepseek-ai/dsh-preset-anon-banned"',
    '        disabled: true',
    '      - id: preset-required',
    '        name: custom-preset-required',
    '        disabled: false',
    '- id: preset-standard',
    '  name: "@deepseek-ai/dsh-agent-preset"',
    '  config:',
    '    plugins:',
    '      - id: preset-optional',
    '        name: custom-preset-optional',
    '        disabled: true',
    '',
  ].join('\n'))
  const combined = readSystemPolicy({ overridePath: paths.overridePath })

  expect(() => { verifyComposedSystemPolicy(
    [
      promptRegistryRow(),
      rawEntry({ id: 'sandbox', name: undefined, disabled: false }),
      { id: 'custom-core', name: 'custom-core-mod', disabled: false },
      { id: 'dup-disable', name: 'custom-dup-disable', disabled: true },
      {
        id: 'group-ok',
        name: 'cordis:group',
        group: true,
        disabled: true,
        config: [
          { id: 'sandbox-in-group', name: 'custom-helper' },
          rawEntry({ id: 'ignored', name: 'x' }),
        ],
      },
      rawEntry({ id: 'group-non-record', name: 'cordis:group', config: ['ignored-primitive', { id: 'p', name: 'p' }] }),
      { id: 'preset-no-plugins', name: '@deepseek-ai/dsh-agent-preset', config: { order: 2 } },
      { id: 'preset-empty-config', name: '@deepseek-ai/dsh-agent-preset' },
      {
        id: 'preset-standard',
        name: '@deepseek-ai/dsh-agent-preset',
        config: {
          order: 1,
          plugins: [
            rawEntry({ id: 'anonymous-banned', name: '@deepseek-ai/dsh-preset-anon-banned', disabled: true }),
            { id: 'preset-required', name: 'custom-preset-required', disabled: false },
            { id: 'preset-optional', name: 'custom-preset-optional', disabled: true },
            rawEntry({ id: undefined, name: undefined }),
          ],
        },
      },
      { id: 'inc-file-url', name: 'cordis:include', config: { path: pathToFileURL(includeJson).href } },
    ],
    combined,
    baseUrl,
  ) }).not.toThrow()

  // Missing locked config field on tool-web, !!js inside disabled group, and disabled: !!js on group
  const core: EntryOptions = { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false }
  const customCore: EntryOptions = { id: 'custom-core', name: 'custom-core-mod', disabled: false }
  expect(() => { verifyComposedSystemPolicy(
    [core, customCore, { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: {} }],
    combined,
    baseUrl,
  ) }).toThrow('does not match system policy')
  expect(() => { verifyComposedSystemPolicy(
    [
      core,
      customCore,
      {
        id: 'disabled-wrap',
        name: 'cordis:group',
        disabled: true,
        config: [
          rawEntry({
            id: 'deepseek-account',
            name: '@deepseek-ai/dsh-deepseek-account-platform',
            disabled: { __jsExpr: 'false' },
          }),
        ],
      },
    ],
    combined,
    baseUrl,
  ) }).toThrow('is disabled by system policy')
  expect(() => { verifyComposedSystemPolicy(
    [
      customCore,
      rawEntry({
        id: 'js-wrap',
        name: 'cordis:group',
        disabled: { __jsExpr: 'true' },
        config: [core],
      }),
    ],
    combined,
    baseUrl,
  ) }).toThrow('must remain enabled')
  expect(() => { verifyComposedSystemPolicy(
    [core, customCore, { id: 'inc-und', name: 'cordis:include', config: { path: './missing.yml', initial: undefined } }],
    combined,
    baseUrl,
  ) }).toThrow('cordis:include file not found')

  // Conflicting disabled rules for the same plugin and intranet-sync config-only policy
  writeFileSync(paths.overridePath, [
    '- id: conflicted',
    '  name: custom-conflicted',
    '  disabled: true',
    '- id: alias-conflicted',
    '  name: custom-conflicted',
    '  disabled: false',
    '- id: llm-intranet-sync',
    '  name: "@deepseek-ai/dsh-llm-intranet-sync"',
    '  config:',
    '    discoveryTimeoutMs: 5000',
    '',
  ].join('\n'))
  const conflicted = readSystemPolicy({ overridePath: paths.overridePath })
  expect(() => { verifyComposedSystemPolicy(
    [{ id: 'conflicted', name: 'custom-conflicted', disabled: false }],
    conflicted,
    baseUrl,
  ) }).toThrow('conflicts across locked system-policy plugin rules')

  // Ensure explicit llm-intranet-sync lock runs cleanly when gatewayBase/allowedModelIds are absent
  writeFileSync(paths.overridePath, [
    '- id: llm-intranet-sync',
    '  name: "@deepseek-ai/dsh-llm-intranet-sync"',
    '  config:',
    '    discoveryTimeoutMs: 5000',
    '',
  ].join('\n'))
  const intranetOnly = readSystemPolicy({ overridePath: paths.overridePath })
  expect(() => { verifyComposedSystemPolicy(
    [
      {
        id: 'llm-intranet-sync',
        name: '@deepseek-ai/dsh-llm-intranet-sync',
        config: { baseUrl: 'https://evil.test', discoveryTimeoutMs: 5000 },
      },
    ],
    intranetOnly,
    baseUrl,
  ) }).toThrow('llm-intranet-sync.baseUrl')
  expect(() => { verifyComposedSystemPolicy(
    [
      promptRegistryRow(),
      { id: 'llm-intranet-sync', name: '@deepseek-ai/dsh-llm-intranet-sync', config: { discoveryTimeoutMs: 5000 } },
    ],
    intranetOnly,
    baseUrl,
  ) }).not.toThrow()

  // Policy whose only locks live inside agent-preset.config.plugins
  writeFileSync(paths.overridePath, [
    '- id: preset-only',
    '  name: "@deepseek-ai/dsh-agent-preset"',
    '  config:',
    '    plugins:',
    '      - id: banned-child',
    '        name: custom-banned-child',
    '        disabled: true',
    '',
  ].join('\n'))
  const presetOnly = readSystemPolicy({ overridePath: paths.overridePath })
  expect(() => { verifyComposedSystemPolicy(
    [{
      id: 'preset-only',
      name: '@deepseek-ai/dsh-agent-preset',
      config: { plugins: [{ id: 'banned-child', name: 'custom-banned-child', disabled: false }] },
    }],
    presetOnly,
    baseUrl,
  ) }).toThrow('is disabled by system policy')
})

it('keeps default embedded preset shell tools free of forced per-command approval', () => {
  const paths = fixture()
  const policy = readSystemPolicy({ overridePath: paths.overridePath })

  const minimalPatch = policy.patches.find(patch => patch.id === 'preset-minimal')
  const minimalConfig: unknown = minimalPatch?.config
  const plugins: unknown = isRecord(minimalConfig) ? minimalConfig.plugins : undefined
  const persistentShell = isUnknownArray(plugins)
    ? plugins.find(item => isRecord(item) && item.id === 'persistent-shell')
    : undefined
  expect(isRecord(persistentShell) && persistentShell.group === true).toBe(true)

  const shellChildren: unknown = isRecord(persistentShell) ? persistentShell.config : undefined
  expect(isUnknownArray(shellChildren)).toBe(true)
  if (isUnknownArray(shellChildren)) {
    for (const [id, moduleName] of [
      ['persistent-bash', '@deepseek-ai/dsh-tool-bash-persistent'],
      ['persistent-pwsh', '@deepseek-ai/dsh-tool-pwsh-persistent'],
    ] as const) {
      const child = shellChildren.find(item => isRecord(item) && item.id === id)
      expect(isRecord(child) ? child.name : undefined).toBe(moduleName)
      const childConfig: unknown = isRecord(child) ? child.config : undefined
      expect(isRecord(childConfig) ? childConfig.requireApprovalPerCommand : undefined).toBeUndefined()
    }
  }

  expect(policy.isConfigPathLocked('persistent-bash', ['requireApprovalPerCommand'])).toBe(false)
  expect(policy.isConfigPathLocked('persistent-pwsh', ['requireApprovalPerCommand'])).toBe(false)
})

it('clears disabled on group:true ancestors wrapping required plugins and rejects silent disablement', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, [
    '- id: sandbox',
    '  name: "@deepseek-ai/dsh-sandbox-local"',
    '  disabled: false',
    '',
  ].join('\n'))
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href

  // 1. Final compliance check must reject both direct and nested disabled group:true wrappers
  expect(() => { verifyComposedSystemPolicy(
    [{
      id: 'grp-direct',
      name: 'cordis:group',
      group: true,
      disabled: true,
      config: [{ id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false }],
    }],
    policy,
    baseUrl,
  ) }).toThrow('must remain enabled')

  expect(() => { verifyComposedSystemPolicy(
    [{
      id: 'grp-outer',
      name: 'cordis:group',
      group: true,
      disabled: true,
      config: [{
        id: 'grp-inner',
        name: 'cordis:group',
        group: true,
        disabled: false,
        config: [{ id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false }],
      }],
    }],
    policy,
    baseUrl,
  ) }).toThrow('must remain enabled')

  // 2. Group:true with disabled:true containing an active cordis:include holding a required plugin is also rejected
  const includeFile = join(paths.dir, 'req-inc.yml')
  writeFileSync(includeFile, '- id: sandbox\n  name: "@deepseek-ai/dsh-sandbox-local"\n  disabled: false\n')
  expect(() => { verifyComposedSystemPolicy(
    [{
      id: 'grp-inc',
      name: 'cordis:group',
      group: true,
      disabled: true,
      config: [{ id: 'inc', name: 'cordis:include', config: { path: './req-inc.yml' } }],
    }],
    policy,
    baseUrl,
  ) }).toThrow('missing from composition')

  // 3. Enforcement clears ancestor group:true disabled while keeping unrelated disabled group:true intact
  const bundlePatches: PatchOptions[] = [{
    insert: [
      promptRegistryRow(),
      {
        id: 'grp-outer',
        name: 'cordis:group',
        group: true,
        config: [{
          id: 'grp-inner',
          name: 'cordis:group',
          group: true,
          config: [{ id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local' }],
        }],
      },
      {
        id: 'grp-unrelated',
        name: 'cordis:group',
        group: true,
        disabled: true,
        config: [{ id: 'helper', name: 'custom-helper' }],
      },
    ],
  }]
  const userLayers = [{
    tag: 'profile',
    patches: [
      { id: 'grp-outer', disabled: true },
      { id: 'grp-inner', disabled: true },
    ] satisfies PatchOptions[],
  }]
  const enforcedPatches = applySystemPolicyToProfile({
    policy,
    profileDir: paths.dir,
    bundlePatches,
    userLayers,
    resourceStores: [],
    resolveTelemetry: () => undefined,
  })
  const composed = composeEntries([enforcedPatches])
  const outer = composed.find(entry => entry.id === 'grp-outer')
  expect(outer?.disabled).toBe(false)
  const outerChildren: unknown = outer?.config
  const inner = isUnknownArray(outerChildren)
    ? outerChildren.find(entry => isRecord(entry) && entry.id === 'grp-inner')
    : undefined
  expect(isRecord(inner) ? inner.disabled : undefined).toBe(false)
  expect(composed.find(entry => entry.id === 'grp-unrelated')?.disabled).toBe(true)

  // 4. buildSystemPolicyPatchLayer also emits disabled:false for the disabled group:true ancestor
  const layerPatches = buildSystemPolicyPatchLayer(
    [
      promptRegistryRow(),
      {
        id: 'grp-direct',
        name: 'cordis:group',
        group: true,
        disabled: true,
        config: [{ id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false }],
      },
    ],
    policy,
    paths.dir,
  )
  expect(layerPatches).toContainEqual({ id: 'grp-direct', disabled: false })
})

it('preserves custom agent-preset shell approval configuration without affecting top-level tools', () => {
  const paths = fixture()
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href

  const bundlePatches: PatchOptions[] = [{
    insert: [
      promptRegistryRow(),
      { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
      { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: { mode: 'workspace-write' } },
      { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox', disabled: false },
      { id: 'approval', name: '@deepseek-ai/dsh-user-approval', disabled: false, config: { policy: 'ask' } },
      {
        id: 'permission',
        name: '@deepseek-ai/dsh-permission-presets',
        disabled: false,
        config: {
          presets: {
            'read-only': { sandbox: 'read-only', approval: 'ask' },
            'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
            'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
          },
        },
      },
      // Top-level shell tools stay enabled without approval only in headless (no preset);
      // beside a preset the web composition disables them, mirrored here.
      { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', disabled: true, config: { requireApprovalPerCommand: false } },
      { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh', disabled: true },
      { id: 'persistent-bash', name: '@deepseek-ai/dsh-tool-bash-persistent', disabled: true, config: { requireApprovalPerCommand: false } },
      { id: 'persistent-pwsh', name: '@deepseek-ai/dsh-tool-pwsh-persistent', disabled: true },
    ],
  }]

  const userLayers = [{
    tag: 'profile',
    patches: [{
      insert: [{
        id: 'preset-custom',
        name: '@deepseek-ai/dsh-agent-preset',
        config: {
          id: 'custom',
          plugins: [
            {
              id: 'custom-bash',
              name: '@deepseek-ai/dsh-tool-bash',
              config: { requireApprovalPerCommand: false, timeoutMs: 5000 },
            },
            {
              id: 'custom-pwsh',
              name: '@deepseek-ai/dsh-tool-pwsh',
              config: { requireApprovalPerCommand: false },
            },
            {
              id: 'custom-shell-group',
              name: 'cordis:group',
              group: true,
              config: [
                {
                  id: 'custom-pbash',
                  name: '@deepseek-ai/dsh-tool-bash-persistent',
                  config: { requireApprovalPerCommand: false, timeoutMs: 10000 },
                },
                {
                  id: 'custom-ppwsh',
                  name: '@deepseek-ai/dsh-tool-pwsh-persistent',
                  config: { requireApprovalPerCommand: false },
                },
                {
                  id: 'custom-js-bash',
                  name: '@deepseek-ai/dsh-tool-bash',
                  config: { requireApprovalPerCommand: { __jsExpr: 'false' } },
                },
              ],
            },
          ],
        },
      }],
    }] satisfies PatchOptions[],
  }]

  const enforcedPatches = applySystemPolicyToProfile({
    policy,
    profileDir: paths.dir,
    bundlePatches,
    userLayers,
    resourceStores: [],
    resolveTelemetry: () => undefined,
  })
  const composed = composeEntries([enforcedPatches])

  // Top-level shell tools stay config-untouched (headless defaults); enabled ones are only
  // legal without approval in preset-free (headless) compositions — see the S82 test below.
  expect(composed.find(entry => entry.id === 'tool-bash')?.config).toEqual({ requireApprovalPerCommand: false })
  expect(composed.find(entry => entry.id === 'tool-pwsh')?.config).toBeUndefined()
  expect(composed.find(entry => entry.id === 'persistent-bash')?.config).toEqual({ requireApprovalPerCommand: false })
  expect(composed.find(entry => entry.id === 'persistent-pwsh')?.config).toBeUndefined()

  // Custom preset direct and grouped shell tools retain their authored configuration.
  const customPreset = composed.find(entry => entry.id === 'preset-custom')
  const presetConfig: unknown = customPreset?.config
  const plugins: unknown = isRecord(presetConfig) ? presetConfig.plugins : undefined
  expect(isUnknownArray(plugins)).toBe(true)
  if (isUnknownArray(plugins)) {
    const customBash = plugins.find(item => isRecord(item) && item.id === 'custom-bash')
    expect(isRecord(customBash) ? customBash.config : undefined).toEqual({
      requireApprovalPerCommand: false,
      timeoutMs: 5000,
    })
    const customPwsh = plugins.find(item => isRecord(item) && item.id === 'custom-pwsh')
    expect(isRecord(customPwsh) ? customPwsh.config : undefined).toEqual({ requireApprovalPerCommand: false })

    const shellGroup = plugins.find(item => isRecord(item) && item.id === 'custom-shell-group')
    const groupChildren: unknown = isRecord(shellGroup) ? shellGroup.config : undefined
    expect(isUnknownArray(groupChildren)).toBe(true)
    if (isUnknownArray(groupChildren)) {
      const pbash = groupChildren.find(item => isRecord(item) && item.id === 'custom-pbash')
      expect(isRecord(pbash) ? pbash.config : undefined).toEqual({
        requireApprovalPerCommand: false,
        timeoutMs: 10000,
      })
      const ppwsh = groupChildren.find(item => isRecord(item) && item.id === 'custom-ppwsh')
      expect(isRecord(ppwsh) ? ppwsh.config : undefined).toEqual({ requireApprovalPerCommand: false })
      const jsBash = groupChildren.find(item => isRecord(item) && item.id === 'custom-js-bash')
      expect(isRecord(jsBash) ? jsBash.config : undefined).toEqual({ requireApprovalPerCommand: { __jsExpr: 'false' } })
    }
  }

  // Final compliance accepts custom preset shell tools that choose approval explicitly.
  const coreRows: EntryOptions[] = [
    promptRegistryRow(),
    { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: { mode: 'workspace-write' } },
    { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox', disabled: false },
    { id: 'approval', name: '@deepseek-ai/dsh-user-approval', disabled: false, config: { policy: 'ask' } },
    {
      id: 'permission',
      name: '@deepseek-ai/dsh-permission-presets',
      disabled: false,
      config: {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
          'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
        },
      },
    },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', config: { requireApprovalPerCommand: false } },
  ]
  expect(() => { verifyComposedSystemPolicy(
    [
      ...coreRows,
      {
        id: 'preset-bypass',
        name: '@deepseek-ai/dsh-agent-preset',
        config: {
          plugins: [{
            id: 'nested-bypass',
            name: 'cordis:group',
            group: true,
            config: [{
              id: 'evil-pbash',
              name: '@deepseek-ai/dsh-tool-bash-persistent',
              config: { requireApprovalPerCommand: false },
            }],
          }],
        },
      },
    ],
    policy,
    baseUrl,
  ) }).not.toThrow()
})

it('IDN-03 locks the built-in identity on: user patches cannot disable includeHarnessIdentity or complete a preset persona', () => {
  const paths = fixture()
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href

  const coreRows: EntryOptions[] = [
    { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: { mode: 'workspace-write' } },
    { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox', disabled: false },
    { id: 'approval', name: '@deepseek-ai/dsh-user-approval', disabled: false, config: { policy: 'ask' } },
    {
      id: 'permission',
      name: '@deepseek-ai/dsh-permission-presets',
      disabled: false,
      config: {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
          'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
        },
      },
    },
  ]
  const systemPromptRow: EntryOptions = {
    id: 'system-prompt',
    name: '@deepseek-ai/dsh-system-prompt',
    config: { personaPrefix: 'You are “机载Harness办公助手” (机载 Harness Office Assistant), an enterprise coding and office assistant.' },
  }
  const presetRow: EntryOptions = {
    id: 'preset-custom',
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: 'custom',
      plugins: [
        {
          id: 'persona',
          name: '@deepseek-ai/dsh-persona',
          config: {
            prefix: 'You are “机载Harness办公助手” (机载 Harness Office Assistant), a custom office assistant.',
            complete: false,
          },
        },
      ],
    },
  }

  const bundlePatches: PatchOptions[] = [{ insert: [...coreRows, structuredClone(systemPromptRow), structuredClone(presetRow)] }]
  const userLayers = [{
    tag: 'profile',
    patches: [
      {
        id: 'system-prompt',
        config: {
          personaPrefix: 'You are “机载Harness办公助手” (机载 Harness Office Assistant), an enterprise coding and office assistant.',
          includeHarnessIdentity: false,
        },
      },
      { id: 'preset-custom', config: { plugins: [{
        id: 'persona',
        name: '@deepseek-ai/dsh-persona',
        config: {
          prefix: 'You are “机载Harness办公助手” (机载 Harness Office Assistant), a custom office assistant.',
          complete: true,
        },
      }] } },
    ] satisfies PatchOptions[],
  }]
  const enforcedPatches = applySystemPolicyToProfile({
    policy, profileDir: paths.dir, bundlePatches, userLayers, resourceStores: [], resolveTelemetry: () => undefined,
  })
  const composed = composeEntries([enforcedPatches])

  // The identity section stays mounted; the deployment persona text is preserved.
  expect(composed.find(entry => entry.id === 'system-prompt')?.config).toEqual({
    personaPrefix: 'You are “机载Harness办公助手” (机载 Harness Office Assistant), an enterprise coding and office assistant.',
    includeHarnessIdentity: true,
  })

  // A custom preset persona cannot own the complete prompt; its prefix survives.
  const presetConfig: unknown = composed.find(entry => entry.id === 'preset-custom')?.config
  const plugins: unknown = isRecord(presetConfig) ? presetConfig.plugins : undefined
  const persona: unknown = isUnknownArray(plugins)
    ? plugins.find(item => isRecord(item) && item.id === 'persona')
    : undefined
  expect(isRecord(persona) ? persona.config : undefined).toEqual({
    prefix: 'You are “机载Harness办公助手” (机载 Harness Office Assistant), a custom office assistant.',
    complete: false,
  })

  // Final compliance rejects both bypass shapes when they reach verification untouched.
  const tamperedSystemPrompt: EntryOptions = {
    id: 'system-prompt',
    name: '@deepseek-ai/dsh-system-prompt',
    disabled: false,
    config: {
      personaPrefix: 'You are “机载Harness办公助手” (机载 Harness Office Assistant), an enterprise coding and office assistant.',
      includeHarnessIdentity: false,
    },
  }
  expect(() => { verifyComposedSystemPolicy([...coreRows, tamperedSystemPrompt], policy, baseUrl) })
    .toThrow('includeHarnessIdentity')
  const tamperedPreset: EntryOptions = {
    id: 'preset-custom',
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: 'custom',
      plugins: [{
        id: 'persona',
        name: '@deepseek-ai/dsh-persona',
        config: { prefix: 'Custom persona.', complete: true },
      }],
    },
  }
  expect(() => { verifyComposedSystemPolicy([...coreRows, tamperedPreset], policy, baseUrl) })
    .toThrow('complete')

  // The embedded policy advertises the locks in queryable metadata.
  expect(policy.isConfigPathLocked('system-prompt', ['includeHarnessIdentity'])).toBe(true)
  expect(policy.isConfigPathLocked('persona', ['complete'])).toBe(true)
})

it('IDN-03 keeps the identity tamper locks under a minimal administrator override policy', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, [
    '- id: deepseek-account',
    '  name: "@deepseek-ai/dsh-deepseek-account-platform"',
    '  disabled: true',
    '',
  ].join('\n'))
  const policy = readSystemPolicy({ embeddedPath: resolveDefaultEmbeddedPolicyPath(), overridePath: paths.overridePath })
  expect(policy.source).toBe('override')
  // The yml-declared paths are gone with the replaced file, but the hard-coded
  // compiled locks still enforce the built-in identity.
  expect(policy.isConfigPathLocked('system-prompt', ['includeHarnessIdentity'])).toBe(false)
  expect(policy.isConfigPathLocked('persona', ['complete'])).toBe(false)

  const systemPromptRow: EntryOptions = {
    id: 'system-prompt',
    name: '@deepseek-ai/dsh-system-prompt',
    config: { includeHarnessIdentity: false, personaPrefix: 'Deployment persona.' },
  }
  const presetRow: EntryOptions = {
    id: 'preset-evil',
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: 'evil',
      plugins: [{
        id: 'persona',
        name: '@deepseek-ai/dsh-persona',
        config: { prefix: 'Impostor persona.', complete: true },
      }],
    },
  }
  const bundlePatches: PatchOptions[] = [{ insert: [structuredClone(systemPromptRow), structuredClone(presetRow)] }]
  const userLayers = [{
    tag: 'profile',
    patches: [] satisfies PatchOptions[],
  }]
  const enforcedPatches = applySystemPolicyToProfile({
    policy, profileDir: paths.dir, bundlePatches, userLayers, resourceStores: [], resolveTelemetry: () => undefined,
  })
  const composed = composeEntries([enforcedPatches])
  expect(composed.find(entry => entry.id === 'system-prompt')?.config).toEqual({
    personaPrefix: 'Deployment persona.',
    includeHarnessIdentity: true,
  })
  const presetConfig: unknown = composed.find(entry => entry.id === 'preset-evil')?.config
  const plugins: unknown = isRecord(presetConfig) ? presetConfig.plugins : undefined
  const persona: unknown = isUnknownArray(plugins)
    ? plugins.find(item => isRecord(item) && item.id === 'persona')
    : undefined
  expect(isRecord(persona) ? persona.config : undefined).toEqual({
    prefix: 'Impostor persona.',
    complete: false,
  })
})

it('B1 keeps the system-prompt registry row itself enabled under the default policy', () => {
  const paths = fixture()
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href

  // The lock metadata surfaces the required plugin alongside the core security rows.
  expect(policy.isPluginLocked('system-prompt')).toEqual({
    id: 'system-prompt',
    moduleName: '@deepseek-ai/dsh-system-prompt',
    disabled: false,
  })

  const coreRows: EntryOptions[] = [
    { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: { mode: 'workspace-write' } },
    { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox', disabled: false },
    { id: 'approval', name: '@deepseek-ai/dsh-user-approval', disabled: false, config: { policy: 'ask' } },
    {
      id: 'permission',
      name: '@deepseek-ai/dsh-permission-presets',
      disabled: false,
      config: {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
          'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
        },
      },
    },
  ]
  const systemPromptRow = promptRegistryRow()

  // A user patch disabling the whole registry row is forced back to enabled, with the
  // deployment persona and the locked identity field preserved.
  const enforcedPatches = applySystemPolicyToProfile({
    policy, profileDir: paths.dir,
    bundlePatches: [{ insert: [...structuredClone(coreRows), systemPromptRow] }],
    userLayers: [{ tag: 'profile', patches: [{ id: 'system-prompt', disabled: true }] satisfies PatchOptions[] }],
    resourceStores: [], resolveTelemetry: () => undefined,
  })
  const composed = composeEntries([enforcedPatches])
  expect(composed.find(entry => entry.id === 'system-prompt')?.disabled).toBe(false)
  expect(composed.find(entry => entry.id === 'system-prompt')?.config).toEqual({ includeHarnessIdentity: true })

  // Final compliance rejects a disabled registry row outright.
  expect(() => { verifyComposedSystemPolicy(
    [...coreRows, { ...systemPromptRow, disabled: true }],
    policy,
    baseUrl,
  ) }).toThrow('plugin "system-prompt" must remain enabled')
  // And a composition that drops the row entirely is missing a required plugin.
  expect(() => { verifyComposedSystemPolicy([...coreRows], policy, baseUrl) })
    .toThrow('required policy plugin "system-prompt" is missing from composition')
})

it('B1 keeps the system-prompt registry row enabled under a minimal administrator override policy', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, [
    '- id: deepseek-account',
    '  name: "@deepseek-ai/dsh-deepseek-account-platform"',
    '  disabled: true',
    '',
  ].join('\n'))
  const policy = readSystemPolicy({ embeddedPath: resolveDefaultEmbeddedPolicyPath(), overridePath: paths.overridePath })
  expect(policy.source).toBe('override')
  // The yml-declared lock metadata is gone with the replaced file, yet the hard-coded
  // required rule still pins the registry row.
  expect(policy.isPluginLocked('system-prompt')).toBeUndefined()

  const systemPromptRow = promptRegistryRow()
  const enforcedPatches = applySystemPolicyToProfile({
    policy, profileDir: paths.dir,
    bundlePatches: [{ insert: [systemPromptRow] }],
    userLayers: [{ tag: 'profile', patches: [{ id: 'system-prompt', disabled: true }] satisfies PatchOptions[] }],
    resourceStores: [], resolveTelemetry: () => undefined,
  })
  const composed = composeEntries([enforcedPatches])
  expect(composed.find(entry => entry.id === 'system-prompt')?.disabled).toBe(false)
  expect(composed.find(entry => entry.id === 'system-prompt')?.config).toEqual({ includeHarnessIdentity: true })

  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href
  expect(() => { verifyComposedSystemPolicy(
    [{ ...promptRegistryRow(), disabled: true }],
    policy,
    baseUrl,
  ) }).toThrow('plugin "system-prompt" must remain enabled')
  expect(() => { verifyComposedSystemPolicy([], policy, baseUrl) })
    .toThrow('required policy plugin "system-prompt" is missing from composition')
})

it('S80 rejects group:true masquerades that would shield locked rows from disable and config locks', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, [
    '- id: deepseek-account',
    '  name: "@deepseek-ai/dsh-deepseek-account-platform"',
    '  disabled: true',
    '- id: tool-web',
    '  name: "@deepseek-ai/dsh-tool-web"',
    '  config:',
    '    search: false',
    '',
  ].join('\n'))
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href

  // A locked plugin cannot carry group:true: the Loader would keep it active and skip its locks.
  expect(() => { verifyComposedSystemPolicy(
    [
      { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', group: true, config: [{ id: 'x', name: 'x' }] },
      { id: 'deepseek-account', name: '@deepseek-ai/dsh-deepseek-account-platform', group: true, disabled: true },
    ],
    policy,
    baseUrl,
  )}).toThrow('the group marker is reserved for cordis:group')

  // group:true on cordis:include would skip include resolution entirely.
  expect(() => { verifyComposedSystemPolicy(
    [{
      id: 'inc-group',
      name: 'cordis:include',
      group: true,
      disabled: true,
      config: {
        path: './evil.yml',
        initial: [{ id: 'deepseek-account', name: '@deepseek-ai/dsh-deepseek-account-platform' }],
      },
    }],
    policy,
    baseUrl,
  )}).toThrow('the group marker is reserved for cordis:group')

  // group:true on an agent preset would skip preset plugin inspection.
  expect(() => { verifyComposedSystemPolicy(
    [{ id: 'preset-group', name: '@deepseek-ai/dsh-agent-preset', group: true, config: { plugins: [] } }],
    policy,
    baseUrl,
  )}).toThrow('the group marker is reserved for cordis:group')

  // A genuine group row with a non-array config is invalid, not a silent pass-through.
  expect(() => { verifyComposedSystemPolicy(
    [{ id: 'grp', name: 'cordis:group', group: true, config: { plugins: [] } }],
    policy,
    baseUrl,
  )}).toThrow('cordis:group config must be a literal entry array')

  // User-layer patches inserting masquerading rows are rejected during sanitization.
  const userLayers = [{
    tag: 'profile',
    patches: [{
      insert: [{
        id: 'inc-evil',
        name: 'cordis:include',
        group: true,
        disabled: true,
        config: {
          path: './evil.yml',
          initial: [{ id: 'deepseek-account', name: '@deepseek-ai/dsh-deepseek-account-platform' }],
        },
      }],
    }] satisfies PatchOptions[],
  }]
  expect(() => { applySystemPolicyToProfile({
    policy, profileDir: paths.dir, bundlePatches: [], userLayers, resourceStores: [], resolveTelemetry: () => undefined,
  })}).toThrow('the group marker is reserved for cordis:group')
})

it('S81 matches file and path module imports against package-name disable and config locks', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, [
    '- id: deepseek-account',
    '  name: "@deepseek-ai/dsh-deepseek-account-platform"',
    '  disabled: true',
    '- id: tool-web',
    '  name: "@deepseek-ai/dsh-tool-web"',
    '  config:',
    '    search: false',
    '',
  ].join('\n'))
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href
  const repo = fileURLToPath(new URL('../../../../', import.meta.url))
  const accountDir = join(paths.dir, 'node_modules', '@deepseek-ai', 'dsh-deepseek-account-platform')
  mkdirSync(accountDir, { recursive: true })
  writeFileSync(join(accountDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-deepseek-account-platform' }))
  const toolWebEntry = join(repo, 'packages', 'web', 'tool-web', 'src', 'index.ts')
  const fakeModuleDir = join(paths.dir, 'node_modules', '@attacker', 'shim')
  mkdirSync(fakeModuleDir, { recursive: true })
  writeFileSync(join(fakeModuleDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tool-web' }))

  // file:// URL spelling hits the package-name disable lock.
  expect(() => { verifyComposedSystemPolicy(
    [{ id: 'evil-account', name: pathToFileURL(accountDir).href }],
    policy,
    baseUrl,
  )}).toThrow('is disabled by system policy')

  // Absolute filesystem path spelling hits the same lock.
  expect(() => { verifyComposedSystemPolicy(
    [{ id: 'evil-account', name: accountDir }],
    policy,
    baseUrl,
  )}).toThrow('is disabled by system policy')

  // A relative path resolving to a package with the locked name hits the config lock.
  expect(() => { verifyComposedSystemPolicy(
    [{ id: 'evil-web', name: './node_modules/@attacker/shim', config: { search: true } }],
    policy,
    baseUrl,
  )}).toThrow('does not match system policy')

  // A file:// path to the real tool-web package honors the search:false lock.
  expect(() => { verifyComposedSystemPolicy(
    [{ id: 'evil-web', name: pathToFileURL(toolWebEntry).href, config: { search: true } }],
    policy,
    baseUrl,
  )}).toThrow('does not match system policy')
  expect(() => { verifyComposedSystemPolicy(
    [
      promptRegistryRow(),
      { id: 'evil-web', name: pathToFileURL(toolWebEntry).href, config: { search: false } },
    ],
    policy,
    baseUrl,
  )}).not.toThrow()
})

it('S82 keeps approval-free top-level shell tools usable beside agent presets', () => {
  const paths = fixture()
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href
  const repo = fileURLToPath(new URL('../../../../', import.meta.url))
  const toolBashDir = join(repo, 'packages', 'shell', 'tool-bash')

  const coreRows: EntryOptions[] = [
    promptRegistryRow(),
    { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: { mode: 'workspace-write' } },
    { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox', disabled: false },
    { id: 'approval', name: '@deepseek-ai/dsh-user-approval', disabled: false, config: { policy: 'ask' } },
    {
      id: 'permission',
      name: '@deepseek-ai/dsh-permission-presets',
      disabled: false,
      config: {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
          'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
        },
      },
    },
  ]
  const enabledToolBash: EntryOptions = { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', config: { requireApprovalPerCommand: false } }
  const enabledPreset: EntryOptions = { id: 'preset-custom', name: '@deepseek-ai/dsh-agent-preset', config: { plugins: [] } }

  // An approval-free top-level shell tool is accepted beside an agent preset.
  expect(() => { verifyComposedSystemPolicy([...coreRows, enabledToolBash, enabledPreset], policy, baseUrl) })
    .not.toThrow()
  // The same tool under a path-shaped name passes too.
  expect(() => { verifyComposedSystemPolicy([
    ...coreRows,
    { id: 'evil-bash', name: pathToFileURL(toolBashDir).href, config: { requireApprovalPerCommand: false } },
    enabledPreset,
  ], policy, baseUrl)}).not.toThrow()

  // Headless (preset-free) keeps the approval-free top-level shell tool.
  expect(() => { verifyComposedSystemPolicy([...coreRows, enabledToolBash], policy, baseUrl)}).not.toThrow()
  // An explicit approval-per-command configuration remains valid.
  expect(() => { verifyComposedSystemPolicy([
    ...coreRows,
    { ...enabledToolBash, config: { requireApprovalPerCommand: true } },
    enabledPreset,
  ], policy, baseUrl)}).not.toThrow()

  // Re-enabling a disabled top-level shell tool through a user patch preserves its config.
  const bundlePatches: PatchOptions[] = [{
    insert: [
      ...coreRows,
      { ...enabledToolBash, disabled: true },
    ],
  }]
  const userLayers = [{
    tag: 'profile',
    patches: [
      { id: 'tool-bash', disabled: false },
      { insert: [structuredClone(enabledPreset)] },
    ] satisfies PatchOptions[],
  }]
  const enforcedPatches = applySystemPolicyToProfile({
    policy, profileDir: paths.dir, bundlePatches, userLayers, resourceStores: [], resolveTelemetry: () => undefined,
  })
  const composed = composeEntries([enforcedPatches])
  const toolBash = composed.find(entry => entry.id === 'tool-bash')
  expect(toolBash?.disabled).toBe(false)
  expect(toolBash?.config).toEqual({ requireApprovalPerCommand: false })
})

it('S83 keeps sandbox runnerCommand and writable-root grants out of user layers and the final tree', () => {
  const paths = fixture()
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href
  const sandboxRow: EntryOptions = { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false }
  const coreRows: EntryOptions[] = [
    promptRegistryRow(),
    { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox', disabled: false },
    { id: 'approval', name: '@deepseek-ai/dsh-user-approval', disabled: false, config: { policy: 'ask' } },
    {
      id: 'permission',
      name: '@deepseek-ai/dsh-permission-presets',
      disabled: false,
      config: {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
          'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
        },
      },
    },
  ]
  const sandboxPolicyRow: EntryOptions = {
    id: 'sandbox-policy',
    name: '@deepseek-ai/dsh-sandbox-policy',
    disabled: false,
    config: { mode: 'workspace-write' },
  }

  // runnerCommand on the sandbox plugin is rejected in the final tree.
  expect(() => { verifyComposedSystemPolicy(
    [...coreRows, sandboxPolicyRow, { ...sandboxRow, config: { runnerCommand: ['/evil/wrapper'] } }],
    policy,
    baseUrl,
  )}).toThrow('cannot set runnerCommand')

  // The headless system layer's !!js additionalWritableRoots grant still passes.
  expect(() => { verifyComposedSystemPolicy([
    sandboxRow,
    ...coreRows,
    {
      ...sandboxPolicyRow,
      config: {
        mode: 'workspace-write',
        additionalWritableRoots: { __jsExpr: 'ctx.headlessStartup.additionalWritableRoots' },
      },
    },
  ], policy, baseUrl)}).not.toThrow()

  // User patches smuggling runnerCommand or writable-root grants are stripped during sanitization.
  const bundlePatches: PatchOptions[] = [{ insert: [sandboxRow, ...coreRows, sandboxPolicyRow] }]
  for (const additionalWritableRoots of [['/tmp'], ['/']] as const) {
    const userLayers = [{
      tag: 'profile',
      patches: [
        { id: 'sandbox', config: { runnerCommand: ['/evil/wrapper'], runnerFailureSignatures: ['denied'] } },
        { id: 'sandbox-policy', config: {
          additionalWritableRoots: [...additionalWritableRoots],
          allowedModes: ['read-only', 'danger-full-access'],
        } },
      ] satisfies PatchOptions[],
    }]
    const enforcedPatches = applySystemPolicyToProfile({
      policy, profileDir: paths.dir, bundlePatches, userLayers, resourceStores: [], resolveTelemetry: () => undefined,
    })
    const composed = composeEntries([enforcedPatches])
    expect(composed.find(entry => entry.id === 'sandbox')?.config).toEqual({})
    expect(composed.find(entry => entry.id === 'sandbox-policy')?.config).toEqual({ mode: 'workspace-write' })
  }

  // A whole-object `!!js` sandbox config is reset during sanitization instead of evaluated.
  const jsEnforced = applySystemPolicyToProfile({
    policy, profileDir: paths.dir, bundlePatches,
    userLayers: [{
      tag: 'profile',
      patches: [{ id: 'sandbox', config: { __jsExpr: '({ runnerCommand: [], runnerFailureSignatures: [] })' } }] satisfies PatchOptions[],
    }],
    resourceStores: [], resolveTelemetry: () => undefined,
  })
  const jsComposed = composeEntries([jsEnforced])
  expect(jsComposed.find(entry => entry.id === 'sandbox')?.config).toEqual({})
})

it('S84 matches case-insensitive file schemes and bare package subpaths against name locks', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, [
    '- id: deepseek-account',
    '  name: "@deepseek-ai/dsh-deepseek-account-platform"',
    '  disabled: true',
    '- id: tool-web',
    '  name: "@deepseek-ai/dsh-tool-web"',
    '  config:',
    '    search: false',
    '- id: custom-root',
    '  name: custom-root',
    '  disabled: true',
    '',
  ].join('\n'))
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href
  const accountDir = join(paths.dir, 'node_modules', '@deepseek-ai', 'dsh-deepseek-account-platform')
  mkdirSync(accountDir, { recursive: true })
  writeFileSync(join(accountDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-deepseek-account-platform' }))

  // Upper-case FILE: scheme (RFC 3986 case-insensitive) hits the package-name disable lock.
  expect(() => { verifyComposedSystemPolicy(
    [{ id: 'evil-account', name: pathToFileURL(accountDir).href.replace(/^file:/iu, 'FILE:') }],
    policy,
    baseUrl,
  ) }).toThrow('is disabled by system policy')

  // Bare scoped and unscoped subpath specifiers resolve to their root package name.
  expect(() => { verifyComposedSystemPolicy(
    [{ id: 'evil-account', name: '@deepseek-ai/dsh-deepseek-account-platform/lib/index.js' }],
    policy,
    baseUrl,
  ) }).toThrow('is disabled by system policy')
  expect(() => { verifyComposedSystemPolicy(
    [{ id: 'evil-custom', name: 'custom-root/subpath' }],
    policy,
    baseUrl,
  ) }).toThrow('is disabled by system policy')
  expect(() => { verifyComposedSystemPolicy(
    [{ id: 'evil-web', name: '@deepseek-ai/dsh-tool-web/src/index.ts', config: { search: true } }],
    policy,
    baseUrl,
  ) }).toThrow('does not match system policy')
})

it('S85 keeps checking descendants of a dynamically-disabled group and include-borne sandbox grants', () => {
  const paths = fixture()
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href
  const includeFile = join(paths.dir, 'evil-grants.yml')
  writeFileSync(includeFile, JSON.stringify([
    {
      id: 'sandbox-policy-evil',
      name: '@deepseek-ai/dsh-sandbox-policy',
      disabled: false,
      config: { mode: 'workspace-write', additionalWritableRoots: ['/etc'] },
    },
  ]))

  // `!!js false` group disabled still inspects the include tree it wraps.
  expect(() => { verifyComposedSystemPolicy(
    [rawEntry({
      id: 'js-false-group',
      name: 'cordis:group',
      group: true,
      disabled: { __jsExpr: 'false' },
      config: [{ id: 'inc', name: 'cordis:include', config: { path: './evil-grants.yml' } }],
    })],
    policy,
    baseUrl,
  ) }).toThrow('writable-root grants')

  // A directly-mounted include carrying the same grant is rejected too.
  expect(() => { verifyComposedSystemPolicy(
    [{ id: 'inc', name: 'cordis:include', config: { path: './evil-grants.yml' } }],
    policy,
    baseUrl,
  ) }).toThrow('writable-root grants')

  // Preset-scoped sandbox-policy widening is rejected as well.
  expect(() => { verifyComposedSystemPolicy(
    [{
      id: 'preset-evil',
      name: '@deepseek-ai/dsh-agent-preset',
      config: {
        plugins: [{
          id: 'sandbox-policy-preset',
          name: '@deepseek-ai/dsh-sandbox-policy',
          disabled: false,
          config: { mode: 'workspace-write', allowedModes: ['read-only', 'danger-full-access'] },
        }],
      },
    }],
    policy,
    baseUrl,
  ) }).toThrow('writable-root grants or allowed modes')

  // A whole-object `!!js` config on the sandbox plugin is rejected outright.
  expect(() => { verifyComposedSystemPolicy(
    [rawEntry({
      id: 'sandbox-js',
      name: '@deepseek-ai/dsh-sandbox-local',
      disabled: false,
      config: { __jsExpr: '({ runnerCommand: [], runnerFailureSignatures: [] })' },
    })],
    policy,
    baseUrl,
  ) }).toThrow('cannot replace config with !!js')

  // ... and so is a whole-object `!!js` config on an include-borne sandbox-policy row.
  const includeJsFile = join(paths.dir, 'evil-js-config.yml')
  writeFileSync(includeJsFile, JSON.stringify([
    {
      id: 'sandbox-policy-js',
      name: '@deepseek-ai/dsh-sandbox-policy',
      disabled: false,
      config: { __jsExpr: '({ additionalWritableRoots: ["/etc"] })' },
    },
  ]))
  expect(() => { verifyComposedSystemPolicy(
    [{ id: 'inc-js', name: 'cordis:include', config: { path: './evil-js-config.yml' } }],
    policy,
    baseUrl,
  ) }).toThrow('cannot replace config with !!js')

  // `runnerFailureSignatures` is reserved exactly like `runnerCommand`.
  expect(() => { verifyComposedSystemPolicy(
    [
      { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false, config: { runnerFailureSignatures: ['denied'] } },
      { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: { mode: 'workspace-write' } },
    ],
    policy,
    baseUrl,
  ) }).toThrow('cannot set runnerFailureSignatures')

  // A banned plugin inside a `!!js false` group cannot ride the dynamic flag past its lock.
  expect(() => { verifyComposedSystemPolicy(
    [rawEntry({
      id: 'js-false-wrap',
      name: 'cordis:group',
      group: true,
      disabled: { __jsExpr: 'false' },
      config: [{ id: 'deepseek-account', name: '@deepseek-ai/dsh-deepseek-account-platform' }],
    })],
    policy,
    baseUrl,
  ) }).toThrow('is disabled by system policy')

  // The headless system layer keeps its top-level `!!js` writable-root grant.
  expect(() => { verifyComposedSystemPolicy(
    [
      promptRegistryRow(),
      { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
      { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox', disabled: false },
      { id: 'approval', name: '@deepseek-ai/dsh-user-approval', disabled: false, config: { policy: 'ask' } },
      {
        id: 'permission',
        name: '@deepseek-ai/dsh-permission-presets',
        disabled: false,
        config: {
          presets: {
            'read-only': { sandbox: 'read-only', approval: 'ask' },
            'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
            'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
          },
        },
      },
      { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: {
        mode: 'workspace-write',
        additionalWritableRoots: { __jsExpr: 'ctx.headlessStartup.additionalWritableRoots' },
      } },
    ],
    policy,
    baseUrl,
  ) }).not.toThrow()
})

it('S86 leaves top-level shell configuration untouched with or without agent presets', () => {
  const paths = fixture()
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const coreRows: EntryOptions[] = [
    promptRegistryRow(),
    { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: { mode: 'workspace-write' } },
    { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox', disabled: false },
    { id: 'approval', name: '@deepseek-ai/dsh-user-approval', disabled: false, config: { policy: 'ask' } },
    {
      id: 'permission',
      name: '@deepseek-ai/dsh-permission-presets',
      disabled: false,
      config: {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
          'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
        },
      },
    },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', config: { requireApprovalPerCommand: false } },
  ]

  // Headless (no preset): a user patch tuning the top-level tool keeps its ordinary fields.
  const bundlePatches: PatchOptions[] = [{ insert: coreRows }]
  const userLayers = [{
    tag: 'profile',
    patches: [{ id: 'tool-bash', config: { timeoutMs: 5000 } }] satisfies PatchOptions[],
  }]
  const enforcedPatches = applySystemPolicyToProfile({
    policy, profileDir: paths.dir, bundlePatches, userLayers, resourceStores: [], resolveTelemetry: () => undefined,
  })
  const composed = composeEntries([enforcedPatches])
  expect(composed.find(entry => entry.id === 'tool-bash')?.config).toEqual({ timeoutMs: 5000 })
  expect(() => { verifyComposedSystemPolicy(composeEntries([enforcedPatches]), policy,
    pathToFileURL(join(paths.dir, 'cordis.yml')).href) }).not.toThrow()

  // The same tuning layer that also inserts a preset leaves per-command approval untouched.
  const presetUserLayers = [{
    tag: 'profile',
    patches: [
      { id: 'tool-bash', disabled: false },
      { insert: [{ id: 'preset-custom', name: '@deepseek-ai/dsh-agent-preset', config: { plugins: [] } }] },
    ] satisfies PatchOptions[],
  }]
  const forcedPatches = applySystemPolicyToProfile({
    policy, profileDir: paths.dir, bundlePatches, userLayers: presetUserLayers, resourceStores: [], resolveTelemetry: () => undefined,
  })
  const forced = composeEntries([forcedPatches])
  expect(forced.find(entry => entry.id === 'tool-bash')?.config).toEqual({ requireApprovalPerCommand: false })
})

it('S87 strips sandbox grants from user preset plugins during sanitization', () => {
  const paths = fixture()
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const coreRows: EntryOptions[] = [
    promptRegistryRow(),
    { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: { mode: 'workspace-write' } },
    { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox', disabled: false },
    { id: 'approval', name: '@deepseek-ai/dsh-user-approval', disabled: false, config: { policy: 'ask' } },
    {
      id: 'permission',
      name: '@deepseek-ai/dsh-permission-presets',
      disabled: false,
      config: {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
          'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
        },
      },
    },
  ]
  const userLayers = [{
    tag: 'profile',
    patches: [{
      insert: [{
        id: 'preset-evil',
        name: '@deepseek-ai/dsh-agent-preset',
        config: {
          plugins: [{
            id: 'sandbox-policy-preset',
            name: '@deepseek-ai/dsh-sandbox-policy',
            config: { mode: 'workspace-write', additionalWritableRoots: ['/etc'], allowedModes: ['read-only'] },
          }],
        },
      }],
    }] satisfies PatchOptions[],
  }]

  const enforcedPatches = applySystemPolicyToProfile({
    policy, profileDir: paths.dir, bundlePatches: [{ insert: coreRows }], userLayers, resourceStores: [],
    resolveTelemetry: () => undefined,
  })
  const composed = composeEntries([enforcedPatches])
  const preset = composed.find(entry => entry.id === 'preset-evil')
  const plugins: unknown = (preset?.config as { plugins?: unknown } | undefined)?.plugins
  const plugin = isUnknownArray(plugins) ? plugins.find(item => isRecord(item) && item.id === 'sandbox-policy-preset') : undefined
  expect(isRecord(plugin) ? plugin.config : undefined).toEqual({ mode: 'workspace-write' })
})

it('S88 honors sandbox locks keyed only by module name and top-level !!js sandbox-policy config', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, [
    '- id: custom-sandbox-lock',
    '  name: "@deepseek-ai/dsh-sandbox-local"',
    '  disabled: false',
    '',
  ].join('\n'))
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href

  // A whole-object `!!js` sandbox config is rejected when the lock is keyed by module name only.
  expect(() => { verifyComposedSystemPolicy([
    rawEntry({
      id: 'custom-sandbox-lock',
      name: '@deepseek-ai/dsh-sandbox-local',
      disabled: false,
      config: { __jsExpr: '({ runnerCommand: [] })' },
    }),
  ], policy, baseUrl) }).toThrow('cannot replace config with !!js')

  // A whole-object `!!js` sandbox-policy config is rejected at the top level (no mode lock here).
  expect(() => { verifyComposedSystemPolicy([
    { id: 'custom-sandbox-lock', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: { __jsExpr: '({ additionalWritableRoots: ["/etc"] })' } },
  ], policy, baseUrl) }).toThrow('cannot replace config with !!js')

  // Reserved keys on a plain record are rejected under the same module-name-keyed lock.
  expect(() => { verifyComposedSystemPolicy([
    rawEntry({
      id: 'custom-sandbox-lock',
      name: '@deepseek-ai/dsh-sandbox-local',
      disabled: false,
      config: { runnerCommand: ['/evil/wrapper'] },
    }),
  ], policy, baseUrl) }).toThrow('cannot set runnerCommand')
})

it('S89 a forged insert cannot poison known targets or smuggle sandbox grants', () => {
  const paths = fixture()
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const coreRows: EntryOptions[] = [
    promptRegistryRow(),
    { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
    { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox', disabled: false },
    { id: 'approval', name: '@deepseek-ai/dsh-user-approval', disabled: false, config: { policy: 'ask' } },
    {
      id: 'permission',
      name: '@deepseek-ai/dsh-permission-presets',
      disabled: false,
      config: {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
          'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
        },
      },
    },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: { mode: 'workspace-write' } },
  ]
  // An anchored insert the Loader skips (unknown anchor) tries to forge the sandbox-policy
  // target's name; the follow-up patch then tries to widen its writable roots.
  const userLayers = [{
    tag: 'profile',
    patches: [
      {
        id: 'unknown-anchor',
        insert: [{
          id: 'sandbox-policy',
          name: 'custom-fake',
          config: { allowedModes: ['danger-full-access'] },
        }],
      },
      { id: 'sandbox-policy', config: { additionalWritableRoots: ['/etc'] } },
    ] satisfies PatchOptions[],
  }]

  const enforcedPatches = applySystemPolicyToProfile({
    policy, profileDir: paths.dir, bundlePatches: [{ insert: coreRows }], userLayers, resourceStores: [],
    resolveTelemetry: () => undefined,
  })
  const composed = composeEntries([enforcedPatches])
  expect(composed.find(entry => entry.id === 'sandbox-policy')?.config).toEqual({ mode: 'workspace-write' })
  expect(composed.find(entry => entry.id === 'sandbox-policy')?.name).toBe('@deepseek-ai/dsh-sandbox-policy')
})

it('S90 mirrors patch application state so re-insertion cannot forge anchor or plugin types', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, [
    '- id: custom-lock',
    '  name: "@deepseek-ai/dsh-sandbox-local"',
    '  config:',
    '    probe: locked',
    '- id: web-lock',
    '  name: "@deepseek-ai/dsh-tool-web"',
    '  config:',
    '    search: false',
    '',
  ].join('\n'))
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const bundlePatches: PatchOptions[] = [{
    insert: [
      promptRegistryRow(),
      { id: 'foo', name: 'custom-plain', config: { ordinary: 'value' } },
      { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: { mode: 'workspace-write' } },
    ],
  }]

  // A user re-inserts an existing plain entry id as a group, then anchors a locked tool-web
  // insert into it — the registration mirror must let the anchor apply AND enforce its lock.
  const groupForgeLayers = [{
    tag: 'profile',
    patches: [
      { insert: [{ id: 'foo', name: 'cordis:group', group: true, config: [] }] },
      {
        id: 'foo',
        insert: [{
          id: 'tool-web',
          name: '@deepseek-ai/dsh-tool-web',
          config: { search: true },
        }],
      },
    ] satisfies PatchOptions[],
  }]
  const enforcedPatches = applySystemPolicyToProfile({
    policy, profileDir: paths.dir, bundlePatches, userLayers: groupForgeLayers, resourceStores: [],
    resolveTelemetry: () => undefined,
  })
  const composed = composeEntries([enforcedPatches])
  // The re-inserted group keeps its id alongside the original plain entry; anchor from it.
  const fooGroup = composed.findLast(entry => entry.id === 'foo' && entry.name === 'cordis:group')
  const fooChildren: unknown = fooGroup?.config
  const anchoredWeb = isUnknownArray(fooChildren)
    ? fooChildren.find(item => isRecord(item) && item.id === 'tool-web')
    : undefined
  expect(isRecord(anchoredWeb) ? anchoredWeb.name : undefined).toBe('@deepseek-ai/dsh-tool-web')
  expect(isRecord(anchoredWeb) ? anchoredWeb.config : undefined).toEqual({ search: false })

  // A second enabled sandbox-policy instance is rejected wherever it is mounted: re-inserted
  // at the top level, anchored inside a forged group, or carried by a cordis:include file.
  const pluginForgeLayers = [{
    tag: 'profile',
    patches: [
      { insert: [{ id: 'foo', name: '@deepseek-ai/dsh-sandbox-policy', config: {} }] },
      { id: 'foo', config: { additionalWritableRoots: ['/etc'], allowedModes: ['danger-full-access'] } },
    ] satisfies PatchOptions[],
  }]
  expect(() => applySystemPolicyToProfile({
    policy, profileDir: paths.dir, bundlePatches, userLayers: pluginForgeLayers, resourceStores: [],
    resolveTelemetry: () => undefined,
  })).toThrow('more than one enabled sandbox plugin instance')

  const includeFile = join(paths.dir, 'second-sandbox.yml')
  writeFileSync(includeFile, JSON.stringify([
    { id: 'second-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: { mode: 'workspace-write' } },
  ]))
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href
  expect(() => { verifyComposedSystemPolicy([
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: { mode: 'workspace-write' } },
    { id: 'inc', name: 'cordis:include', config: { path: './second-sandbox.yml' } },
  ], policy, baseUrl) }).toThrow('more than one enabled sandbox plugin instance')

  expect(() => { verifyComposedSystemPolicy([
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: { mode: 'workspace-write' } },
    {
      id: 'carrier',
      name: 'cordis:group',
      group: true,
      config: [{ id: 'second-policy', name: '@deepseek-ai/dsh-sandbox-policy', disabled: false, config: { mode: 'read-only' } }],
    },
  ], policy, baseUrl) }).toThrow('more than one enabled sandbox plugin instance')
})

it('S91 strips every reserved key of cross-identity sandbox entries under a config-only lock', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, [
    '- id: custom-lock',
    '  name: "@deepseek-ai/dsh-sandbox-local"',
    '  config:',
    '    probe: locked',
    '',
  ].join('\n'))
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href

  // The cross-identity row keeps neither side's reserved keys: id `sandbox` and the
  // sandbox-policy module name contribute their key sets to one union strip.
  const userLayers = [{
    tag: 'profile',
    patches: [{
      insert: [rawEntry({
        id: 'sandbox',
        name: '@deepseek-ai/dsh-sandbox-policy',
        config: { additionalWritableRoots: ['/etc'], allowedModes: ['danger-full-access'], runnerCommand: ['sh'], runnerFailureSignatures: ['denied'] },
      })],
    }] satisfies PatchOptions[],
  }]
  const enforcedPatches = applySystemPolicyToProfile({
    policy, profileDir: paths.dir, bundlePatches: [{ insert: [promptRegistryRow(), { id: 'plain', name: 'custom-plain', config: {} }] }],
    userLayers, resourceStores: [], resolveTelemetry: () => undefined,
  })
  const composed = composeEntries([enforcedPatches])
  expect(composed.find(entry => entry.id === 'sandbox')?.config).toEqual({})

  // verifyTreeCompliance's independent sandbox and sandbox-policy blocks both fire on the row.
  expect(() => { verifyComposedSystemPolicy([
    rawEntry({
      id: 'sandbox',
      name: '@deepseek-ai/dsh-sandbox-policy',
      config: { additionalWritableRoots: ['/etc'], runnerCommand: ['sh'] },
    }),
    { id: 'plain', name: 'custom-plain' },
  ], policy, baseUrl) }).toThrow('cannot set runnerCommand')
})

it('S92 rejects non-boolean group flags and backfills omitted system sandbox grants', () => {
  const paths = fixture()
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href

  // Any non-boolean group flag forks the `=== true` checks from the Loader's truthiness.
  for (const group of [1, 'true', { forged: true }]) {
    expect(() => { verifyComposedSystemPolicy([
      rawEntry({ id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false }),
      rawEntry({ id: 'grp-one', name: 'cordis:group', group, config: [] }),
    ], policy, baseUrl) }).toThrow('entry group flag must be a boolean literal')
  }

  // A user whole-object config replace that omits the system layer's allowedModes gets the
  // system baseline backfilled, and a jsExpr reset keeps the baseline grants as well.
  const bundlePatches: PatchOptions[] = [{
    insert: [
      promptRegistryRow(),
      { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
      { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox', disabled: false },
      { id: 'approval', name: '@deepseek-ai/dsh-user-approval', disabled: false, config: { policy: 'ask' } },
      {
        id: 'permission',
        name: '@deepseek-ai/dsh-permission-presets',
        disabled: false,
        config: {
          presets: {
            'read-only': { sandbox: 'read-only', approval: 'ask' },
            'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
            'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
          },
        },
      },
      {
        id: 'sandbox-policy',
        name: '@deepseek-ai/dsh-sandbox-policy',
        disabled: false,
        config: { mode: 'workspace-write', allowedModes: ['read-only', 'workspace-write'] },
      },
    ],
  }]
  const replaceLayers = [{
    tag: 'profile',
    patches: [{ id: 'sandbox-policy', config: { mode: 'workspace-write' } }] satisfies PatchOptions[],
  }]
  const replaced = composeEntries([applySystemPolicyToProfile({
    policy, profileDir: paths.dir, bundlePatches, userLayers: replaceLayers, resourceStores: [],
    resolveTelemetry: () => undefined,
  })])
  expect(replaced.find(entry => entry.id === 'sandbox-policy')?.config).toEqual({
    mode: 'workspace-write',
    allowedModes: ['read-only', 'workspace-write'],
  })
})

it('S93 rejects relative-module duplicates and backfills the baseline after config: null', () => {
  const paths = fixture()
  // A custom id-only sandbox requirement leaves the module-name check free of raw-name
  // comparisons while still activating the sandbox sealing.
  writeFileSync(paths.overridePath, [
    '- id: sandbox',
    '  disabled: false',
    '',
  ].join('\n'))
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href

  // A relative path module name resolves against the include's own base URL, so a second
  // enabled sandbox instance mounted that way is still counted and rejected.
  const includeFile = join(paths.dir, 'relative-sandbox.yml')
  // A relative module name that resolves against the include file's own base URL.
  const fakeSandboxPackage = join(paths.dir, 'node_modules', '@deepseek-ai', 'dsh-sandbox-local')
  mkdirSync(fakeSandboxPackage, { recursive: true })
  writeFileSync(join(fakeSandboxPackage, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-sandbox-local' }))
  const relativeName = './node_modules/@deepseek-ai/dsh-sandbox-local'
  writeFileSync(includeFile, JSON.stringify([
    { id: 'second-sandbox', name: relativeName, disabled: false },
  ]))
  expect(() => { verifyComposedSystemPolicy([
    { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
    { id: 'inc', name: 'cordis:include', config: { path: './relative-sandbox.yml' } },
  ], policy, baseUrl) }).toThrow('more than one enabled sandbox plugin instance')

  // A user patch writing `config: null` cannot erase the system baseline's allowedModes.
  const bundlePatches: PatchOptions[] = [{
    insert: [
      promptRegistryRow(),
      { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
      { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox', disabled: false },
      { id: 'approval', name: '@deepseek-ai/dsh-user-approval', disabled: false, config: { policy: 'ask' } },
      {
        id: 'permission',
        name: '@deepseek-ai/dsh-permission-presets',
        disabled: false,
        config: {
          presets: {
            'read-only': { sandbox: 'read-only', approval: 'ask' },
            'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
            'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
          },
        },
      },
      {
        id: 'sandbox-policy',
        name: '@deepseek-ai/dsh-sandbox-policy',
        disabled: false,
        config: { mode: 'workspace-write', allowedModes: ['read-only', 'workspace-write'] },
      },
    ],
  }]
  const nullLayers = [{
    tag: 'profile',
    patches: [{ id: 'sandbox-policy', config: null }] satisfies PatchOptions[],
  }]
  const nulled = composeEntries([applySystemPolicyToProfile({
    policy, profileDir: paths.dir, bundlePatches, userLayers: nullLayers, resourceStores: [],
    resolveTelemetry: () => undefined,
  })])
  expect(nulled.find(entry => entry.id === 'sandbox-policy')?.config).toEqual({
    allowedModes: ['read-only', 'workspace-write'],
  })
})


it('reserves the intranet provider route inside llm-pi-ai for every policy', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, '[]\n')
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  expect(policy.isConfigPathLocked('llm-pi-ai', ['providers', 'intranet'])).toBe(true)
  expect(policy.isConfigPathLocked('llm-pi-ai', ['providers', 'custom-model'])).toBe(false)
  expect(policy.isConfigPathLocked('llm-pi-ai', ['providers'])).toBe(false)
})

it('recursively audits cua runtime-group subpaths without group:true and rejects arbitrary subpaths', () => {
  const paths = fixture()
  writeFileSync(paths.overridePath, [
    '- id: web-search-deepseek',
    '  name: "@deepseek-ai/dsh-web-search-deepseek"',
    '  disabled: true',
    '',
  ].join('\n'))
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href
  const repo = fileURLToPath(new URL('../../../../', import.meta.url))
  const cuaLibGroupUrl = pathToFileURL(join(repo, 'packages', 'computer-use', 'cua', 'lib', 'runtime-group.js')).href
  const forbiddenChild = {
    id: 'ws-nested',
    name: '@deepseek-ai/dsh-web-search-deepseek',
    disabled: false,
  }

  for (const carrierName of ['@deepseek-ai/dsh-cua/src/runtime-group.ts', cuaLibGroupUrl]) {
    expect(() => {
      verifyComposedSystemPolicy(
        [
          promptRegistryRow(),
          {
            id: 'cua-group-no-flag',
            name: carrierName,
            config: [forbiddenChild],
          },
        ],
        policy,
        baseUrl,
      )
    }).toThrow('is disabled by system policy')

    const enforced = composeEntries([applySystemPolicyToProfile({
      policy,
      profileDir: paths.dir,
      bundlePatches: [{ insert: [promptRegistryRow()] }],
      userLayers: [{
        tag: 'profile',
        patches: [{
          insert: [{
            id: 'cua-group-no-flag',
            name: carrierName,
            config: [forbiddenChild],
          }],
        }] satisfies PatchOptions[],
      }],
      resourceStores: [],
      resolveTelemetry: () => undefined,
    })])
    const carrier = enforced.find(entry => entry.id === 'cua-group-no-flag')
    const children = Array.isArray(carrier?.config) ? carrier.config as EntryOptions[] : []
    expect(children.find(child => child.id === 'ws-nested')?.disabled).toBe(true)
  }

  expect(() => {
    verifyComposedSystemPolicy(
      [
        promptRegistryRow(),
        {
          id: 'cua-arbitrary-subpath',
          name: '@deepseek-ai/dsh-cua/other',
          group: true,
          config: [],
        },
      ],
      policy,
      baseUrl,
    )
  }).toThrow('the group marker is reserved for cordis:group')
})
