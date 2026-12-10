/**
 * Unit tests for `verifyDefaultProductIsolation` shipped composition removal checks (app-boot-T58, T59, T60).
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { writeFixtureFile as write } from '../fixture-file.ts'
import { FORBIDDEN_SHIPPED_PLUGINS, verifyDefaultProductIsolation } from '../verify-default-product-isolation.ts'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const TOOL_WEB = '@deepseek-ai/dsh-tool-web'
const BASE_BUNDLE = '@deepseek-ai/dsh-base'
const WEB_APP_BUNDLE = '@deepseek-ai/dsh-web-app'
const HEADLESS_BUNDLE = '@deepseek-ai/dsh-headless'
const ACP_APP_BUNDLE = '@deepseek-ai/dsh-acp-app'
const SDK_APP_BUNDLE = '@deepseek-ai/dsh-sdk-app'
const DEEPSEEK_ACCOUNT_PLUGIN = '@deepseek-ai/dsh-deepseek-account-platform'
const DEEPSEEK_API_KEY_LLM = '@deepseek-ai/dsh-llm-deepseek-api-key'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function pkg(
  root: string,
  directory: string,
  name: string,
  fields: Record<string, unknown> = {},
): void {
  write(root, `${directory}/package.json`, { name, ...fields })
  write(root, `${directory}/src/index.ts`, 'export {}\n')
}

function presetPatch(presetName: string, order: number, search: boolean | 'omit' = false): string {
  const toolWebConfig = search === 'omit'
    ? '              fetch: true\n'
    : `              fetch: true\n              search: ${String(search)}\n`
  return [
    '- insert:',
    `    - id: preset-${presetName}`,
    "      name: '@deepseek-ai/dsh-agent-preset'",
    '      config:',
    `        id: ${presetName}`,
    `        order: ${String(order)}`,
    '        plugins:',
    '          - id: tool-web',
    `            name: '${TOOL_WEB}'`,
    '            config:',
    toolWebConfig.trimEnd(),
    '',
  ].join('\n')
}

function createCleanFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-product-isolation-'))
  roots.push(root)

  pkg(root, 'apps/cli', '@deepseek-ai/dsh')
  write(root, 'apps/cli/src/bin.ts', 'export {}\n')
  pkg(root, 'apps/web', '@deepseek-ai/dsh-web-frontend')
  write(root, 'apps/web/index.html', '<script type="module">export {}</script>\n')
  pkg(root, 'python/sdk-runtime', '@deepseek-ai/dsh-sdk-runtime')

  pkg(root, 'packages/preset/agent-preset', '@deepseek-ai/dsh-agent-preset')
  pkg(root, 'packages/web/tool-web', TOOL_WEB)
  for (const forbiddenPlugin of FORBIDDEN_SHIPPED_PLUGINS) {
    const slug = forbiddenPlugin.replace(/^@deepseek-ai\/dsh-/, '')
    pkg(root, `packages/fixture/${slug}`, forbiddenPlugin)
  }

  pkg(root, 'packages/bundle/base', BASE_BUNDLE, {
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  write(root, 'packages/bundle/base/cordis.patch.yml', [
    '- insert:',
    '    - id: tool-web',
    `      name: '${TOOL_WEB}'`,
    '      config:',
    '        fetch: true',
    '        search: false',
    '',
  ].join('\n'))

  pkg(root, 'packages/bundle/web-app', WEB_APP_BUNDLE, {
    dsh: {
      bundle: {
        patch: [
          './cordis.patch.yml',
          './presets/standard.patch.yml',
          './presets/ptc.patch.yml',
          './presets/cordis.patch.yml',
        ],
      },
    },
  })
  write(root, 'packages/bundle/web-app/cordis.patch.yml', [
    '- id: tool-web',
    '  disabled: true',
    '',
  ].join('\n'))
  write(root, 'packages/bundle/web-app/presets/standard.patch.yml', presetPatch('standard', 1, false))
  write(root, 'packages/bundle/web-app/presets/ptc.patch.yml', presetPatch('ptc', 2, false))
  write(root, 'packages/bundle/web-app/presets/cordis.patch.yml', presetPatch('cordis', 3, false))

  pkg(root, 'packages/bundle/headless', HEADLESS_BUNDLE, {
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  write(root, 'packages/bundle/headless/cordis.patch.yml', '[]\n')

  pkg(root, 'packages/bundle/acp-app', ACP_APP_BUNDLE, {
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  write(root, 'packages/bundle/acp-app/cordis.patch.yml', [
    '- insert:',
    '    - id: llm-deepseek',
    `      name: '${DEEPSEEK_API_KEY_LLM}'`,
    '',
  ].join('\n'))

  pkg(root, 'packages/bundle/sdk-app', SDK_APP_BUNDLE, {
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  write(root, 'packages/bundle/sdk-app/cordis.patch.yml', [
    '- insert:',
    '    - id: llm-deepseek',
    `      name: '${DEEPSEEK_API_KEY_LLM}'`,
    '',
  ].join('\n'))

  write(root, 'packages/util/official-bundles/src/bundles.ts', [
    'export const PROFILE_TEMPLATES = {',
    `  acp: { bundles: ['${BASE_BUNDLE}', '${ACP_APP_BUNDLE}'] },`,
    `  web: { bundles: ['${BASE_BUNDLE}', '${WEB_APP_BUNDLE}'] },`,
    `  headless: { bundles: ['${BASE_BUNDLE}', '${HEADLESS_BUNDLE}'] },`,
    `  sdk: { bundles: ['${BASE_BUNDLE}', '${SDK_APP_BUNDLE}'] },`,
    '}',
    `export const DEFAULT_PROFILE_BUNDLES = ['${BASE_BUNDLE}']`,
    'export const OPTIONAL_BUNDLES = []',
    '',
  ].join('\n'))

  return root
}

describe('verifyDefaultProductIsolation shipped composition checks', () => {
  it('app-boot-T58: passes on the clean repository shipped compositions and clean fixture', () => {
    const repoResult = verifyDefaultProductIsolation(REPO_ROOT)
    expect(repoResult.failures).toEqual([])
    expect(repoResult.packageCount).toBeGreaterThan(0)
    expect(repoResult.webPluginCount).toBeGreaterThan(0)

    const fixtureRoot = createCleanFixture()
    expect(verifyDefaultProductIsolation(fixtureRoot).failures).toEqual([])
  }, 30_000)

  it('app-boot-T59: fails and identifies web profile when deepseek-account is added back to web', () => {
    const root = createCleanFixture()
    write(root, 'packages/bundle/web-app/cordis.patch.yml', [
      '- id: tool-web',
      '  disabled: true',
      '- insert:',
      '    - id: deepseek-account',
      `      name: '${DEEPSEEK_ACCOUNT_PLUGIN}'`,
      '',
    ].join('\n'))

    const result = verifyDefaultProductIsolation(root)
    expect(result.failures).toHaveLength(1)
    expect(result.failures[0]).toContain('web')
    expect(result.failures[0]).toContain(WEB_APP_BUNDLE)
    expect(result.failures[0]).toContain(DEEPSEEK_ACCOUNT_PLUGIN)
    expect(result.failures[0]).toContain('deepseek-account')
  })

  it('app-boot-T59: fails when a forbidden plugin is added to headless or re-enabled over base', () => {
    const root = createCleanFixture()
    write(root, 'packages/bundle/base/cordis.patch.yml', [
      '- insert:',
      '    - id: tool-web',
      `      name: '${TOOL_WEB}'`,
      '      config:',
      '        fetch: true',
      '        search: false',
      '    - id: deepseek-account',
      `      name: '${DEEPSEEK_ACCOUNT_PLUGIN}'`,
      '      disabled: true',
      '',
    ].join('\n'))
    expect(verifyDefaultProductIsolation(root).failures).toEqual([])

    write(root, 'packages/bundle/headless/cordis.patch.yml', [
      '- id: deepseek-account',
      '  disabled: false',
      '',
    ].join('\n'))

    const result = verifyDefaultProductIsolation(root)
    expect(result.failures).toHaveLength(1)
    expect(result.failures[0]).toContain('headless')
    expect(result.failures[0]).toContain(HEADLESS_BUNDLE)
    expect(result.failures[0]).toContain(DEEPSEEK_ACCOUNT_PLUGIN)
    expect(result.failures[0]).toContain('deepseek-account')
  })

  it.each([
    ['standard', '@deepseek-ai/dsh-web-search-exa', 'web-search-exa'],
    ['ptc', '@deepseek-ai/dsh-web-search-perplexity', 'web-search-perplexity'],
    ['cordis', '@deepseek-ai/dsh-session-log-deepseek', 'session-log-deepseek'],
  ])('app-boot-T59: fails when %s web preset enables forbidden plugin %s', (presetName, pluginName, rowId) => {
    const root = createCleanFixture()
    write(root, `packages/bundle/web-app/presets/${presetName}.patch.yml`, [
      '- insert:',
      `    - id: preset-${presetName}`,
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      `        id: ${presetName}`,
      '        order: 1',
      '        plugins:',
      '          - id: tool-web',
      `            name: '${TOOL_WEB}'`,
      '            config:',
      '              fetch: true',
      '              search: false',
      `          - id: ${rowId}`,
      `            name: '${pluginName}'`,
      '',
    ].join('\n'))

    const result = verifyDefaultProductIsolation(root)
    expect(result.failures).toHaveLength(1)
    expect(result.failures[0]).toContain('web')
    expect(result.failures[0]).toContain(`preset "${presetName}"`)
    expect(result.failures[0]).toContain(pluginName)
    expect(result.failures[0]).toContain(rowId)
  })

  it.each([...FORBIDDEN_SHIPPED_PLUGINS])(
    'app-boot-T59: blocks every FORBIDDEN_SHIPPED_PLUGINS member (%s) in shipped headless profile',
    (forbiddenPlugin) => {
      const root = createCleanFixture()
      const slug = forbiddenPlugin.replace(/^@deepseek-ai\/dsh-/, '')
      write(root, 'packages/bundle/headless/cordis.patch.yml', [
        '- insert:',
        `    - id: injected-${slug}`,
        `      name: '${forbiddenPlugin}'`,
        '',
      ].join('\n'))

      const result = verifyDefaultProductIsolation(root)
      expect(result.failures.some(
        failure => failure.includes('headless') && failure.includes(forbiddenPlugin) && failure.includes(`injected-${slug}`),
      )).toBe(true)
    },
  )

  it('app-boot-T59: fails when tool-web.config.search is not false in headless or web presets', () => {
    const baseRoot = createCleanFixture()
    write(baseRoot, 'packages/bundle/base/cordis.patch.yml', [
      '- insert:',
      '    - id: tool-web',
      `      name: '${TOOL_WEB}'`,
      '      config:',
      '        fetch: true',
      '        search: true',
      '',
    ].join('\n'))

    const baseResult = verifyDefaultProductIsolation(baseRoot)
    expect(baseResult.failures).toHaveLength(1)
    expect(baseResult.failures[0]).toContain('headless')
    expect(baseResult.failures[0]).toContain(BASE_BUNDLE)
    expect(baseResult.failures[0]).toContain(TOOL_WEB)
    expect(baseResult.failures[0]).toContain('tool-web')

    const headlessOverrideRoot = createCleanFixture()
    write(headlessOverrideRoot, 'packages/bundle/headless/cordis.patch.yml', [
      '- id: tool-web',
      '  config:',
      '    fetch: true',
      '',
    ].join('\n'))

    const headlessOverrideResult = verifyDefaultProductIsolation(headlessOverrideRoot)
    expect(headlessOverrideResult.failures).toHaveLength(1)
    expect(headlessOverrideResult.failures[0]).toContain('headless')
    expect(headlessOverrideResult.failures[0]).toContain(HEADLESS_BUNDLE)
    expect(headlessOverrideResult.failures[0]).toContain(TOOL_WEB)
    expect(headlessOverrideResult.failures[0]).toContain('tool-web')

    for (const [presetName, mode] of [['standard', true], ['ptc', 'omit'], ['cordis', true]] as const) {
      const presetRoot = createCleanFixture()
      write(presetRoot, `packages/bundle/web-app/presets/${presetName}.patch.yml`, presetPatch(presetName, 1, mode))
      const presetResult = verifyDefaultProductIsolation(presetRoot)
      expect(presetResult.failures).toHaveLength(1)
      expect(presetResult.failures[0]).toContain('web')
      expect(presetResult.failures[0]).toContain(`preset "${presetName}"`)
      expect(presetResult.failures[0]).toContain(TOOL_WEB)
      expect(presetResult.failures[0]).toContain('tool-web')
    }
  })

  it('app-boot-T59: rejects !!js expression on tool-web.config.search, anonymous rows, and nested groups', () => {
    const root = createCleanFixture()
    write(root, 'packages/bundle/web-app/presets/standard.patch.yml', [
      '- insert:',
      '    - id: preset-standard',
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      '        id: standard',
      '        order: 1',
      '        plugins:',
      '          - id: web-group',
      '            name: cordis:group',
      '            group: true',
      '            config:',
      '              - id: tool-web',
      `                name: '${TOOL_WEB}'`,
      '                config:',
      '                  search: !!js "false"',
      "              - name: '@deepseek-ai/dsh-message-feedback'",
      '',
    ].join('\n'))

    const result = verifyDefaultProductIsolation(root)
    expect(result.failures).toHaveLength(2)
    expect(result.failures.some(f => f.includes('web') && f.includes('preset "standard"') && f.includes(TOOL_WEB))).toBe(true)
    expect(result.failures.some(
      f => f.includes('web') && f.includes('preset "standard"') && f.includes('@deepseek-ai/dsh-message-feedback'),
    )).toBe(true)
  })

  it('app-boot-T60: does not false-positive on non-shipped profiles (acp/sdk), test fixtures, or disabled entries', () => {
    const root = createCleanFixture()

    // Non-shipped acp and sdk profiles carry official/search plugins and unrestricted tool-web.
    write(root, 'packages/bundle/acp-app/cordis.patch.yml', [
      '- insert:',
      '    - id: llm-deepseek',
      `      name: '${DEEPSEEK_API_KEY_LLM}'`,
      '    - id: deepseek-account',
      `      name: '${DEEPSEEK_ACCOUNT_PLUGIN}'`,
      '    - id: web-search-exa',
      "      name: '@deepseek-ai/dsh-web-search-exa'",
      '    - id: session-log-deepseek',
      "      name: '@deepseek-ai/dsh-session-log-deepseek'",
      '    - id: message-feedback',
      "      name: '@deepseek-ai/dsh-message-feedback'",
      '    - id: otel',
      "      name: '@deepseek-ai/dsh-otel'",
      '- id: tool-web',
      '  config:',
      '    fetch: true',
      '    search: true',
      '',
    ].join('\n'))
    write(root, 'packages/bundle/sdk-app/cordis.patch.yml', [
      '- insert:',
      '    - id: llm-deepseek',
      `      name: '${DEEPSEEK_API_KEY_LLM}'`,
      '    - id: web-search-perplexity',
      "      name: '@deepseek-ai/dsh-web-search-perplexity'",
      '- id: tool-web',
      '  config:',
      '    search: true',
      '',
    ].join('\n'))

    // Test fixtures containing removed and experimental plugins remain untouched by the shipped gate.
    write(root, 'packages/bundle/web-app/tests/fixtures/shipped-fixture.cordis.yml', [
      '- insert:',
      '    - id: deepseek-account',
      `      name: '${DEEPSEEK_ACCOUNT_PLUGIN}'`,
      '    - id: auto-review',
      "      name: '@deepseek-ai/dsh-experimental-auto-review'",
      '    - id: tool-web',
      `      name: '${TOOL_WEB}'`,
      '      config:',
      '        search: true',
      '',
    ].join('\n'))
    write(root, 'apps/cli/tests/fixtures/test-profile.cordis.yml', [
      '- insert:',
      '    - id: deepseek-account',
      `      name: '${DEEPSEEK_ACCOUNT_PLUGIN}'`,
      '',
    ].join('\n'))

    // Disabled groups inside shipped compositions do not activate forbidden rows.
    write(root, 'packages/bundle/headless/cordis.patch.yml', [
      '- insert:',
      '    - id: disabled-group',
      '      name: cordis:group',
      '      group: true',
      '      disabled: true',
      '      config:',
      '        - id: web-search-exa',
      "          name: '@deepseek-ai/dsh-web-search-exa'",
      '        - id: tool-web',
      `          name: '${TOOL_WEB}'`,
      '          config:',
      '            search: true',
      '',
    ].join('\n'))

    expect(verifyDefaultProductIsolation(root).failures).toEqual([])
  })
})
