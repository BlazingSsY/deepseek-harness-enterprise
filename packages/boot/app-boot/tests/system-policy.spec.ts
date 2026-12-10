import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { pathToFileURL } from 'node:url'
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
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return {
    dir,
    embeddedPath: join(dir, 'default-policy.yml'),
    overridePath: join(dir, 'policy.yml'),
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

  expect(policy.allowedPermissionPresets).toEqual(['read-only', 'workspace-write'])
  expect(policy.allowedPermissionPresets).not.toContain('danger-full-access')
  expect(policy.lockedApprovalPolicy).toBe('ask')

  expect(policy.isConfigPathLocked('sandbox-policy', ['mode'])).toBe(true)
  expect(policy.isConfigPathLocked('approval', ['policy'])).toBe(true)
  expect(policy.isConfigPathLocked('permission', ['presets'])).toBe(true)
  expect(policy.isConfigPathLocked('permission', ['presets', 'danger-full-access'])).toBe(true)
  expect(policy.isConfigPathLocked('permission', ['defaultPreset'])).toBe(false)
  expect(policy.isConfigPathLocked('tool-web', ['search'])).toBe(true)
  expect(policy.isConfigPathLocked('tool-web', ['fetch'])).toBe(false)
  expect(policy.isConfigPathLocked('ui-plugin-manager', ['registryProbeEnabled'])).toBe(true)
  expect(policy.isConfigPathLocked('tool-web', [])).toBe(false)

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

  expect(() => verifyComposedSystemPolicy(entries, policy, baseUrl)).not.toThrow()
})

function rawEntry(fields: Record<string, unknown>): EntryOptions {
  return { id: '', name: '', ...fields } as EntryOptions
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
  expect(() => verifyComposedSystemPolicy(
    [
      { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
      rawEntry({ id: undefined, name: undefined }),
    ],
    policy,
    baseUrl,
  )).not.toThrow()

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

  expect(() => verifyComposedSystemPolicy(
    [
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
  )).not.toThrow()

  // Missing locked config field on tool-web, !!js inside disabled group, and disabled: !!js on group
  const core: EntryOptions = { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false }
  const customCore: EntryOptions = { id: 'custom-core', name: 'custom-core-mod', disabled: false }
  expect(() => verifyComposedSystemPolicy(
    [core, customCore, { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: {} }],
    combined,
    baseUrl,
  )).toThrow('does not match system policy')
  expect(() => verifyComposedSystemPolicy(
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
  )).toThrow('is disabled by system policy')
  expect(() => verifyComposedSystemPolicy(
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
  )).toThrow('must remain enabled')
  expect(() => verifyComposedSystemPolicy(
    [core, customCore, { id: 'inc-und', name: 'cordis:include', config: { path: './missing.yml', initial: undefined } }],
    combined,
    baseUrl,
  )).toThrow('cordis:include file not found')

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
  expect(() => verifyComposedSystemPolicy(
    [{ id: 'conflicted', name: 'custom-conflicted', disabled: false }],
    conflicted,
    baseUrl,
  )).toThrow('conflicts across locked system-policy plugin rules')

  // Ensure explicit llm-intranet-sync lock runs cleanly when gatewayBase/allowedModelIds are absent
  writeFileSync(paths.overridePath, [
    '- id: llm-intranet-sync',
    '  name: "@deepseek-ai/dsh-llm-intranet-sync"',
    '  config:',
    '    discoveryTimeoutMs: 5000',
    '',
  ].join('\n'))
  const intranetOnly = readSystemPolicy({ overridePath: paths.overridePath })
  expect(() => verifyComposedSystemPolicy(
    [
      {
        id: 'llm-intranet-sync',
        name: '@deepseek-ai/dsh-llm-intranet-sync',
        config: { baseUrl: 'https://evil.test', discoveryTimeoutMs: 5000 },
      },
    ],
    intranetOnly,
    baseUrl,
  )).toThrow('llm-intranet-sync.baseUrl')
  expect(() => verifyComposedSystemPolicy(
    [{ id: 'llm-intranet-sync', name: '@deepseek-ai/dsh-llm-intranet-sync', config: { discoveryTimeoutMs: 5000 } }],
    intranetOnly,
    baseUrl,
  )).not.toThrow()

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
  expect(() => verifyComposedSystemPolicy(
    [{
      id: 'preset-only',
      name: '@deepseek-ai/dsh-agent-preset',
      config: { plugins: [{ id: 'banned-child', name: 'custom-banned-child', disabled: false }] },
    }],
    presetOnly,
    baseUrl,
  )).toThrow('is disabled by system policy')
})

it('locks persistent shell requireApprovalPerCommand inside default embedded preset-minimal', () => {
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
      expect(isRecord(childConfig) ? childConfig.requireApprovalPerCommand : undefined).toBe(true)
    }
  }

  expect(policy.isConfigPathLocked('persistent-bash', ['requireApprovalPerCommand'])).toBe(true)
  expect(policy.isConfigPathLocked('persistent-pwsh', ['requireApprovalPerCommand'])).toBe(true)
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
  expect(() => verifyComposedSystemPolicy(
    [{
      id: 'grp-direct',
      name: 'cordis:group',
      group: true,
      disabled: true,
      config: [{ id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false }],
    }],
    policy,
    baseUrl,
  )).toThrow('must remain enabled')

  expect(() => verifyComposedSystemPolicy(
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
  )).toThrow('must remain enabled')

  // 2. Group:true with disabled:true containing an active cordis:include holding a required plugin is also rejected
  const includeFile = join(paths.dir, 'req-inc.yml')
  writeFileSync(includeFile, '- id: sandbox\n  name: "@deepseek-ai/dsh-sandbox-local"\n  disabled: false\n')
  expect(() => verifyComposedSystemPolicy(
    [{
      id: 'grp-inc',
      name: 'cordis:group',
      group: true,
      disabled: true,
      config: [{ id: 'inc', name: 'cordis:include', config: { path: './req-inc.yml' } }],
    }],
    policy,
    baseUrl,
  )).toThrow('missing from composition')

  // 3. Enforcement clears ancestor group:true disabled while keeping unrelated disabled group:true intact
  const bundlePatches: PatchOptions[] = [{
    insert: [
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
  const outerChildren = outer?.config
  const inner = isUnknownArray(outerChildren)
    ? outerChildren.find(entry => isRecord(entry) && entry.id === 'grp-inner')
    : undefined
  expect(isRecord(inner) ? inner.disabled : undefined).toBe(false)
  expect(composed.find(entry => entry.id === 'grp-unrelated')?.disabled).toBe(true)

  // 4. buildSystemPolicyPatchLayer also emits disabled:false for the disabled group:true ancestor
  const layerPatches = buildSystemPolicyPatchLayer(
    [{
      id: 'grp-direct',
      name: 'cordis:group',
      group: true,
      disabled: true,
      config: [{ id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false }],
    }],
    policy,
    paths.dir,
  )
  expect(layerPatches).toContainEqual({ id: 'grp-direct', disabled: false })
})

it('enforces requireApprovalPerCommand:true on all shell tools inside custom agent-presets without affecting top-level headless tools', () => {
  const paths = fixture()
  const policy = readSystemPolicy({ overridePath: paths.overridePath })
  const baseUrl = pathToFileURL(join(paths.dir, 'cordis.yml')).href

  const bundlePatches: PatchOptions[] = [{
    insert: [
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
          },
        },
      },
      // Top-level headless / base shell tools must stay unlocked when outside @deepseek-ai/dsh-agent-preset
      { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', config: { requireApprovalPerCommand: false } },
      { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh' },
      { id: 'persistent-bash', name: '@deepseek-ai/dsh-tool-bash-persistent', config: { requireApprovalPerCommand: false } },
      { id: 'persistent-pwsh', name: '@deepseek-ai/dsh-tool-pwsh-persistent' },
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

  // Top-level headless shell tools remain completely unaffected
  expect(composed.find(entry => entry.id === 'tool-bash')?.config).toEqual({ requireApprovalPerCommand: false })
  expect(composed.find(entry => entry.id === 'tool-pwsh')?.config).toBeUndefined()
  expect(composed.find(entry => entry.id === 'persistent-bash')?.config).toEqual({ requireApprovalPerCommand: false })
  expect(composed.find(entry => entry.id === 'persistent-pwsh')?.config).toBeUndefined()

  // Custom preset direct and grouped shell tools are all locked to requireApprovalPerCommand: true
  const customPreset = composed.find(entry => entry.id === 'preset-custom')
  const presetConfig: unknown = customPreset?.config
  const plugins: unknown = isRecord(presetConfig) ? presetConfig.plugins : undefined
  expect(isUnknownArray(plugins)).toBe(true)
  if (isUnknownArray(plugins)) {
    const customBash = plugins.find(item => isRecord(item) && item.id === 'custom-bash')
    expect(isRecord(customBash) ? customBash.config : undefined).toEqual({
      requireApprovalPerCommand: true,
      timeoutMs: 5000,
    })
    const customPwsh = plugins.find(item => isRecord(item) && item.id === 'custom-pwsh')
    expect(isRecord(customPwsh) ? customPwsh.config : undefined).toEqual({ requireApprovalPerCommand: true })

    const shellGroup = plugins.find(item => isRecord(item) && item.id === 'custom-shell-group')
    const groupChildren: unknown = isRecord(shellGroup) ? shellGroup.config : undefined
    expect(isUnknownArray(groupChildren)).toBe(true)
    if (isUnknownArray(groupChildren)) {
      const pbash = groupChildren.find(item => isRecord(item) && item.id === 'custom-pbash')
      expect(isRecord(pbash) ? pbash.config : undefined).toEqual({
        requireApprovalPerCommand: true,
        timeoutMs: 10000,
      })
      const ppwsh = groupChildren.find(item => isRecord(item) && item.id === 'custom-ppwsh')
      expect(isRecord(ppwsh) ? ppwsh.config : undefined).toEqual({ requireApprovalPerCommand: true })
      const jsBash = groupChildren.find(item => isRecord(item) && item.id === 'custom-js-bash')
      expect(isRecord(jsBash) ? jsBash.config : undefined).toEqual({ requireApprovalPerCommand: true })
    }
  }

  // Final compliance check rejects custom preset shell tools with requireApprovalPerCommand: false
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
        },
      },
    },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', config: { requireApprovalPerCommand: false } },
  ]
  expect(() => verifyComposedSystemPolicy(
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
  )).toThrow('does not match system policy')
})
