/** Enterprise default npm registry binding on PluginManager, including simulated restarts. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { boot, initProfile, loadProfileDirectory, readProfileManifest, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import { expect, it, onTestFinished, vi } from 'vitest'
import PluginManager, { type Config } from '../src/index.ts'
import * as operations from '../src/operations.ts'
import { NPMMIRROR_REGISTRY, OFFICIAL_NPM_REGISTRY } from '../src/registry.ts'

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
  })
})

it('clears fallbackRegistries on direct ctx.plugin mount without explicit override, and keeps explicit ones', async () => {
  const defaulted = await mountEnterpriseManager({ authBase: AUTH_BASE, direct: true })
  expect(await defaulted.manager.registries()).toEqual({
    registry: ENTERPRISE_NPM,
    fallbackRegistries: [],
    resolved: OFFICIAL_NPM_REGISTRY,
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
    ['add', 'extra@1.1.0', '--save-exact', `--registry=${ENTERPRISE_NPM}`, operations.STRICT_PEER_DEPENDENCIES_ARG],
  ])
})
