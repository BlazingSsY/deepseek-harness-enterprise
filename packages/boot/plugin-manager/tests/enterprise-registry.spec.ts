/** Enterprise default npm registry binding on PluginManager, including simulated restarts. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { boot, initProfile, loadProfileDirectory, readProfileManifest, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import { expect, it, onTestFinished, vi } from 'vitest'
import PluginManager, { type Config } from '../src/index.ts'
import * as operations from '../src/operations.ts'
import * as githubConnection from '../src/github-connection.ts'
import { NPMMIRROR_REGISTRY, OFFICIAL_NPM_REGISTRY } from '../src/registry.ts'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const existsSyncSpy = vi.fn(actual.existsSync)
  const readFileSyncSpy = vi.fn(actual.readFileSync)
  return {
    ...actual,
    existsSync: existsSyncSpy,
    readFileSync: readFileSyncSpy,
    default: {
      ...actual,
      existsSync: existsSyncSpy,
      readFileSync: readFileSyncSpy,
    },
  }
})

const AUTH_BASE = 'https://portal.intra.test/auth'
const ENTERPRISE_NPM = 'https://portal.intra.test/npm/'
const CUSTOM_REGISTRY = 'https://custom.example.test/npm/'
const CUSTOM_FALLBACK = 'https://fallback.example.test/npm/'
const BUNDLE = { bundle: { patch: './cordis.patch.yml' } }

interface EnterpriseFixtureOptions {
  readonly authBase?: string
  readonly config?: Config
  readonly direct?: boolean
}

async function mountEnterpriseManager(options: EnterpriseFixtureOptions = {}) {
  const temporaryHome = mkdtempSync(join(tmpdir(), 'plugin-manager-enterprise-'))
  let owner: Context | undefined
  onTestFinished(async () => {
    await owner?.fiber.dispose()
    rmSync(temporaryHome, { recursive: true, force: true })
  })
  const home = await realpath(temporaryHome)
  const dir = join(home, 'profiles', 'test')
  const anchor = join(home, 'package.json')
  writeFileSync(anchor, JSON.stringify({ name: 'installation', dependencies: {} }))
  initProfile(dir, ['core', 'extra'])
  const writeBundle = (name: string, version: string, rows: unknown[]) => {
    const path = join(dir, 'node_modules', name)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name, version, dsh: BUNDLE }))
    writeFileSync(join(path, 'cordis.patch.yml'), JSON.stringify([{ insert: rows }]))
    writeFileSync(join(path, 'plugin.mjs'), 'export function apply(ctx) { ctx.provide("managedProbe", true) }\n')
  }
  writeBundle('core', '1.0.0', [{ id: 'manager', name: 'cordis:manager', config: options.config ?? {} }])
  writeBundle('extra', '1.0.0', [{ id: 'managed', name: './plugin.mjs' }])
  const manifest = readProfileManifest('test', dir)
  manifest.dependencies = { extra: '1.0.0' }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const overlayPath = join(home, 'overlay.patch.yml')
  writeFileSync(overlayPath, '[]\n')
  const profile: ProfileContext = {
    name: 'test',
    startedBundles: loadProfileDirectory('test', dir, anchor).layers.map(layer => layer.packageName),
    dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor: anchor, cwd: home, home,
    overlayPaths: [overlayPath], telemetryDisabledEnv: undefined,
  }
  const readRegistry = vi.spyOn(operations, 'readProfileRegistry').mockResolvedValue(OFFICIAL_NPM_REGISTRY)
  onTestFinished(() => { readRegistry.mockRestore() })

  if (options.direct === true) {
    const ctx = new Context()
    owner = ctx
    ctx.provide('profileContext', profile)
    if (options.authBase !== undefined) {
      ctx.provide('enterpriseConfig', {
        authBase: options.authBase,
        gatewayBase: options.authBase,
        clientKey: '<REDACTED>',
        models: [],
      })
    }
    const loaderMock: Pick<Context['loader'], 'entries'> = { *entries() {} }
    ctx.provide('loader', loaderMock as Context['loader'])
    await ctx.plugin(PluginManager, options.config ?? {})
    return { ctx, dir, manager: ctx.pluginManager, writeBundle }
  }

  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (inner) => {
    owner = inner
    inner.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    if (options.authBase !== undefined) {
      inner.provide('enterpriseConfig', {
        authBase: options.authBase,
        gatewayBase: options.authBase,
        clientKey: '<REDACTED>',
        models: [],
      })
    }
    inner.provide('profileContext', profile)
    inner.loader.builtins.manager = PluginManager
  })
  return { ctx, dir, manager: ctx.pluginManager, writeBundle }
}

it('defaults registry to <origin>/npm/ and clears fallbackRegistries when enterpriseConfig.authBase is present', async () => {
  const { manager } = await mountEnterpriseManager({ authBase: AUTH_BASE })
  expect(await manager.registries()).toEqual({
    registry: ENTERPRISE_NPM,
    fallbackRegistries: [],
    resolved: OFFICIAL_NPM_REGISTRY,
    enterprise: true,
  })
})

it('clears fallbackRegistries on direct ctx.plugin mount without explicit override, and keeps explicit ones', async () => {
  const defaulted = await mountEnterpriseManager({ authBase: AUTH_BASE, direct: true })
  expect(await defaulted.manager.registries()).toEqual({
    registry: ENTERPRISE_NPM,
    fallbackRegistries: [],
    resolved: OFFICIAL_NPM_REGISTRY,
    enterprise: true,
  })

  const overridden = await mountEnterpriseManager({
    authBase: AUTH_BASE,
    direct: true,
    config: { fallbackRegistries: [CUSTOM_FALLBACK] },
  })
  expect(await overridden.manager.registries()).toEqual({
    registry: ENTERPRISE_NPM,
    fallbackRegistries: [CUSTOM_FALLBACK],
    resolved: OFFICIAL_NPM_REGISTRY,
    enterprise: true,
  })
})

it('keeps explicit registry and fallbackRegistries configured via Loader in enterprise mode', async () => {
  const { manager } = await mountEnterpriseManager({
    authBase: AUTH_BASE,
    config: { registry: CUSTOM_REGISTRY, fallbackRegistries: [CUSTOM_FALLBACK] },
  })
  expect(await manager.registries()).toEqual({
    registry: CUSTOM_REGISTRY,
    fallbackRegistries: [CUSTOM_FALLBACK],
    resolved: OFFICIAL_NPM_REGISTRY,
    enterprise: true,
  })
})

it('routes listVersions and updateBundle after a simulated restart strictly to enterprise /npm/ with no public fallback', async () => {
  const { manager, dir, writeBundle } = await mountEnterpriseManager({ authBase: AUTH_BASE })
  const view = vi.spyOn(operations, 'viewProfilePackage').mockImplementation(async (_dir, spec, viewOptions) => {
    const requested = viewOptions.registry
    expect(requested).toBe(ENTERPRISE_NPM)
    expect(requested).not.toBe(OFFICIAL_NPM_REGISTRY)
    expect(requested).not.toBe(NPMMIRROR_REGISTRY)
    if (spec === 'extra') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ versions: ['1.0.0', '1.1.0'], 'dist-tags': { latest: '1.1.0' }, time: { '1.1.0': '2026-01-01T00:00:00Z' } }),
        stderr: '',
        timedOut: false,
      }
    }
    if (spec === 'extra@1.1.0') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ name: 'extra', version: '1.1.0', dsh: BUNDLE }),
        stderr: '',
        timedOut: false,
      }
    }
    return { exitCode: 1, stdout: '', stderr: `unexpected spec ${spec}`, timedOut: false }
  })
  const pnpm = vi.spyOn(operations, 'runProfilePnpm').mockImplementation(async (_context, args) => {
    const manifest = readProfileManifest('test', dir)
    if (args[0] === 'remove') {
      delete manifest.dependencies?.extra
      rmSync(join(dir, 'node_modules', 'extra'), { recursive: true, force: true })
    } else if (args[0] === 'add') {
      expect(args).toContain(`--registry=${ENTERPRISE_NPM}`)
      expect(args).not.toContain(`--registry=${OFFICIAL_NPM_REGISTRY}`)
      expect(args).not.toContain(`--registry=${NPMMIRROR_REGISTRY}`)
      writeBundle('extra', '1.1.0', [{ id: 'managed', name: './plugin.mjs' }])
      manifest.dependencies = { ...manifest.dependencies, extra: '1.1.0' }
    }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
    return { exitCode: 0, output: '', truncated: false, logPath: '/install.log' }
  })
  onTestFinished(() => { view.mockRestore(); pnpm.mockRestore() })

  const listed = await manager.listVersions('extra')
  expect(listed).toMatchObject({ status: 'listed', registry: ENTERPRISE_NPM })
  expect(view.mock.calls.map(call => call[2].registry)).toEqual([ENTERPRISE_NPM, ENTERPRISE_NPM])

  const updated = await manager.updateBundle('extra', '1.1.0')
  expect(updated).toMatchObject({ from: '1.0.0', to: '1.1.0', step: 'install', result: { application: 'restart-required', version: '1.1.0' } })
  expect(pnpm.mock.calls.map(call => call[1])).toEqual([
    ['add', 'extra@1.1.0', '--save-exact', `--registry=${ENTERPRISE_NPM}`, `--config.@deepseek-ai:registry=${ENTERPRISE_NPM}`, operations.STRICT_PEER_DEPENDENCIES_ARG],
  ])
})

it('refuses null and public npm registries in enterprise mode and hardens removeBundle args', async () => {
  const { manager, dir } = await mountEnterpriseManager({ authBase: AUTH_BASE })
  expect(await manager.inspect('dsh-x', { registry: null })).toMatchObject({ status: 'refused', problem: 'invalid-spec' })
  expect(await manager.inspect('dsh-x', { registry: OFFICIAL_NPM_REGISTRY })).toMatchObject({ status: 'refused', problem: 'invalid-spec' })
  expect(await manager.inspect('dsh-x', { registry: 'http://registry.npmjs.org/' })).toMatchObject({ status: 'refused', problem: 'invalid-spec' })
  expect(await manager.inspect('dsh-x', { registry: 'https://registry.npmjs.org/?a=1' })).toMatchObject({ status: 'refused', problem: 'invalid-spec' })
  expect(await manager.inspect('dsh-x', { registry: 'https://registry.yarnpkg.com/' })).toMatchObject({ status: 'refused', problem: 'invalid-spec' })
  expect(await manager.inspect('dsh-x', { registry: 'https://evil.example/npm/' })).toMatchObject({ status: 'refused', problem: 'invalid-spec' })
  expect(await manager.inspect('github:acme/demo')).toMatchObject({ status: 'refused', problem: 'invalid-spec' })
  expect(await manager.inspect('https://evil.example/pkg.tgz')).toMatchObject({ status: 'refused', problem: 'invalid-spec' })
  expect(await manager.listVersions('extra', { registry: null })).toMatchObject({ status: 'refused', problem: 'not-updatable' })
  expect(await manager.listVersions('extra', { registry: NPMMIRROR_REGISTRY })).toMatchObject({ status: 'refused', problem: 'not-updatable' })
  expect(await manager.listVersions('extra', { registry: 'https://evil.example/npm/' })).toMatchObject({ status: 'refused', problem: 'not-updatable' })
  expect(await manager.installBundle('dsh-x', { registry: null })).toMatchObject({ application: 'failed', error: { code: 'invalid-spec' } })
  expect(await manager.installBundle('dsh-x', { registry: OFFICIAL_NPM_REGISTRY })).toMatchObject({ application: 'failed', error: { code: 'invalid-spec' } })
  expect(await manager.installBundle('dsh-x', { registry: 'http://registry.npmjs.org/' })).toMatchObject({ application: 'failed', error: { code: 'invalid-spec' } })
  expect(await manager.installBundle('dsh-x', { registry: 'https://registry.npmjs.org/?a=1' })).toMatchObject({ application: 'failed', error: { code: 'invalid-spec' } })
  expect(await manager.installBundle('dsh-x', { registry: 'https://registry.yarnpkg.com/' })).toMatchObject({ application: 'failed', error: { code: 'invalid-spec' } })
  expect(await manager.installBundle('dsh-x', { registry: 'https://evil.example/npm/' })).toMatchObject({ application: 'failed', error: { code: 'invalid-spec' } })
  expect(await manager.installBundle('github:acme/demo')).toMatchObject({ application: 'failed', error: { code: 'invalid-spec' } })
  expect(await manager.installBundle('https://evil.example/pkg.tgz')).toMatchObject({ application: 'failed', error: { code: 'invalid-spec' } })
  expect(await manager.installBundle('ssh://git@evil.example/repo.git')).toMatchObject({ application: 'failed', error: { code: 'invalid-spec' } })
  expect(await manager.updateBundle('extra', '1.1.0', { registry: null })).toMatchObject({ step: 'check', result: { application: 'failed', error: { code: 'invalid-spec' } } })

  const scopedDir = join(dir, 'node_modules', '@foo', 'bar')
  mkdirSync(scopedDir, { recursive: true })
  writeFileSync(join(scopedDir, 'package.json'), JSON.stringify({ name: '@foo/bar', version: '1.0.0', dsh: BUNDLE }))
  writeFileSync(join(scopedDir, 'cordis.patch.yml'), '[]\n')
  const manifest = readProfileManifest('test', dir)
  manifest.dependencies = { ...manifest.dependencies, '@foo/bar': '1.0.0' }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  const pnpm = vi.spyOn(operations, 'runProfilePnpm').mockResolvedValue({ exitCode: 0, output: '', truncated: false, logPath: '/remove.log' })
  onTestFinished(() => { pnpm.mockRestore() })
  expect(await manager.removeBundle('@foo/bar')).toBeDefined()
  expect(pnpm.mock.calls.at(-1)?.[1]).toEqual([
    'remove', '@foo/bar',
    `--config.registry=${ENTERPRISE_NPM}`,
    `--config.@deepseek-ai:registry=${ENTERPRISE_NPM}`,
    `--config.@foo:registry=${ENTERPRISE_NPM}`,
    operations.IGNORE_SCRIPTS_CONFIG_ARG,
  ])
  expect(pnpm.mock.calls.at(-1)?.[2]).toMatchObject({ isolateUserConfig: true })
})

it('allows -intranet.N upgrades and rejects downgrading 0.6.1-intranet.3 to 0.6.1 in updateBundle', async () => {
  const { manager, dir, writeBundle } = await mountEnterpriseManager({ authBase: AUTH_BASE })
  writeBundle('extra', '1.0.2', [{ id: 'managed', name: './plugin.mjs' }])
  const manifest = readProfileManifest('test', dir)
  manifest.dependencies = { extra: '1.0.2' }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  const view = vi.spyOn(operations, 'viewProfilePackage').mockImplementation(async (_dir, spec) => ({
    exitCode: 0,
    stdout: JSON.stringify({ name: 'extra', version: spec.split('@').at(-1), dsh: BUNDLE }),
    stderr: '',
    timedOut: false,
  }))
  const pnpm = vi.spyOn(operations, 'runProfilePnpm').mockImplementation(async (_context, args) => {
    const nextVersion = String(args[1]).split('@').at(-1) as string
    writeBundle('extra', nextVersion, [{ id: 'managed', name: './plugin.mjs' }])
    const current = readProfileManifest('test', dir)
    current.dependencies = { extra: nextVersion }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(current))
    return { exitCode: 0, output: '', truncated: false, logPath: '/install.log' }
  })
  onTestFinished(() => { view.mockRestore(); pnpm.mockRestore() })

  expect(await manager.updateBundle('extra', '1.0.2-intranet.1')).toMatchObject({
    from: '1.0.2', to: '1.0.2-intranet.1', result: { application: 'restart-required', version: '1.0.2-intranet.1' },
  })
  expect(await manager.updateBundle('extra', '1.0.2-intranet.2')).toMatchObject({
    from: '1.0.2-intranet.1', to: '1.0.2-intranet.2', result: { application: 'restart-required', version: '1.0.2-intranet.2' },
  })

  writeBundle('extra', '0.6.1-intranet.3', [{ id: 'managed', name: './plugin.mjs' }])
  const downgraded = await manager.updateBundle('extra', '0.6.1')
  expect(downgraded).toMatchObject({
    from: '0.6.1-intranet.3', to: '0.6.1', step: 'check', result: { application: 'failed', error: { code: 'invalid-spec' } },
  })
})

it('blocks all enterprise install spec bypass payloads without invoking pnpm or git, and allows safe registry specs', async () => {
  const { manager, dir, writeBundle } = await mountEnterpriseManager({ authBase: AUTH_BASE })
  const pnpm = vi.spyOn(operations, 'runProfilePnpm')
  const view = vi.spyOn(operations, 'viewProfilePackage')
  const gitCheck = vi.spyOn(githubConnection, 'checkGithubConnection')
  const gitConn = vi.spyOn(githubConnection, 'checkGitConnection')
  const existsSpy = vi.mocked(existsSync)
  const readFileSpy = vi.mocked(readFileSync)
  onTestFinished(() => {
    pnpm.mockRestore()
    view.mockRestore()
    gitCheck.mockRestore()
    gitConn.mockRestore()
  })

  const workspaceYamlPath = join(dir, 'pnpm-workspace.yaml')
  const workspaceBefore = existsSync(workspaceYamlPath) ? readFileSync(workspaceYamlPath, 'utf8') : undefined

  const bypassSpecs = [
    'demo@https://attacker.example/evil.tgz',
    'demo@git+https://github.com/org/repo.git',
    'demo@github:org/repo',
    'demo@ssh://git@attacker.example/repo.git',
    'demo@jsr:@std/foo',
    'https://attacker.example/pkg.tgz?token=1',
    'https://attacker.example/download',
    'owner/repo',
    'jsr:@scope/pkg',
    'user@attacker.example:org/repo.git',
    'demo@npm:evil@1.0.0',
    'demo@file:/tmp/evil',
    'demo@owner/repo',
    '/tmp/local-bundle.tgz',
    '/tmp/local-bundle.tgz/',
    'file:/tmp/local-bundle.tgz',
    'file:/tmp/unvetted',
    'link:/tmp/unvetted',
    '\\\\attacker.example\\share\\bundle',
    '//attacker.example/share/bundle',
    'file://attacker.example/share/bundle',
  ]

  existsSpy.mockClear()
  readFileSpy.mockClear()
  for (const spec of bypassSpecs) {
    expect(await manager.inspect(spec), `inspect(${spec})`).toMatchObject({
      status: 'refused',
      problem: 'invalid-spec',
    })
    expect(await manager.installBundle(spec, { approvedBuilds: ['evil-pkg'] }), `installBundle(${spec})`).toMatchObject({
      application: 'failed',
      error: { code: 'invalid-spec' },
    })
  }
  expect(pnpm).not.toHaveBeenCalled()
  expect(view).not.toHaveBeenCalled()
  expect(gitCheck).not.toHaveBeenCalled()
  expect(gitConn).not.toHaveBeenCalled()
  const blockedFragments = ['attacker.example', '/tmp/', 'unvetted', 'local-bundle']
  const normalizedDir = dir.replaceAll('\\', '/')
  for (const [label, calls] of [['existsSync', existsSpy.mock.calls], ['readFileSync', readFileSpy.mock.calls]] as const) {
    for (const call of calls) {
      const probed = String(call[0])
      const normalized = probed.replaceAll('\\', '/')
      for (const fragment of blockedFragments) {
        if (fragment === '/tmp/' && (normalized === normalizedDir || normalized.startsWith(`${normalizedDir}/`))) {
          continue
        }
        expect(normalized, `${label}(${probed})`).not.toContain(fragment)
      }
    }
  }
  const workspaceAfter = existsSync(workspaceYamlPath) ? readFileSync(workspaceYamlPath, 'utf8') : undefined
  expect(workspaceAfter).toBe(workspaceBefore)

  // Safe enterprise registry specs remain accepted and routed through enterprise /npm/.
  const allowedSpecs = [
    { spec: 'demo', name: 'demo', version: '1.0.0' },
    { spec: 'demo@1.0.2', name: 'demo', version: '1.0.2' },
    { spec: 'demo@1.0.2-intranet.1', name: 'demo', version: '1.0.2-intranet.1' },
    { spec: 'demo@^1.0.0', name: 'demo', version: '1.2.0' },
    { spec: '@deepseek-ai/dsh-foo@latest', name: '@deepseek-ai/dsh-foo', version: '2.0.0' },
  ]
  view.mockImplementation(async (_dir, spec) => {
    const entry = allowedSpecs.find(item => item.spec === spec)
    expect(entry, `view(${spec})`).toBeDefined()
    return {
      exitCode: 0,
      stdout: JSON.stringify({ name: entry!.name, version: entry!.version, dsh: BUNDLE }),
      stderr: '',
      timedOut: false,
    }
  })
  pnpm.mockImplementation(async (_context, args) => {
    const entry = allowedSpecs.find(item => item.spec === args[1])
    expect(entry, `pnpm add ${String(args[1])}`).toBeDefined()
    writeBundle(entry!.name, entry!.version, [{ id: `managed-${entry!.name}`, name: './plugin.mjs' }])
    const manifest = readProfileManifest('test', dir)
    manifest.dependencies = { ...manifest.dependencies, [entry!.name]: entry!.version }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
    return { exitCode: 0, output: '', truncated: false, logPath: '/install.log' }
  })

  for (const item of allowedSpecs) {
    expect(await manager.inspect(item.spec), `inspect(${item.spec})`).toMatchObject({
      status: 'accepted',
      kind: 'registry',
      name: item.name,
      version: item.version,
      bundle: true,
      registry: ENTERPRISE_NPM,
    })
  }
  const installed = await manager.installBundle('demo@1.0.2-intranet.1')
  expect(installed).toMatchObject({
    application: 'restart-required',
    bundle: 'demo',
    version: '1.0.2-intranet.1',
  })
  expect(pnpm).toHaveBeenCalledTimes(1)
  expect(gitCheck).not.toHaveBeenCalled()
  expect(gitConn).not.toHaveBeenCalled()
})
