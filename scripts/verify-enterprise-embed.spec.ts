/** Exercise the enterprise publication gate against disposable Git indexes and checkouts. */
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'

const tsx = createRequire(import.meta.url).resolve('tsx/cli')
const script = fileURLToPath(new URL('./verify-enterprise-embed.ts', import.meta.url))
const placeholder = '<REDACTED>'
const testKey = ['invalid', 's61', 'test', 'value'].join('_')
const testAddress = 'https://' + ['s61-delivery-test', 'invalid'].join('.')
const workflowPath = '.github/workflows/kylin-package.yml'

function fixture(nested = true) {
  const root = mkdtempSync(join(tmpdir(), 's61-git-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5 }) })
  const edition = nested ? join(root, 'enterprise') : root
  mkdirSync(edition, { recursive: true })
  const gitConfig = join(root, '.gitconfig-fixture')
  writeFileSync(gitConfig, '')
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
    TMPDIR: tmpdir(), TEMP: tmpdir(), TMP: tmpdir(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitConfig,
    GIT_TERMINAL_PROMPT: '0' }
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { env, encoding: 'utf8', windowsHide: true })
  git('init', '--quiet')
  git('config', 'core.autocrlf', 'false')
  copyFileSync(new URL('../.gitignore', import.meta.url), join(edition, '.gitignore'))
  git('add', '--', '.')
  function put(path: string, value: string) {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, value)
  }
  const run = (cwd = edition) => {
    const child = spawnSync(process.execPath, [tsx, script], { cwd, env, encoding: 'utf8', timeout: 20_000, windowsHide: true })
    expect(child.error).toBeUndefined()
    const text = child.stdout + child.stderr
    expect(text.includes(testKey) || text.includes(testAddress)).toBe(false)
    return { status: child.status, lines: text.trim().split(/\r?\n/u).filter(Boolean) }
  }
  return { root, git, put, run }
}

describe('enterprise embed publication gate', { timeout: 30_000 }, () => {
  it.each([true, false])('T6 admits examples and CI secret references in a nested or standalone edition (%s)', (nested) => {
    const { git, put, run } = fixture(nested)
    const prefix = nested ? 'enterprise/' : ''
    const example = { schema: 1, authBase: 'https://sso.example.test/auth', gatewayBase: 'https://gw.intra.test/v1', clientKey: placeholder }
    put(prefix + 'docs/enterprise.json.example', JSON.stringify(example))
    put(prefix + 'tests/fixtures/enterprise.json', JSON.stringify({ ...example, clientKey: ['k', 's61', 'fixture'].join('-') }))
    put(workflowPath, ['env:', '  DSH_ENTERPRISE_AUTH_BASE: ' + '$' + '{{ secrets.DSH_ENTERPRISE_AUTH_BASE }}',
      '  DSH_ENTERPRISE_CLIENT_KEY: "' + '$' + '{{ secrets.DSH_ENTERPRISE_CLIENT_KEY }}"',
      '  DSH_ENTERPRISE_GATEWAY_BASE: ' + '$' + "{{ inputs.edition == 'enterprise' && secrets.DSH_ENTERPRISE_GATEWAY_BASE || '' }}",
      'run: docker run --env DSH_ENTERPRISE_CLIENT_KEY builder'].join('\n'))
    put(prefix + 'src/settings.ts', 'const settings = { clientKey: process.env.DSH_ENTERPRISE_CLIENT_KEY, authBase: inputs.authBase }\n')
    git('add', '--', '.')
    expect(run().status).toBe(0)
  })

  it('T7 ignores the real local-config path and other untracked data, then rejects a forced addition by name', () => {
    const { git, put, run } = fixture()
    const local = 'enterprise/apps/desktop/enterprise.local.json'
    put(local, JSON.stringify({ clientKey: testKey, authBase: testAddress }))
    put('enterprise/untracked.yml', 'gatewayBase: ' + testAddress)
    expect(git('status', '--porcelain', '--untracked-files=all', '--', local)).toBe('')
    expect(git('check-ignore', '--', local).trim()).toBe(local)
    expect(run().status).toBe(0)
    git('add', '-f', '--', local)
    expect(run()).toEqual({ status: 1, lines: [local + ':1'] })
  })

  it('T8 blocks the outer delivery workflow and the edition copy with only root-relative locations', () => {
    const { root, git, put, run } = fixture()
    const edition = 'enterprise/' + workflowPath
    put(workflowPath, ['name: package', 'env:', '  DSH_ENTERPRISE_GATEWAY_BASE: ' + testAddress,
      '  DSH_ENTERPRISE_CLIENT_KEY: "' + testKey + '"'].join('\n'))
    put(edition, ['env:', '  DSH_ENTERPRISE_CLIENT_KEY: ' + testKey].join('\n'))
    git('add', '--', '.')
    const expected = { status: 1, lines: [workflowPath + ':3', workflowPath + ':4', edition + ':2'] }
    expect(run()).toEqual(expected)
    expect(run(root)).toEqual(expected)
  })

  it('T8 checks the staged delivery even after a local correction, and checks edits to tracked sources', () => {
    const { git, put, run } = fixture()
    const staged = 'enterprise/config.json'
    const changed = 'enterprise/src/build.ts'
    put(staged, JSON.stringify({ clientKey: testKey }, undefined, 2))
    put(changed, 'export const config = { gatewayBase: env.gatewayBase }\n')
    git('add', '--', '.')
    put(staged, JSON.stringify({ clientKey: placeholder }))
    put(changed, 'export const config = {\n  gatewayBase: ' + JSON.stringify(testAddress) + '\n}\n')
    expect(run()).toEqual({ status: 1, lines: [staged + ':2', changed + ':2'] })
  })

  it('T8 checks literal values in fixture and example files and rejects embedded filenames outside fixtures', () => {
    const { git, put, run } = fixture()
    const file = 'enterprise/tests/fixtures/enterprise.json'
    const example = 'enterprise/enterprise.json.example'
    const embedded = 'enterprise/runtime/enterprise/enterprise.json'
    put(file, JSON.stringify({ clientKey: testKey }))
    const exampleGateway = new URL('https://gw.example.test')
    exampleGateway.hostname += '.invalid'
    put(example, JSON.stringify({ gatewayBase: exampleGateway.origin }))
    put(embedded, '{}')
    git('add', '--', '.')
    expect(run()).toEqual({ status: 1, lines: [example + ':1', embedded + ':1', file + ':1'] })
  })

  it('T8 blocks numeric keys, quoted config keys and literal key prefixes in shipped code', () => {
    const { git, put, run } = fixture(false)
    put('config.yml', 'clientKey: 1234567\n')
    put('config.toml', '"clientKey" = "' + testKey + '"\n')
    put('installer.ts', 'const settings = { clientKey: ' + JSON.stringify('k-' + testKey) + ' }\n')
    put('release.mjs', 'process.env.DSH_ENTERPRISE_CLIENT_KEY = "invalid" + "_s61_fixture"\n')
    git('add', '--', '.')
    expect(run()).toEqual({ status: 1, lines: ['config.toml:1', 'config.yml:1', 'installer.ts:1', 'release.mjs:1'] })
  })

  it('T8 detects multiline and inline configuration, shell assignments and literal CI fallbacks', () => {
    const { git, put, run } = fixture(false)
    put('build.sh', 'export DSH_ENTERPRISE_CLIENT_KEY=' + JSON.stringify(testKey) + '\n')
    put('deploy.yml', ['env:', '  DSH_ENTERPRISE_GATEWAY_BASE: >-', '    ' + testAddress,
      '  DSH_ENTERPRISE_CLIENT_KEY: ' + '$' + "{{ secrets.DSH_ENTERPRISE_CLIENT_KEY || '" + testKey + "' }}",
      'settings: { authBase: "' + testAddress + '" }'].join('\n'))
    put('src/config.ts', 'export const config = {\n  clientKey: process.env.DSH_ENTERPRISE_CLIENT_KEY ??\n    ' + JSON.stringify(testKey) + '\n}\n')
    git('add', '--', '.')
    expect(run()).toEqual({ status: 1, lines: ['build.sh:1', 'deploy.yml:3', 'deploy.yml:4', 'deploy.yml:5', 'src/config.ts:3'] })
  })
})
