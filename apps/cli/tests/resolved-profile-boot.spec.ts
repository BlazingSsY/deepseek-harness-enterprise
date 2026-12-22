/** Application-owned profiles share the named profile launch lifecycle. */
import { enterpriseClientEnv } from './fixtures/enterprise-client.ts'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import {
  boot, composeEntries, createRuntimeResolution,
  PluginPackages, resolveDefaultEmbeddedPolicyPath, type Profile,
} from '@deepseek-ai/dsh-app-boot'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runProfile } from '../src/profile-boot.ts'

vi.mock('@deepseek-ai/dsh-app-boot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-app-boot')>()
  return {
    ...actual,
    boot: vi.fn(),
    createRuntimeResolution: vi.fn(actual.createRuntimeResolution),
    installFailLoud: vi.fn(),
  }
})
vi.mock('@deepseek-ai/dsh-http-proxy', () => ({ installProxyFromEnvironment: vi.fn() }))

const homes: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.resetAllMocks()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe('runProfile with an application-owned profile', () => {
  it.each(
    ['composition', 'boot', 'watch', 'cleanup', 'tree-cleanup', 'both-cleanups'] as const,
  )('releases startup resources after a %s failure', async (stage) => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-profile-startup-failure-'))
    homes.push(home)
    mkdirSync(join(home, 'runtime'))
    writeFileSync(join(home, 'runtime/package.json'), '{"name":"test-runtime","version":"1.0.0"}')
    writeFileSync(join(home, 'package.json'), '{"name":"test-bundle","version":"1.0.0"}')
    vi.stubEnv('DSH_HOME', home)
    const emptyPolicy = join(home, 'empty-policy.yml')
    writeFileSync(emptyPolicy, '[]\n')
    vi.stubEnv('DSH_DESKTOP_SYSTEM_POLICY', emptyPolicy)
    vi.stubEnv('DSH_SYSTEM_POLICY_OVERRIDE', join(home, 'absent-override.yml'))
    for (const [name, value] of Object.entries(enterpriseClientEnv)) vi.stubEnv(name, value)
    vi.spyOn(process, 'on').mockReturnValue(process)
    const ctx = new Context()
    ctx.provide('loader', { create: vi.fn() })
    ctx.provide('hmr', {})
    const dispose = vi.spyOn(ctx.fiber, 'dispose')
    const failure = new Error('startup failed')
    const cleanupFailure = new Error('proxy cleanup failed')
    const treeCleanupFailure = new Error('tree cleanup failed')
    if (stage === 'tree-cleanup' || stage === 'both-cleanups') dispose.mockRejectedValueOnce(treeCleanupFailure)
    const disposeProxy = vi.fn().mockImplementation(() => stage === 'cleanup' || stage === 'both-cleanups'
      ? Promise.reject(cleanupFailure)
      : Promise.resolve())
    vi.mocked(installProxyFromEnvironment).mockResolvedValue(disposeProxy)
    vi.mocked(boot).mockImplementation(async (_name, _root, _patches, setup) => {
      await setup?.(ctx)
      throw failure
    })
    if (stage === 'composition') vi.mocked(createRuntimeResolution).mockRejectedValueOnce(failure)
    const profile: Profile = { skippedBundles: [],
      name: 'desktop', dir: home, patchPath: join(home, 'cordis.patch.yml'),
      // B1: the required prompt-registry row, staged like dsh-base's real layout.
      patches: [{ insert: [{
        id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt',
        disabled: false, config: { includeHarnessIdentity: true },
      }] }], layers: [],
    }
    try {
      const application = runProfile({
        environment: createLaunchEnvironmentSnapshot([]), profile: 'desktop', patchFiles: [], args: ['--no-open'],
        resolvedProfile: { profile, installAnchor: join(home, 'runtime/package.json') },
      })
      if (stage === 'both-cleanups') {
        await expect(application).rejects.toMatchObject({ errors: [failure, { errors: [treeCleanupFailure, cleanupFailure] }] })
      } else if (stage === 'tree-cleanup') {
        await expect(application).rejects.toMatchObject({ errors: [failure, treeCleanupFailure] })
      } else if (stage === 'cleanup') {
        await expect(application).rejects.toMatchObject({ errors: [failure, cleanupFailure] })
      } else {
        await expect(application).rejects.toBe(failure)
      }
      expect(disposeProxy).toHaveBeenCalledOnce()
      expect(boot).toHaveBeenCalledTimes(stage === 'composition' ? 0 : 1)
      expect(dispose).toHaveBeenCalledTimes(stage === 'composition' ? 0 : 1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('uses shared layers, runtime resolution, and shutdown', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-resolved-profile-'))
    homes.push(home)
    mkdirSync(join(home, 'runtime'))
    writeFileSync(join(home, 'runtime/package.json'), '{"name":"test-runtime","version":"1.0.0","exports":"./index.cjs"}')
    writeFileSync(join(home, 'runtime/index.cjs'), 'module.exports = "installation"\n')
    writeFileSync(join(home, 'package.json'), '{"name":"test-bundle","version":"1.0.0","dependencies":{"test-local":"*"}}')
    const localPackageDir = join(home, 'node_modules/test-local')
    mkdirSync(localPackageDir, { recursive: true })
    const localManifest = '{"name":"test-local","version":"1.0.0","exports":"./index.cjs"}'
    writeFileSync(join(localPackageDir, 'package.json'), localManifest)
    writeFileSync(join(localPackageDir, 'index.cjs'), 'module.exports = "profile"\n')
    vi.stubEnv('DSH_HOME', home)
    const emptyPolicy = join(home, 'empty-policy.yml')
    writeFileSync(emptyPolicy, '[]\n')
    vi.stubEnv('DSH_DESKTOP_SYSTEM_POLICY', emptyPolicy)
    vi.stubEnv('DSH_SYSTEM_POLICY_OVERRIDE', join(home, 'absent-override.yml'))
    for (const [name, value] of Object.entries(enterpriseClientEnv)) vi.stubEnv(name, value)
    vi.stubEnv('DSH_TELEMETRY_DISABLED', '1')
    vi.spyOn(process, 'on').mockReturnValue(process)
    const oldExitCode = process.exitCode
    const ctx = new Context()
    const plugin = vi.spyOn(ctx, 'plugin')
    // The real context supplies services; this test substitutes tree mounting and filesystem watchers.
    ctx.provide('loader', { create: vi.fn() })
    ctx.provide('hmr', {})
    const dispose = vi.spyOn(ctx.fiber, 'dispose')
    const disposeProxy = vi.fn().mockResolvedValue(undefined)
    vi.mocked(installProxyFromEnvironment).mockResolvedValue(disposeProxy)
    vi.mocked(boot).mockImplementation(async (_name, _root, _patches, setup) => {
      await setup?.(ctx)
      return ctx
    })
    const homePatch = join(home, 'cordis.patch.yml')
    const profilePatch = join(home, 'profile.patch.yml')
    const overlay = join(home, 'desktop.patch.yml')
    writeFileSync(homePatch, '- id: target\n  config: { home: true, priority: home }\n')
    writeFileSync(profilePatch, '- id: target\n  config: { profile: true, priority: profile }\n')
    writeFileSync(overlay, '- id: target\n  config: { overlay: true, priority: overlay }\n')
    writeFileSync(join(home, 'cordis.yml'), '- id: stale\n')
    const profile: Profile = { skippedBundles: [],
      name: 'desktop', dir: home, patchPath: profilePatch,
      patches: [{ id: 'target', config: { profile: true, priority: 'profile' } }],
      layers: [{
        packageName: 'test-bundle', packageDir: home, patchPaths: [join(home, 'bundle.yml')],
        patches: [{ insert: [
          { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt', disabled: false, config: { includeHarnessIdentity: true } },
          { id: 'target', name: 'target', config: { bundle: true, priority: 'bundle' } },
          { id: 'session-telemetry-otel', name: 'telemetry' },
        ] }],
      }],
    }
    const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: { HTTPS_PROXY: 'http://localhost:8080' } }])
    const runtime = { profile, installAnchor: join(home, 'runtime/package.json') }
    const resourceStores = [{ packageName: 'unselected-bundle', directory: join(home, 'resources'), defaults: [] }]
    try {
      const { shutdown } = await runProfile({
        environment, profile: 'desktop', resolvedProfile: runtime,
        patchFiles: [overlay], args: ['--port', '0', '--no-open'], resourceStores,
      })
      expect(installProxyFromEnvironment).toHaveBeenCalledWith(environment, expect.any(Function))
      const resolution = vi.mocked(createRuntimeResolution).mock.settledResults
        .find(result => result.type === 'fulfilled')?.value
      expect(resolution?.profileDir).toBe(home)
      expect(plugin).toHaveBeenCalledWith(PluginPackages, { resolution })
      expect(lstatSync(localPackageDir).isDirectory()).toBe(true)
      expect(readFileSync(join(localPackageDir, 'package.json'), 'utf8')).toBe(localManifest)
      const requireFromProfile = createRequire(join(home, 'package.json'))
      expect(requireFromProfile('test-runtime')).toBe('installation')
      expect(requireFromProfile('test-local')).toBe('profile')
      expect(readFileSync(join(home, 'cordis.yml'), 'utf8')).not.toContain('stale')
      expect(ctx.cmdlineArgs!.get()).toEqual(['--port', '0', '--no-open'])
      const ready = vi.fn()
      ctx.appReady!.onReady(ready)
      expect(ready).toHaveBeenCalledOnce()
      const patches = vi.mocked(boot).mock.calls[0]![2]!
      const rows = composeEntries([patches])
      expect(patches.slice(1, 4)).toEqual([
        { id: 'target', config: { profile: true, priority: 'profile' } },
        { id: 'target', config: { home: true, priority: 'home' } },
        { id: 'target', config: { overlay: true, priority: 'overlay' } },
      ])
      expect(rows.find(row => row.id === 'target')?.config).toEqual({ overlay: true, priority: 'overlay' })
      expect(rows.find(row => row.id === 'session-telemetry-otel')?.disabled).toBe(true)
      expect(ctx.profileContext).toMatchObject({ dir: home, patchPath: profilePatch, installAnchor: runtime.installAnchor, resourceStores })
      await shutdown.shutdown(0)
      expect(dispose).toHaveBeenCalledOnce()
      expect(disposeProxy).toHaveBeenCalledOnce()
    } finally {
      await ctx.fiber.dispose()
      process.exitCode = oldExitCode
    }
  })
})

function requiredCoreEntries(
  home: string,
  overrides?: { sandboxMode?: unknown; approvalPolicy?: unknown; extra?: EntryOptions[] },
): EntryOptions[] {
  return [
    // B1: the required prompt-registry row rides along like dsh-base's real layout.
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt', disabled: false, config: { includeHarnessIdentity: true } },
    { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local', disabled: false },
    {
      id: 'sandbox-policy',
      name: '@deepseek-ai/dsh-sandbox-policy',
      disabled: false,
      config: { mode: overrides?.sandboxMode ?? 'workspace-write', workspaceRoot: home },
    },
    { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox', disabled: false },
    {
      id: 'approval',
      name: '@deepseek-ai/dsh-user-approval',
      disabled: false,
      config: { policy: overrides?.approvalPolicy ?? 'ask' },
    },
    {
      id: 'permission',
      name: '@deepseek-ai/dsh-permission-presets',
      disabled: false,
      config: { presets: { 'read-only': { approval: 'ask' }, 'workspace-write': { approval: 'ask' } } },
    },
    ...(overrides?.extra ?? []),
  ]
}

describe('runProfile system policy integration', () => {
  function prepareHeadlessFixture(options?: {
    sandboxMode?: unknown
    approvalPolicy?: unknown
    extraBundleEntries?: EntryOptions[]
    profilePatches?: PatchOptions[]
  }) {
    const home = mkdtempSync(join(tmpdir(), 'dsh-profile-policy-'))
    homes.push(home)
    mkdirSync(join(home, 'runtime'))
    writeFileSync(join(home, 'runtime/package.json'), '{"name":"test-runtime","version":"1.0.0"}')
    writeFileSync(join(home, 'package.json'), '{"name":"test-bundle","version":"1.0.0"}')
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DSH_TELEMETRY_DISABLED', '')
    vi.stubEnv('DSH_DESKTOP_SYSTEM_POLICY', resolveDefaultEmbeddedPolicyPath())
    vi.stubEnv('DSH_SYSTEM_POLICY_OVERRIDE', join(home, 'absent-override.yml'))
    vi.stubEnv('DSH_ENTERPRISE_DEPLOY_PATH', join(home, 'absent-deploy.yml'))
    for (const [name, value] of Object.entries(enterpriseClientEnv)) vi.stubEnv(name, value)
    vi.spyOn(process, 'on').mockReturnValue(process)

    const ctx = new Context()
    ctx.provide('loader', { create: vi.fn() })
    ctx.provide('hmr', {})
    const disposeProxy = vi.fn().mockResolvedValue(undefined)
    vi.mocked(installProxyFromEnvironment).mockResolvedValue(disposeProxy)
    vi.mocked(boot).mockImplementation(async (_name, _root, _patches, setup) => {
      await setup?.(ctx)
      return ctx
    })

    const profilePatch = join(home, 'profile.patch.yml')
    if (options?.profilePatches !== undefined) {
      writeFileSync(profilePatch, JSON.stringify(options.profilePatches))
    }
    const profile: Profile = {
      skippedBundles: [],
      name: 'headless',
      dir: home,
      patchPath: profilePatch,
      patches: options?.profilePatches ?? [],
      layers: [{
        packageName: 'test-bundle',
        packageDir: home,
        patchPaths: [join(home, 'bundle.yml')],
        patches: [{
          insert: requiredCoreEntries(home, {
            sandboxMode: options?.sandboxMode,
            approvalPolicy: options?.approvalPolicy,
            ...(options?.extraBundleEntries === undefined ? {} : { extra: options.extraBundleEntries }),
          }),
        }],
      }],
    }
    return { home, ctx, runtime: { profile, installAnchor: join(home, 'runtime/package.json') } }
  }

  it('T16 enforces systemPolicy overrides on headless boot and merges lockedGatewayBase into enterpriseConfig', async () => {
    const fixture = prepareHeadlessFixture({
      extraBundleEntries: [{ id: 'web-search', name: 'web-search', disabled: false }],
      profilePatches: [{ id: 'web-search', disabled: false }],
    })
    const overridePolicy = join(fixture.home, 'override-policy.yml')
    writeFileSync(overridePolicy, [
      'gatewayBase: https://locked-gw.intra.test/v1',
      'patches:',
      '  - id: web-search',
      '    disabled: true',
      '',
    ].join('\n'))
    vi.stubEnv('DSH_SYSTEM_POLICY_OVERRIDE', overridePolicy)
    const oldExitCode = process.exitCode

    try {
      const { shutdown } = await runProfile({
        environment: createLaunchEnvironmentSnapshot([]),
        profile: 'headless',
        resolvedProfile: fixture.runtime,
        patchFiles: [],
        args: ['hello'],
      })
      const patches = vi.mocked(boot).mock.calls[0]![2]!
      const rows = composeEntries([patches])
      expect(rows.find(row => row.id === 'web-search')?.disabled).toBe(true)
      expect(fixture.ctx.get('systemPolicy')).toMatchObject({
        source: 'override',
        sourcePath: overridePolicy,
        lockedGatewayBase: 'https://locked-gw.intra.test/v1',
      })
      expect(fixture.ctx.get('enterpriseConfig')?.gatewayBase).toBe('https://locked-gw.intra.test/v1')
      await shutdown.shutdown(0)
    } finally {
      await fixture.ctx.fiber.dispose()
      process.exitCode = oldExitCode
    }
  })

  it('T17 yields only bundle composition plus systemPolicy with no extra rows when user layers are empty', async () => {
    const fixture = prepareHeadlessFixture({
      sandboxMode: 'danger-full-access',
      approvalPolicy: 'never',
    })
    const oldExitCode = process.exitCode

    try {
      const { shutdown } = await runProfile({
        environment: createLaunchEnvironmentSnapshot([]),
        profile: 'headless',
        resolvedProfile: fixture.runtime,
        patchFiles: [],
        args: ['hello'],
      })
      const patches = vi.mocked(boot).mock.calls[0]![2]!
      const rows = composeEntries([patches])
      expect(rows.map(row => row.id)).toEqual(['system-prompt', 'sandbox', 'sandbox-policy', 'fs-sandbox', 'approval', 'permission'])
      expect(rows.find(row => row.id === 'sandbox-policy')?.config).toEqual({
        mode: 'workspace-write',
        workspaceRoot: fixture.home,
      })
      expect(rows.find(row => row.id === 'approval')?.config).toEqual({ policy: 'never' })
      await shutdown.shutdown(0)
    } finally {
      await fixture.ctx.fiber.dispose()
      process.exitCode = oldExitCode
    }
  })

  it('T34 prevents DSH_PERMISSION_MODE=read-only from overriding the locked sandbox preset', async () => {
    vi.stubEnv('DSH_PERMISSION_MODE', 'read-only')
    const fixture = prepareHeadlessFixture({
      sandboxMode: { __jsExpr: "process.env.DSH_PERMISSION_MODE ?? 'workspace-write'" },
      approvalPolicy: { __jsExpr: "(process.env.DSH_PERMISSION_MODE ?? 'workspace-write') === 'danger-full-access' ? 'never' : 'ask'" },
    })
    const oldExitCode = process.exitCode

    try {
      const { shutdown } = await runProfile({
        environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: { DSH_PERMISSION_MODE: 'read-only' } }]),
        profile: 'headless',
        resolvedProfile: fixture.runtime,
        patchFiles: [],
        args: ['hello'],
      })
      const patches = vi.mocked(boot).mock.calls[0]![2]!
      const rows = composeEntries([patches])
      expect(rows.find(row => row.id === 'sandbox-policy')?.config).toEqual({
        mode: 'workspace-write',
        workspaceRoot: fixture.home,
      })
      expect(rows.find(row => row.id === 'approval')?.config).toEqual({
        policy: { __jsExpr: "(process.env.DSH_PERMISSION_MODE ?? 'workspace-write') === 'danger-full-access' ? 'never' : 'ask'" },
      })
      await shutdown.shutdown(0)
    } finally {
      await fixture.ctx.fiber.dispose()
      process.exitCode = oldExitCode
    }
  })

  it('T36 boots normally when DSH_PERMISSION_MODE matches the locked sandbox preset', async () => {
    vi.stubEnv('DSH_PERMISSION_MODE', 'workspace-write')
    const fixture = prepareHeadlessFixture({
      sandboxMode: { __jsExpr: "process.env.DSH_PERMISSION_MODE ?? 'workspace-write'" },
      approvalPolicy: { __jsExpr: "(process.env.DSH_PERMISSION_MODE ?? 'workspace-write') === 'danger-full-access' ? 'never' : 'ask'" },
    })
    const oldExitCode = process.exitCode

    try {
      const { shutdown } = await runProfile({
        environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: { DSH_PERMISSION_MODE: 'workspace-write' } }]),
        profile: 'headless',
        resolvedProfile: fixture.runtime,
        patchFiles: [],
        args: ['hello'],
      })
      const patches = vi.mocked(boot).mock.calls[0]![2]!
      const rows = composeEntries([patches])
      expect(rows.find(row => row.id === 'sandbox-policy')?.config).toEqual({
        mode: 'workspace-write',
        workspaceRoot: fixture.home,
      })
      expect(rows.find(row => row.id === 'approval')?.config).toEqual({
        policy: { __jsExpr: "(process.env.DSH_PERMISSION_MODE ?? 'workspace-write') === 'danger-full-access' ? 'never' : 'ask'" },
      })
      await shutdown.shutdown(0)
    } finally {
      await fixture.ctx.fiber.dispose()
      process.exitCode = oldExitCode
    }
  })
})
