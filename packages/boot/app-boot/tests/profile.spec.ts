/**
 * Profile machinery of `dsh-app-boot`: directory resolution and init,
 * manifest round-trips, two-anchor bundle resolution, patch-layer loading,
 * empty-root composition, and runtime package resolution.
 */

import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { applyEntryPatches } from '@deepseek-ai/cordis-plugin-include'
import { interpolate, isJsExpr } from '@deepseek-ai/cordis-plugin-loader'
import {
  composeEntries,
  createRuntimeResolution,
  getDshRuntimeVersion,
  initProfile,
  loadProfile,
  loadProfileDirectory,
  PROFILE_COMPATIBILITY_FILENAME,
  PROFILE_PATCH_FILENAME,
  readProfileManifest,
  readProfilePatches,
  readSystemPolicy,
  removeLinkProjections,
  reportSkippedBundles,
  resolveBundleDir,
  resolveProfileDir,
  SystemPolicyError,
  writeProfileManifest,
  type Profile,
  type ProfileContext,
  type RuntimeResolution,
  type SystemPolicy,
} from '../src/index.ts'
import { PROFILE_TEMPLATES } from '@deepseek-ai/dsh-official-bundles'
import { installRuntimeInterception } from '../src/profile-resolution/resolver.ts'

const tempRoots: string[] = []
afterAll(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const tmp = (): string => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-profile-')))
  tempRoots.push(dir)
  return dir
}

/** Stage a fake installed app: package.json with deps and a node_modules holding bundles. */
function stageInstallation(
  bundles: Record<string, { patch?: string; deps?: Record<string, string>; platforms?: string[] }>,
  appName = 'dsh-app',
): string {
  const root = tmp()
  const appDir = join(root, 'app')
  mkdirSync(join(appDir, 'node_modules'), { recursive: true })
  const appDeps: Record<string, string> = {}
  for (const [name, spec] of Object.entries(bundles)) {
    appDeps[name] = '0.0.0'
    const dir = join(appDir, 'node_modules', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name,
      version: '0.0.0',
      type: 'module',
      main: './index.js',
      dependencies: spec.deps ?? {},
      ...spec.patch === undefined ? {} : { dsh: { bundle: { patch: './cordis.patch.yml', ...spec.platforms === undefined ? {} : { platforms: spec.platforms } } } },
    }))
    writeFileSync(join(dir, 'index.js'), `export const packageName = ${JSON.stringify(name)}\n`)
    if (spec.patch !== undefined) writeFileSync(join(dir, 'cordis.patch.yml'), spec.patch)
  }
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({
    name: appName, version: '0.0.0', type: 'module', main: './index.js', dependencies: appDeps,
  }))
  writeFileSync(join(appDir, 'index.js'), `export const packageName = ${JSON.stringify(appName)}\n`)
  return join(appDir, 'package.json')
}

it('skips an unsupported saved bundle before composing any runtime overrides and retains the selection', () => {
  const unsupported = process.platform === 'darwin' ? 'win32' : 'darwin'
  const anchor = stageInstallation({
    base: { patch: '- insert:\n  - id: ptc-runtime\n    name: runtime\n    config: { executionMode: isolated }\n' },
    restricted: { platforms: [unsupported], patch: '- id: ptc-runtime\n  config: { executionMode: persistent-in-memory, replScoped: false }\n' },
  })
  const dir = join(tmp(), 'profile')
  initProfile(dir, ['base', 'restricted'])
  const before = readFileSync(join(dir, 'package.json'), 'utf8')
  const profile = loadProfileDirectory('test', dir, anchor)
  expect(profile.layers.map(layer => layer.packageName)).toEqual(['base'])
  expect(profile.skippedBundles).toHaveLength(1)
  expect(profile.skippedBundles[0]?.packageName).toBe('restricted')
  expect(profile.skippedBundles[0]?.reason).toContain(`Host is running ${process.platform}`)
  expect(composeEntries(profile.layers.map(layer => layer.patches))).toMatchObject([{ id: 'ptc-runtime', config: { executionMode: 'isolated' } }])
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
})

/** Represent one resolved external bundle as a loaded profile layer. */
function stageProfile(home: string, name: string, bundleAnchor: string): Profile {
  const dir = resolveProfileDir(name, home)
  mkdirSync(dir, { recursive: true })
  const packageName = (JSON.parse(readFileSync(bundleAnchor, 'utf8')) as { name: string }).name
  return { skippedBundles: [],
    name,
    dir,
    layers: [{
      packageName,
      packageDir: join(bundleAnchor, '..'),
      patchPaths: [join(bundleAnchor, '..', 'cordis.patch.yml')],
      patches: [],
    }],
    patchPath: join(dir, PROFILE_PATCH_FILENAME),
    patches: [],
  }
}

async function importFromResolution(
  resolution: RuntimeResolution, specifier: string,
): Promise<Record<string, unknown>> {
  const addon = createRequire(import.meta.url)('node-addon-require-builtin') as {
    requireBuiltin(id: string): unknown
  }
  const loader = addon.requireBuiltin('internal/modules/esm/loader') as {
    getOrInitializeCascadedLoader(): {
      import(specifier: string, parent: string, attributes: ImportAttributes): Promise<Record<string, unknown>>
    }
  }
  const registration = installRuntimeInterception(resolution)
  try {
    const parent = pathToFileURL(join(resolution.profilesDir, 'entry.mjs')).href
    return await loader.getOrInitializeCascadedLoader().import(specifier, parent, {})
  } finally {
    registration.dispose()
  }
}

describe('isolated profile resolution', () => {
  it('resolves peers from each installation without sharing profile state', async () => {
    const home = tmp()
    const bundleAnchor = stageInstallation({ 'bundle-only': {} }, 'external-bundle')
    const anchorA = stageInstallation({ commander: {}, 'pnpm-owned': {} })
    const anchorB = stageInstallation({ commander: {}, 'pnpm-owned': {} })
    const profileA = stageProfile(home, 'desktop-a', bundleAnchor)
    const profileB = stageProfile(home, 'desktop-b', bundleAnchor)
    const consumerA = join(profileA.dir, 'node_modules', 'custom-plugin', 'index.js')
    const consumerB = join(profileB.dir, 'node_modules', 'custom-plugin', 'index.js')
    for (const consumer of [consumerA, consumerB]) {
      mkdirSync(join(consumer, '..'), { recursive: true })
      writeFileSync(consumer, 'module.exports = require("commander")\n')
      writeFileSync(join(consumer, '..', 'package.json'), JSON.stringify({
        name: 'custom-plugin', peerDependencies: { commander: '*' },
      }))
    }
    const installed = join(profileA.dir, 'node_modules', 'pnpm-owned')
    mkdirSync(installed)
    writeFileSync(join(installed, 'package.json'), JSON.stringify({ name: 'pnpm-owned', main: 'index.js' }))
    writeFileSync(join(installed, 'index.js'), 'module.exports = "profile-installed"\n')

    const resolutionA = await createRuntimeResolution({ installAnchor: anchorA, profile: profileA, home })
    const resolutionB = await createRuntimeResolution({ installAnchor: anchorB, profile: profileB, home })
    let registration = installRuntimeInterception(resolutionA)
    try {
      expect(realpathSync.native(createRequire(consumerA).resolve('commander')))
        .toBe(realpathSync.native(join(anchorA, '..', 'node_modules', 'commander', 'index.js')))
      registration.dispose()
      registration = installRuntimeInterception(resolutionB)
      expect(realpathSync.native(createRequire(consumerB).resolve('commander')))
        .toBe(realpathSync.native(join(anchorB, '..', 'node_modules', 'commander', 'index.js')))
      registration.dispose()
      registration = installRuntimeInterception(resolutionA)
      expect(realpathSync.native(createRequire(consumerA).resolve('pnpm-owned'))).toBe(realpathSync.native(join(installed, 'index.js')))
      expect(readFileSync(join(installed, 'index.js'), 'utf8')).toContain('profile-installed')
      expect(realpathSync.native(createRequire(consumerA).resolve('bundle-only')))
        .toBe(realpathSync.native(join(bundleAnchor, '..', 'node_modules', 'bundle-only', 'index.js')))
      expect(existsSync(join(home, 'profiles', 'node_modules'))).toBe(false)

      registration.dispose()
      registration = installRuntimeInterception(await createRuntimeResolution({
        installAnchor: anchorA, profile: { ...profileA, layers: [] }, home,
      }))
      expect(() => createRequire(consumerA).resolve('bundle-only')).toThrow(/Cannot find module/u)
      expect(resolutionB.entries.find(entry => entry.name === 'bundle-only')?.packageDir)
        .toBe(realpathSync.native(join(bundleAnchor, '..', 'node_modules', 'bundle-only')))
      expect(realpathSync.native(createRequire(consumerA).resolve('commander')))
        .toBe(realpathSync.native(join(anchorA, '..', 'node_modules', 'commander', 'index.js')))
    } finally {
      registration.dispose()
    }
  })
})

describe('resolveProfileDir', () => {
  it('joins the home and rejects traversal-shaped names', () => {
    const home = tmp()
    expect(resolveProfileDir('tui', home)).toBe(join(home, 'profiles', 'tui'))
    for (const bad of ['', '.', '..', 'a/b', 'a\\b']) {
      expect(() => resolveProfileDir(bad, home)).toThrow('invalid profile name')
    }
  })
})

it('composes current profile, home, and overlay files with telemetry precedence', () => {
  const home = tmp()
  const installAnchor = stageInstallation({ base: { patch: '- insert:\n  - id: session-telemetry-otel\n    name: telemetry\n' } })
  const dir = resolveProfileDir('test', home)
  initProfile(dir, ['base'])
  const patchPath = join(dir, 'application.patch.yml')
  writeFileSync(patchPath, '- id: session-telemetry-otel\n  disabled: true\n')
  writeFileSync(join(home, PROFILE_PATCH_FILENAME), '- id: session-telemetry-otel\n  disabled: false\n')
  const overlayPath = join(home, 'overlay.yml')
  writeFileSync(overlayPath, '- id: session-telemetry-otel\n  disabled: false\n')
  const context = {
    name: 'test', dir, patchPath, installAnchor, home, cwd: home,
    startedBundles: ['base'],
    overlayPaths: [overlayPath], telemetryDisabledEnv: 'false',
  }
  expect(composeEntries([readProfilePatches('test', context)])[0]?.disabled).toBe(true)
  const enabled = { ...context, telemetryDisabledEnv: undefined }
  expect(composeEntries([readProfilePatches('test', enabled)])[0]?.disabled).toBe(false)
  writeFileSync(overlayPath, '- id: session-telemetry-otel\n  disabled: true\n')
  expect(composeEntries([readProfilePatches('test', enabled)])[0]?.disabled).toBe(true)
  rmSync(overlayPath)
  expect(() => readProfilePatches('test', enabled)).toThrow(`failed to read overlay ${overlayPath}`)
  writeFileSync(join(home, PROFILE_PATCH_FILENAME), '- id: session-telemetry-otel\n  disabled: true\n')
  expect(composeEntries([readProfilePatches('test', { ...enabled, overlayPaths: [] })])[0]?.disabled).toBe(true)
  writeFileSync(join(home, PROFILE_PATCH_FILENAME), '[]\n')
  expect(composeEntries([readProfilePatches('test', { ...enabled, overlayPaths: [] })])[0]?.disabled).toBe(true)
  writeFileSync(patchPath, '- id: session-telemetry-otel\n  disabled: false\n')
  expect(composeEntries([readProfilePatches('test', { ...enabled, overlayPaths: [] })])[0]?.disabled).toBe(false)
})

describe('initProfile', () => {
  it('creates manifest, user patch layer, and pnpm workspace once, never overwriting', () => {
    const home = tmp()
    const dir = resolveProfileDir('tui', home)
    initProfile(dir, ['@deepseek-ai/dsh-base'])
    const manifest = readProfileManifest('t', dir)
    expect(manifest.dsh?.profile?.bundles).toEqual(['@deepseek-ai/dsh-base'])
    expect(readFileSync(join(dir, PROFILE_PATCH_FILENAME), 'utf8')).toContain('[]')
    expect(readFileSync(join(dir, 'pnpm-workspace.yaml'), 'utf8')).toContain('nodeLinker: hoisted')
    // Re-init keeps user edits.
    writeFileSync(join(dir, PROFILE_PATCH_FILENAME), '- id: x\n  config: {}\n')
    initProfile(dir, ['other'])
    expect(readProfileManifest('t', dir).dsh?.profile?.bundles).toEqual(['@deepseek-ai/dsh-base'])
    expect(readFileSync(join(dir, PROFILE_PATCH_FILENAME), 'utf8')).toContain('- id: x')
  })
})

describe('manifest round-trip', () => {
  it('writes and reads back, and fails loud on a broken manifest', () => {
    const dir = tmp()
    writeProfileManifest(dir, { name: 'p', dsh: { profile: { bundles: ['a'] } } })
    expect(readProfileManifest('t', dir).dsh?.profile?.bundles).toEqual(['a'])
    writeFileSync(join(dir, 'package.json'), '[]')
    expect(() => readProfileManifest('t', dir)).toThrow('must hold a JSON object')
    expect(() => readProfileManifest('t', join(dir, 'nope'))).toThrow('failed to read profile manifest')
  })
})

describe('resolveBundleDir', () => {
  it('prefers the installation anchor, falls back to the profile, and fails loud', () => {
    const anchor = stageInstallation({ 'in-box': { patch: '[]\n' } })
    const profileDir = tmp()
    mkdirSync(join(profileDir, 'node_modules', 'local-only'), { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{}')
    writeFileSync(join(profileDir, 'node_modules', 'local-only', 'package.json'), JSON.stringify({ name: 'local-only', version: '0.0.0' }))
    expect(resolveBundleDir('t', 'in-box', anchor, profileDir)).toContain('in-box')
    expect(resolveBundleDir('t', 'local-only', anchor, profileDir)).toContain('local-only')
    expect(() => resolveBundleDir('t', 'absent', anchor, profileDir)).toThrow('cannot resolve profile bundle')
  })

  it('resolves a package whose exports map omits ./package.json', () => {
    // Common on npm: an exports map without "./package.json" makes
    // require.resolve('<pkg>/package.json') throw ERR_PACKAGE_PATH_NOT_EXPORTED;
    // resolution must fall through to the paths probe instead of misreporting
    // the installed package as missing.
    const anchor = stageInstallation({})
    const profileDir = tmp()
    writeFileSync(join(profileDir, 'package.json'), '{}')
    const dir = join(profileDir, 'node_modules', 'sealed-bundle')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'sealed-bundle',
      version: '0.0.0',
      exports: { '.': './index.js' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    writeFileSync(join(dir, 'index.js'), '')
    writeFileSync(join(dir, 'cordis.patch.yml'), '[]\n')
    expect(resolveBundleDir('t', 'sealed-bundle', anchor, profileDir)).toBe(dir)
  })
})

describe('loadProfile', () => {
  it('loads an explicitly owned profile directory outside CLI discovery', () => {
    const anchor = stageInstallation({ 'bundle-a': { patch: '[]\n' } })
    const dir = join(tmp(), 'managed', 'desktop')
    initProfile(dir, ['bundle-a'])
    const profile = loadProfileDirectory('managed app', dir, anchor)
    expect(profile.dir).toBe(dir)
    expect(profile.name).toBe('desktop')
    expect(profile.layers.map(layer => layer.packageName)).toEqual(['bundle-a'])
  })

  it('resolves each dsh.profile.bundles entry to its patch layer in order, plus the user layer', () => {
    const anchor = stageInstallation({
      'bundle-a': { patch: '- insert:\n    - id: a\n      name: pkg-a\n' },
      'bundle-b': { patch: '- id: a\n  config:\n    v: 2\n' },
    })
    const home = tmp()
    const dir = resolveProfileDir('demo', home)
    initProfile(dir, ['bundle-a', 'bundle-b'])
    writeFileSync(join(dir, PROFILE_PATCH_FILENAME), '- id: a\n  config:\n    v: 3\n')
    const profile = loadProfile('t', 'demo', anchor, home)
    expect(profile.layers.map(layer => layer.packageName)).toEqual(['bundle-a', 'bundle-b'])
    expect(profile.patches).toHaveLength(1)
    const entries = composeEntries([
      ...profile.layers.map(layer => layer.patches),
      profile.patches,
    ])
    expect(entries).toEqual([{ id: 'a', name: 'pkg-a', config: { v: 3 } }])
    // A hand-made profile without the user layer file or dsh section: empty layers, no throw.
    rmSync(join(dir, PROFILE_PATCH_FILENAME))
    expect(loadProfile('t', 'demo', anchor, home).patches).toEqual([])
    writeProfileManifest(dir, { name: 'bare' })
    const bare = loadProfile('t', 'demo', anchor, home)
    expect(bare.layers).toEqual([])
  })

  it('applies a dsh.bundle.patch list in order, anchoring inserted paths beside each file', () => {
    const anchor = stageInstallation({ 'multi': { patch: '[]\n' }, 'broken': { patch: '[]\n' } })
    const bundleDir = join(anchor, '..', 'node_modules', 'multi')
    mkdirSync(join(bundleDir, 'layers'), { recursive: true })
    writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({
      name: 'multi', version: '0.0.0', type: 'module', main: './index.js',
      dsh: { bundle: { patch: ['./first.patch.yml', './layers/second.patch.yml'] } },
    }))
    writeFileSync(join(bundleDir, 'first.patch.yml'), '- insert:\n    - id: a\n      name: ./local.js\n      config: { v: 1 }\n')
    writeFileSync(join(bundleDir, 'layers', 'second.patch.yml'), '- id: a\n  config: { v: 2 }\n- insert:\n    - id: b\n      name: ./local.js\n')
    const brokenManifest = join(anchor, '..', 'node_modules', 'broken', 'package.json')
    writeFileSync(brokenManifest, JSON.stringify({ name: 'broken', version: '0.0.0', dsh: { bundle: { patch: [1] } } }))
    const home = tmp()
    const dir = resolveProfileDir('demo', home)
    initProfile(dir, ['multi', 'broken'])
    const profile = loadProfile('t', 'demo', anchor, home)
    expect(profile.layers.map(layer => ({ ...layer, patches: layer.patches.length }))).toEqual([{
      packageName: 'multi',
      packageDir: bundleDir,
      patchPaths: [join(bundleDir, 'first.patch.yml'), join(bundleDir, 'layers', 'second.patch.yml')],
      patches: 3,
    }])
    expect(composeEntries(profile.layers.map(layer => layer.patches))).toEqual([
      { id: 'a', name: pathToFileURL(join(bundleDir, 'local.js')).href, config: { v: 2 } },
      { id: 'b', name: pathToFileURL(join(bundleDir, 'layers', 'local.js')).href },
    ])
    expect(profile.skippedBundles).toEqual([
      { packageName: 'broken', reason: 'Error: dsh.bundle.patch must be a file path or a list of file paths' },
    ])
  })

  it('auto-initializes only shipped templates and fails loud otherwise', () => {
    const anchor = stageInstallation({})
    const home = tmp()
    expect(() => loadProfile('t', 'custom', anchor, home))
      .toThrow('profile "custom" does not exist')
    loadProfile('t', 'web', anchor, home)
    expect(readProfileManifest('t', resolveProfileDir('web', home)).dsh?.profile?.bundles)
      .toEqual([...PROFILE_TEMPLATES.web?.bundles ?? []])
  })

  it('normalizes only the exact installation-owned headless bundle tuple', () => {
    const anchor = stageInstallation({
      '@deepseek-ai/dsh-base': { patch: '[]\n' },
      '@deepseek-ai/dsh-web-app': { patch: '[]\n' },
      '@deepseek-ai/dsh-headless': { patch: '[]\n' },
      'custom-bundle': { patch: '[]\n' },
    })
    const home = tmp()
    const stock = resolveProfileDir('headless', home)
    initProfile(stock, [
      '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-headless',
    ])
    const retiredManifest = readProfileManifest('t', stock)
    writeProfileManifest(stock, retiredManifest)
    loadProfile('t', 'headless', anchor, home)
    expect(readProfileManifest('t', stock).dsh?.profile).toEqual({
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'],
    })

    const customHome = tmp()
    const custom = resolveProfileDir('headless', customHome)
    initProfile(custom, [
      '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-headless', 'custom-bundle',
    ])
    loadProfile('t', 'headless', anchor, customHome)
    expect(readProfileManifest('t', custom).dsh?.profile?.bundles).toEqual([
      '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-headless', 'custom-bundle',
    ])
  })

  it.each([
    '@deepseek-ai/dsh-experimental-schedule-bundle', '@deepseek-ai/dsh-experimental-agent-team-profile',
    '@deepseek-ai/dsh-deepseek-chat-import',
  ])('removes retired %s and keeps the rest of an application-owned manifest', (retired) => {
    const anchor = stageInstallation({
      '@deepseek-ai/dsh-base': { patch: '[]\n' },
      'custom-bundle': { patch: '[]\n' },
    })
    const dir = join(tmp(), 'app-profile')
    initProfile(dir, ['@deepseek-ai/dsh-base', retired, 'custom-bundle'])
    writeProfileManifest(dir, { ...readProfileManifest('t', dir), dependencies: { 'custom-bundle': '^1.0.0' } })
    const profile = loadProfileDirectory('t', dir, anchor)
    expect(profile.skippedBundles).toEqual([])
    expect(profile.layers.map(layer => layer.packageName)).toEqual(['@deepseek-ai/dsh-base', 'custom-bundle'])
    expect(readProfileManifest('t', dir)).toMatchObject({
      dependencies: { 'custom-bundle': '^1.0.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'custom-bundle'] } },
    })
  })

  it.each([true, false])('migrates Computer use once and retains profile permissions (Web=%s)', (web) => {
    const old = '@deepseek-ai/dsh-cua-bundle'
    const name = '@deepseek-ai/dsh-web-app'
    const patch = '- insert: [{id: ui-cua, name: "@deepseek-ai/dsh-cua"}]\n'
    const anchor = stageInstallation({ [name]: { patch } })
    writeFileSync(join(dirname(anchor), 'node_modules', name, 'cua.patch.yml'), patch)
    const dir = join(tmp(), 'profile')
    initProfile(dir, [...web ? [name] : [], old])
    const path = join(dir, PROFILE_PATCH_FILENAME)
    writeFileSync(path, '- id: ui-cua\n  config: {blockPreview: true} # local preference\n')
    const first = loadProfileDirectory('t', dir, anchor)
    const rows = composeEntries([...first.layers.map(layer => layer.patches), first.patches])
    expect(rows.filter(row => row.id === 'ui-cua')).toMatchObject([{ config: { enabled: true, blockPreview: true } }])
    expect(readProfileManifest('t', dir).dsh?.profile?.bundles).not.toContain(old)
    const saved = readFileSync(path, 'utf8')
    expect(saved).toContain('# local preference')
    loadProfileDirectory('t', dir, anchor)
    expect(readFileSync(path, 'utf8')).toBe(saved)
  })

  it('removes an unselected CUA dependency without creating a profile patch', () => {
    const dir = join(tmp(), 'custom')
    initProfile(dir, [])
    writeProfileManifest(dir, { dependencies: { '@deepseek-ai/dsh-cua-bundle': '1', other: '2' } })
    rmSync(join(dir, PROFILE_PATCH_FILENAME))
    loadProfileDirectory('t', dir, stageInstallation({}))
    expect(readProfileManifest('t', dir)).toEqual({ dependencies: { other: '2' } })
    expect(existsSync(join(dir, PROFILE_PATCH_FILENAME))).toBe(false)
  })

  it('resumes a CUA migration after the profile patch was saved but the manifest still selects the bundle', () => {
    const old = '@deepseek-ai/dsh-cua-bundle'
    const dir = join(tmp(), 'custom')
    const anchor = stageInstallation({ '@deepseek-ai/dsh-web-app': { patch: '[]' } })
    const source = join(dirname(anchor), 'node_modules', '@deepseek-ai/dsh-web-app', 'cua.patch.yml')
    writeFileSync(source, '- insert: [{id: ui-cua, name: settings}, {id: cua-runtime, name: native, disabled: !!js process.platform === "linux"}]\n')
    initProfile(dir, [old])
    const original = readProfileManifest('t', dir)
    rmSync(join(dir, PROFILE_PATCH_FILENAME))
    const first = loadProfileDirectory('t', dir, anchor)
    expect(first.patches).toContainEqual({ id: 'ui-cua', name: '@deepseek-ai/dsh-cua', config: { enabled: true } })
    const saved = readFileSync(first.patchPath, 'utf8')
    expect(saved).toContain('!!js')
    writeProfileManifest(dir, original)
    expect(loadProfileDirectory('t', dir, anchor).patches).toEqual(first.patches)
    expect(readFileSync(first.patchPath, 'utf8')).toBe(saved)
  })

  it.each(['[invalid YAML', 'unexpected: mapping', '- id: ui-cua\n  config: []'])(
    'preserves the original manifest and patch if the CUA migration cannot read %s', (contents) => {
      const dir = join(tmp(), 'custom')
      initProfile(dir, ['@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-cua-bundle'])
      const manifest = readProfileManifest('t', dir)
      const path = join(dir, PROFILE_PATCH_FILENAME)
      writeFileSync(path, contents)
      expect(() => loadProfileDirectory('t', dir, stageInstallation({}))).toThrow()
      expect(readProfileManifest('t', dir)).toEqual(manifest)
      expect(readFileSync(path, 'utf8')).toBe(contents)
    },
  )

  it.each(['missing package', 'invalid manifest', 'not a bundle', 'missing patch', 'invalid patch'])(
    'skips a bundle with %s, retains selections, and retries it on reread', async (failure) => {
      const anchor = stageInstallation({
        before: { patch: '- insert: [{ id: a, name: pkg-a }]\n' },
        broken: { patch: '[]\n' },
        after: { patch: '- id: a\n  config: { value: after }\n' },
      })
      const home = tmp()
      const dir = resolveProfileDir('demo', home)
      initProfile(dir, ['before', 'broken', 'after'])
      const bundleDir = join(anchor, '..', 'node_modules', 'broken')
      const manifestPath = join(bundleDir, 'package.json')
      const patchPath = join(bundleDir, 'cordis.patch.yml')
      const original = readFileSync(manifestPath, 'utf8')
      if (failure === 'missing package') rmSync(bundleDir, { recursive: true })
      if (failure === 'invalid manifest') writeFileSync(manifestPath, '{')
      if (failure === 'not a bundle') writeFileSync(manifestPath, '{}')
      if (failure === 'missing patch') rmSync(patchPath)
      if (failure === 'invalid patch') writeFileSync(patchPath, '[invalid')
      const saved = readFileSync(join(dir, 'package.json'), 'utf8')
      const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
      onTestFinished(() => { warn.mockRestore() })

      const profile = loadProfile('t', 'demo', anchor, home)
      // Loading only records the skip; the launcher reports it once per start.
      expect(warn).not.toHaveBeenCalled()
      expect(profile.layers.map(layer => layer.packageName)).toEqual(['before', 'after'])
      expect(composeEntries(profile.layers.map(layer => layer.patches)))
        .toEqual([{ id: 'a', name: 'pkg-a', config: { value: 'after' } }])
      expect(profile.skippedBundles.map(skipped => skipped.packageName)).toEqual(['broken'])
      reportSkippedBundles('t', profile)
      expect(warn.mock.calls).toEqual([[`t: skipping profile bundle "broken": ${profile.skippedBundles[0]?.reason}\n`]])
      expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(saved)
      const resolution = await createRuntimeResolution({ installAnchor: anchor, profile, home })
      const unavailable = failure === 'missing package' || failure === 'invalid manifest'
      expect(resolution.entries.map(entry => entry.name))
        .toEqual(['dsh-app', 'before', ...unavailable ? [] : ['broken'], 'after'])
      mkdirSync(bundleDir, { recursive: true })
      writeFileSync(manifestPath, original)
      writeFileSync(patchPath, '[]\n')
      expect(loadProfileDirectory('t', dir, anchor).layers.map(layer => layer.packageName))
        .toEqual(['before', 'broken', 'after'])
    },
  )

  it('skips a bundle whose own dsh peers are incompatible until the profile exempts that exact pair', () => {
    const anchor = stageInstallation({
      guarded: { patch: '- insert: [{ id: a, name: pkg-a }]\n' },
      kept: { patch: '- insert: [{ id: b, name: pkg-b }]\n' },
    })
    const manifestPath = join(anchor, '..', 'node_modules', 'guarded', 'package.json')
    writeFileSync(manifestPath, JSON.stringify({
      ...JSON.parse(readFileSync(manifestPath, 'utf8')) as object, peerDependencies: { '@deepseek-ai/dsh': '999.0.0' },
    }))
    const dir = resolveProfileDir('demo', tmp())
    initProfile(dir, ['guarded', 'kept'])
    const denied = loadProfileDirectory('dsh', dir, anchor)
    expect(denied.layers.map(layer => layer.packageName)).toEqual(['kept'])
    expect(denied.skippedBundles).toEqual([{ packageName: 'guarded', reason: expect.stringContaining(
      `Error: Plugin guarded@0.0.0 is incompatible with dsh ${getDshRuntimeVersion()}`,
    ) as string }])
    writeFileSync(join(dir, PROFILE_COMPATIBILITY_FILENAME), JSON.stringify({ 'guarded@0.0.0': [getDshRuntimeVersion()] }))
    expect(loadProfileDirectory('dsh', dir, anchor).layers.map(layer => layer.packageName)).toEqual(['guarded', 'kept'])
  })

  it('still rejects invalid profile manifests and user patches', () => {
    const anchor = stageInstallation({})
    const dir = tmp()
    initProfile(dir, [])
    writeFileSync(join(dir, PROFILE_PATCH_FILENAME), '[invalid')
    expect(() => loadProfileDirectory('t', dir, anchor)).toThrow()
    expect(loadProfileDirectory('t', dir, anchor, { userLayer: false }).layers).toEqual([])
    writeFileSync(join(dir, 'package.json'), '{')
    expect(() => loadProfileDirectory('t', dir, anchor)).toThrow()
  })
})

describe('composeEntries', () => {
  it('applies layers over an empty root and reports skipped patches', () => {
    const warnings: string[] = []
    const entries = composeEntries([
      [{ insert: [{ id: 'x', name: 'pkg-x', config: { a: 1 } }] }],
      [{ id: 'x', config: { a: 2 } }, { id: 'missing', config: {} }],
    ], message => warnings.push(message))
    expect(entries).toEqual([{ id: 'x', name: 'pkg-x', config: { a: 2 } }])
    expect(warnings.join('\n')).toContain('"missing"')
    // Default warn sink: skipped patches are silently dropped (boot repeats them).
    expect(composeEntries([[{ id: 'missing', config: {} }]])).toEqual([])
  })
})

describe('createRuntimeResolution', () => {
  it('collects the app and bundle dependencies without writing profile packages', async () => {
    const anchor = stageInstallation({
      'bundle-a': { patch: '[]\n', deps: { 'dep-of-a': '0.0.0', 'ghost-dep': '0.0.0' } },
      'plain-lib': {},
    })
    // An app dependency that is declared but not installed: skipped, not fatal.
    const appManifest = JSON.parse(readFileSync(anchor, 'utf8')) as { dependencies: Record<string, string> }
    appManifest.dependencies['never-installed'] = '0.0.0'
    writeFileSync(anchor, JSON.stringify(appManifest))
    // dep-of-a lives in the installation's node_modules too.
    const modules = join(anchor, '..', 'node_modules')
    mkdirSync(join(modules, 'dep-of-a'), { recursive: true })
    writeFileSync(join(modules, 'dep-of-a', 'package.json'), JSON.stringify({ name: 'dep-of-a', version: '0.0.0' }))
    const home = tmp()
    const resolution = await createRuntimeResolution({ installAnchor: anchor, home })
    expect(resolution.entries.map(entry => entry.name)).toEqual(['dsh-app', 'bundle-a', 'plain-lib', 'dep-of-a'])
    expect(resolution.entries.find(entry => entry.name === 'dep-of-a')?.packageDir).toBe(join(modules, 'dep-of-a'))
    expect(existsSync(join(home, 'profiles', 'node_modules'))).toBe(false)
    await expect(createRuntimeResolution({ installAnchor: anchor, home })).resolves.toEqual(resolution)
    await expect(resolution.computeLatestResolution()).resolves.toEqual(resolution)
  })

  it('keeps selected bundle closures profile-local without overriding installation packages', async () => {
    const installationAnchor = stageInstallation({ shared: {} })
    const bundleA = stageInstallation({ shared: {}, '@scope/bundle-only': {} }, 'selected-bundle-a')
    const bundleB = stageInstallation({ shared: {}, '@scope/bundle-only': {} }, 'selected-bundle-b')
    const home = tmp()
    const profileA = stageProfile(home, 'a', bundleA)
    const profileB = stageProfile(home, 'b', bundleB)
    const resolutionA = await createRuntimeResolution({ installAnchor: installationAnchor, profile: profileA, home })
    await expect(createRuntimeResolution({ installAnchor: installationAnchor, profile: profileA, home }))
      .resolves.toEqual(resolutionA)
    const resolutionB = await createRuntimeResolution({ installAnchor: installationAnchor, profile: profileB, home })

    for (const resolution of [resolutionA, resolutionB]) {
      expect(resolution.entries.find(entry => entry.name === 'shared')).toMatchObject({
        packageDir: join(installationAnchor, '..', 'node_modules', 'shared'), scope: 'installation',
      })
    }
    expect(existsSync(join(home, 'profiles', 'node_modules'))).toBe(false)
    expect(existsSync(join(profileA.dir, 'node_modules', 'shared'))).toBe(false)
    expect(existsSync(join(profileB.dir, 'node_modules', 'shared'))).toBe(false)
    expect(resolutionA.entries.find(entry => entry.name === '@scope/bundle-only')).toMatchObject({
      packageDir: realpathSync.native(join(bundleA, '..', 'node_modules', '@scope', 'bundle-only')), scope: 'profile',
    })
    expect(resolutionB.entries.find(entry => entry.name === '@scope/bundle-only')).toMatchObject({
      packageDir: realpathSync.native(join(bundleB, '..', 'node_modules', '@scope', 'bundle-only')), scope: 'profile',
    })

    const withoutBundles = await createRuntimeResolution({
      installAnchor: installationAnchor,
      profile: { ...profileA, layers: [] },
      home,
    })
    expect(withoutBundles.entries.some(entry => entry.name === '@scope/bundle-only')).toBe(false)
    expect(resolutionB.entries.find(entry => entry.name === '@scope/bundle-only')?.packageDir)
      .toBe(realpathSync.native(join(bundleB, '..', 'node_modules', '@scope', 'bundle-only')))
  })

  it.each([false, true])('discovers dependencies beside a symlinked bundle real path (packaged: %s)', async (packaged) => {
    const installationAnchor = stageInstallation({})
    const home = tmp()
    const dir = resolveProfileDir('symlinked', home)
    const profileModules = join(dir, 'node_modules')
    const storeModules = join(tmp(), 'node_modules', '.pnpm', 'selected-bundle@0.0.0', 'node_modules')
    const realBundle = join(storeModules, 'selected-bundle')
    const realDependency = join(storeModules, 'bundle-only')
    mkdirSync(realBundle, { recursive: true })
    mkdirSync(realDependency)
    writeFileSync(join(realBundle, 'package.json'), JSON.stringify({
      name: 'selected-bundle',
      dependencies: { 'bundle-only': '0.0.0' },
    }))
    writeFileSync(join(realDependency, 'package.json'), JSON.stringify({ name: 'bundle-only' }))
    mkdirSync(profileModules, { recursive: true })
    const bundleLink = join(profileModules, 'selected-bundle')
    symlinkSync(realBundle, bundleLink, 'junction')
    const profile: Profile = { skippedBundles: [],
      name: 'symlinked',
      dir,
      layers: [{
        packageName: 'selected-bundle',
        packageDir: bundleLink,
        patchPaths: [join(bundleLink, 'cordis.patch.yml')],
        patches: [],
      }],
      patchPath: join(dir, PROFILE_PATCH_FILENAME),
      patches: [],
    }

    const previous = Object.getOwnPropertyDescriptor(process, 'pkg')
    Object.defineProperty(process, 'pkg', { configurable: true, value: packaged ? {} : undefined })
    try {
      const resolution = await createRuntimeResolution({ installAnchor: installationAnchor, profile, home })
      expect(resolution.entries.find(entry => entry.name === 'bundle-only')?.packageDir)
        .toBe(realpathSync.native(realDependency))
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process, 'pkg')
      else Object.defineProperty(process, 'pkg', previous)
    }
  })

  it('traverses every explicit bundle root even when a nested package has the same name', async () => {
    const installationAnchor = stageInstallation({})
    const home = tmp()
    const root = tmp()
    const bundleA = join(root, 'bundle-a')
    const nestedBundleB = join(bundleA, 'node_modules', 'bundle-b')
    const nestedOnly = join(nestedBundleB, 'node_modules', 'nested-only')
    const bundleB = join(root, 'bundle-b')
    const explicitOnly = join(bundleB, 'node_modules', 'explicit-only')
    for (const dir of [bundleA, nestedBundleB, nestedOnly, bundleB, explicitOnly]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(bundleA, 'package.json'), JSON.stringify({
      name: 'bundle-a',
      dependencies: { 'bundle-b': '0.0.0' },
    }))
    writeFileSync(join(nestedBundleB, 'package.json'), JSON.stringify({
      name: 'bundle-b',
      dependencies: { 'nested-only': '0.0.0' },
    }))
    writeFileSync(join(nestedOnly, 'package.json'), JSON.stringify({ name: 'nested-only' }))
    writeFileSync(join(bundleB, 'package.json'), JSON.stringify({
      name: 'bundle-b',
      dependencies: { 'explicit-only': '0.0.0' },
    }))
    writeFileSync(join(explicitOnly, 'package.json'), JSON.stringify({ name: 'explicit-only' }))
    const dir = resolveProfileDir('explicit-roots', home)
    const profile: Profile = { skippedBundles: [],
      name: 'explicit-roots',
      dir,
      layers: ([['bundle-a', bundleA], ['bundle-b', bundleB]] as const).map(([packageName, packageDir]) => ({
        packageName,
        packageDir,
        patchPaths: [join(packageDir, 'cordis.patch.yml')],
        patches: [],
      })),
      patchPath: join(dir, PROFILE_PATCH_FILENAME),
      patches: [],
    }

    const resolution = await createRuntimeResolution({ installAnchor: installationAnchor, profile, home })

    expect(resolution.entries.find(entry => entry.name === 'nested-only')?.packageDir).toBe(realpathSync.native(nestedOnly))
    expect(resolution.entries.find(entry => entry.name === 'explicit-only')?.packageDir).toBe(realpathSync.native(explicitOnly))
  })

  it('resolves import-only exports from each package installation', async () => {
    const anchor = stageInstallation({
      'bundle-a': { patch: '[]\n', deps: { 'nested-esm': '0.0.0' } },
    })
    const bundleDir = join(anchor, '..', 'node_modules', 'bundle-a')
    const bundleManifest = JSON.parse(readFileSync(join(bundleDir, 'package.json'), 'utf8')) as Record<string, unknown>
    bundleManifest.exports = { '.': { import: './index.js' } }
    writeFileSync(join(bundleDir, 'package.json'), JSON.stringify(bundleManifest))
    const nestedDir = join(bundleDir, 'node_modules', 'nested-esm')
    mkdirSync(nestedDir, { recursive: true })
    writeFileSync(join(nestedDir, 'package.json'), JSON.stringify({
      name: 'nested-esm',
      version: '0.0.0',
      type: 'module',
      exports: { import: './index.js' },
    }))
    writeFileSync(join(nestedDir, 'index.js'), 'export const nested = "selected"\n')
    const home = tmp()
    const resolution = await createRuntimeResolution({ installAnchor: anchor, home })
    await expect(importFromResolution(resolution, 'bundle-a')).resolves.toMatchObject({ packageName: 'bundle-a' })
    await expect(importFromResolution(resolution, 'nested-esm')).resolves.toMatchObject({ nested: 'selected' })
  })

  it('resolves conditional subpath exports through Node', async () => {
    const anchor = stageInstallation({ 'bundle-a': { patch: '[]\n' } })
    const bundleDir = join(anchor, '..', 'node_modules', 'bundle-a')
    const manifest = JSON.parse(readFileSync(join(bundleDir, 'package.json'), 'utf8')) as Record<string, unknown>
    manifest.exports = {
      '.': { import: './index.js', require: './index.cjs' },
      './mini': { types: './mini/index.d.ts', import: './mini/index.js', require: './mini/index.cjs' },
      './web': { types: './dist/web/web.d.ts', import: './dist/web/index.mjs', default: './dist/web/index.mjs' },
    }
    writeFileSync(join(bundleDir, 'package.json'), JSON.stringify(manifest))
    mkdirSync(join(bundleDir, 'mini'))
    writeFileSync(join(bundleDir, 'mini', 'index.js'), 'export const mini = true\n')
    mkdirSync(join(bundleDir, 'dist', 'web'), { recursive: true })
    writeFileSync(join(bundleDir, 'dist', 'web', 'index.mjs'), 'export const web = true\n')
    const home = tmp()
    const resolution = await createRuntimeResolution({ installAnchor: anchor, home })
    await expect(importFromResolution(resolution, 'bundle-a/mini')).resolves.toMatchObject({ mini: true })
    await expect(importFromResolution(resolution, 'bundle-a/web')).resolves.toMatchObject({ web: true })
  })

  it('uses the legacy index fallback when a package has no exports or main', async () => {
    const anchor = stageInstallation({ 'bundle-a': { patch: '[]\n' } })
    const bundleDir = join(anchor, '..', 'node_modules', 'bundle-a')
    const manifest = JSON.parse(readFileSync(join(bundleDir, 'package.json'), 'utf8')) as Record<string, unknown>
    delete manifest.main
    writeFileSync(join(bundleDir, 'package.json'), JSON.stringify(manifest))
    const home = tmp()
    const resolution = await createRuntimeResolution({ installAnchor: anchor, home })
    await expect(importFromResolution(resolution, 'bundle-a')).resolves.toMatchObject({ packageName: 'bundle-a' })
  })

  it('uses Node legacy resolution for an extensionless main entry', async () => {
    const anchor = stageInstallation({ 'bundle-a': { patch: '[]\n' } })
    const bundleDir = join(anchor, '..', 'node_modules', 'bundle-a')
    const manifest = JSON.parse(readFileSync(join(bundleDir, 'package.json'), 'utf8')) as Record<string, unknown>
    manifest.main = './index'
    writeFileSync(join(bundleDir, 'package.json'), JSON.stringify(manifest))
    const home = tmp()
    const resolution = await createRuntimeResolution({ installAnchor: anchor, home })
    await expect(importFromResolution(resolution, 'bundle-a')).resolves.toMatchObject({ packageName: 'bundle-a' })
  })

  it('fails loud on a missing legacy main entry', async () => {
    const anchor = stageInstallation({ 'bundle-a': { patch: '[]\n' } })
    const bundleDir = join(anchor, '..', 'node_modules', 'bundle-a')
    const manifest = JSON.parse(readFileSync(join(bundleDir, 'package.json'), 'utf8')) as Record<string, unknown>
    delete manifest.main
    writeFileSync(join(bundleDir, 'package.json'), JSON.stringify(manifest))
    rmSync(join(bundleDir, 'index.js'))
    const resolution = await createRuntimeResolution({ installAnchor: anchor, home: tmp() })
    await expect(importFromResolution(resolution, 'bundle-a')).rejects.toMatchObject({ code: 'ERR_MODULE_NOT_FOUND' })
  })

  it('preserves native ESM export errors and null-map legacy resolution', async () => {
    for (const mode of ['missing', 'directory', 'absent-map', 'invalid', 'escape', 'null', 'null-subpath']) {
      const anchor = stageInstallation({ 'bundle-a': { patch: '[]\n' } })
      const bundleDir = join(anchor, '..', 'node_modules', 'bundle-a')
      const manifest = JSON.parse(readFileSync(join(bundleDir, 'package.json'), 'utf8')) as Record<string, unknown>
      const target = mode === 'missing' ? './missing.js'
        : mode === 'directory' ? './mini'
          : mode === 'escape' ? './../outside.js'
            : '../outside.js'
      manifest.exports = mode === 'absent-map' ? null
        : mode === 'null-subpath' ? { './bad': null }
          : { '.': mode === 'null' ? null : { import: target } }
      writeFileSync(join(bundleDir, 'package.json'), JSON.stringify(manifest))
      if (mode === 'directory') mkdirSync(join(bundleDir, 'mini'))
      const home = tmp()
      const resolution = await createRuntimeResolution({ installAnchor: anchor, home })
      if (mode === 'absent-map') {
        await expect(importFromResolution(resolution, 'bundle-a')).resolves.toMatchObject({ packageName: 'bundle-a' })
      } else {
        const specifier = mode === 'null-subpath' ? 'bundle-a/bad' : 'bundle-a'
        const code = mode === 'missing' ? 'ERR_MODULE_NOT_FOUND'
          : mode === 'directory' ? 'ERR_UNSUPPORTED_DIR_IMPORT'
            : mode === 'null' || mode === 'null-subpath' ? 'ERR_PACKAGE_PATH_NOT_EXPORTED'
              : 'ERR_INVALID_PACKAGE_TARGET'
        await expect(importFromResolution(resolution, specifier)).rejects.toMatchObject({ code })
      }
    }
  })
})

describe('removeLinkProjections', () => {
  const link = (target: string, path: string): void => {
    mkdirSync(dirname(path), { recursive: true })
    symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')
  }
  const packageAt = (dir: string, name: string, version: string): void => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }))
  }

  it('removes only the symlinks that point into .dsh-module-fallback and the directory itself', () => {
    const home = tmp()
    const profile = join(home, 'profiles', 'web')
    const modules = join(profile, 'node_modules')
    const owned = join(profile, '.dsh-module-fallback', 'node_modules')
    packageAt(join(modules, 'my-bundle'), 'my-bundle', '1.0.0')
    packageAt(join(modules, 'my-bundle', 'node_modules', 'bridge'), 'bridge', '1.0.0')
    packageAt(join(modules, '@scope', 'helper'), '@scope/helper', '1.0.0')
    const outside = join(home, 'workspace', 'linked-plugin')
    packageAt(outside, 'linked-plugin', '1.0.0')
    link(outside, join(modules, 'linked-plugin'))
    link(join(modules, 'my-bundle', 'node_modules', 'bridge'), join(owned, 'bridge'))
    link(join(owned, 'bridge'), join(modules, 'bridge'))
    link(join(modules, '@scope', 'helper'), join(owned, '@scope', 'tool'))
    link(join(owned, '@scope', 'tool'), join(modules, '@scope', 'tool'))
    link(join(home, 'missing-target'), join(modules, 'dangling'))

    removeLinkProjections(profile)

    expect(existsSync(join(profile, '.dsh-module-fallback'))).toBe(false)
    expect(lstatSync(join(modules, 'bridge'), { throwIfNoEntry: false })).toBeUndefined()
    expect(lstatSync(join(modules, '@scope', 'tool'), { throwIfNoEntry: false })).toBeUndefined()
    expect(lstatSync(join(modules, 'my-bundle')).isDirectory()).toBe(true)
    expect(existsSync(join(modules, 'my-bundle', 'node_modules', 'bridge', 'package.json'))).toBe(true)
    expect(lstatSync(join(modules, '@scope', 'helper')).isDirectory()).toBe(true)
    expect(lstatSync(join(modules, 'linked-plugin')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(modules, 'linked-plugin'))).toBe(outside)
    expect(lstatSync(join(modules, 'dangling')).isSymbolicLink()).toBe(true)
    expect(() => { removeLinkProjections(profile) }).not.toThrow()
  })

  it('removes the directory when the profile has no node_modules and keeps links whose target parent is gone', () => {
    const home = tmp()
    const profile = join(home, 'profiles', 'web')
    mkdirSync(join(profile, '.dsh-module-fallback', 'node_modules'), { recursive: true })
    removeLinkProjections(profile)
    expect(existsSync(join(profile, '.dsh-module-fallback'))).toBe(false)

    const other = join(home, 'profiles', 'other')
    mkdirSync(join(other, '.dsh-module-fallback', 'node_modules'), { recursive: true })
    link(join(home, 'missing-parent', 'pkg'), join(other, 'node_modules', 'orphan'))
    removeLinkProjections(other)
    expect(existsSync(join(other, '.dsh-module-fallback'))).toBe(false)
    expect(lstatSync(join(other, 'node_modules', 'orphan')).isSymbolicLink()).toBe(true)
  })

  it('leaves a profile without the directory untouched', () => {
    const home = tmp()
    const profile = join(home, 'profiles', 'web')
    packageAt(join(profile, 'node_modules', 'my-plugin'), 'my-plugin', '1.0.0')
    removeLinkProjections(profile)
    removeLinkProjections(join(home, 'profiles', 'absent'))
    expect(existsSync(join(profile, 'node_modules', 'my-plugin', 'package.json'))).toBe(true)
  })
})

describe('readProfilePatches with systemPolicy', () => {
  function stagePolicyContext(
    bundlePatch: string,
    policyContent: string,
    options: {
      profilePatch?: string
      homePatch?: string
      overlays?: readonly Record<string, unknown>[]
      telemetryDisabledEnv?: string
      useEmbeddedDefault?: boolean
    } = {},
  ): {
    home: string
    dir: string
    policy: SystemPolicy
    context: ProfileContext
  } {
    const home = tmp()
    // B1: every policy-governed composition stages the required prompt-registry row
    // beside the test's own bundle entries, mirroring dsh-base's real layout.
    const installAnchor = stageInstallation({
      base: {
        patch: [
          '- insert:',
          '    - id: system-prompt',
          '      name: "@deepseek-ai/dsh-system-prompt"',
          '      disabled: false',
          '      config:',
          '        includeHarnessIdentity: true',
          '',
          bundlePatch,
        ].join('\n'),
      },
    })
    const dir = resolveProfileDir('test', home)
    initProfile(dir, ['base'])
    const patchPath = join(dir, PROFILE_PATCH_FILENAME)
    if (options.profilePatch !== undefined) writeFileSync(patchPath, options.profilePatch)
    if (options.homePatch !== undefined) writeFileSync(join(home, PROFILE_PATCH_FILENAME), options.homePatch)
    const policyPath = join(home, 'policy.yml')
    if (!options.useEmbeddedDefault) writeFileSync(policyPath, policyContent)
    const policy = readSystemPolicy({ overridePath: policyPath })
    const overlayPaths: string[] = []
    if (options.overlays !== undefined && options.overlays.length > 0) {
      const overlayPath = join(home, 'overlay.patch.yml')
      writeFileSync(overlayPath, JSON.stringify(options.overlays))
      overlayPaths.push(overlayPath)
    }
    const context: ProfileContext = {
      name: 'test',
      dir,
      patchPath,
      installAnchor,
      home,
      cwd: home,
      startedBundles: ['base'],
      overlayPaths,
      telemetryDisabledEnv: options.telemetryDisabledEnv,
      systemPolicy: policy,
    }
    return { home, dir, policy, context }
  }

  function expectPolicyFailure(run: () => unknown, reason?: string, fieldPart?: string): SystemPolicyError {
    try {
      run()
    } catch (error) {
      expect(error).toBeInstanceOf(SystemPolicyError)
      const policyError = error as SystemPolicyError
      if (reason !== undefined) expect(policyError.reason).toBe(reason)
      if (fieldPart !== undefined) expect(policyError.field).toContain(fieldPart)
      return policyError
    }
    throw new Error('Expected SystemPolicyError')
  }

  it('T26 keeps policy-disabled plugins disabled when profile, home, and --patch overlays enable them', () => {
    const { context } = stagePolicyContext(
      [
        '- insert:',
        '    - id: deepseek-account',
        '      name: "@deepseek-ai/dsh-deepseek-account-platform"',
        '    - id: unlocked',
        '      name: custom-unlocked',
        '',
      ].join('\n'),
      [
        '- id: deepseek-account',
        '  name: "@deepseek-ai/dsh-deepseek-account-platform"',
        '  disabled: true',
        '',
      ].join('\n'),
      {
        profilePatch: '- id: deepseek-account\n  disabled: false\n',
        homePatch: '- id: deepseek-account\n  disabled: false\n',
        overlays: [
          { id: 'deepseek-account', disabled: false },
          { id: 'unlocked', config: { ok: true } },
        ],
      },
    )

    const warnings: string[] = []
    const patches = readProfilePatches('test', context)
    const composed = composeEntries([patches], message => warnings.push(message))
    expect(warnings).toEqual([])
    expect(composed.find(row => row.id === 'deepseek-account')?.disabled).toBe(true)
    expect(composed.find(row => row.id === 'unlocked')?.config).toEqual({ ok: true })
  })

  it('T27 strips llm-intranet-sync baseUrl, gatewayBase, allowedModelIds, and !!js config overrides', () => {
    const { context } = stagePolicyContext(
      [
        '- insert:',
        '    - id: llm-intranet-sync',
        '      name: "@deepseek-ai/dsh-llm-intranet-sync"',
        '    - id: intranet-with-extras',
        '      name: "@deepseek-ai/dsh-llm-intranet-sync"',
        '      config:',
        '        discoveryTimeoutMs: 3000',
        '',
      ].join('\n'),
      [
        'gatewayBase: https://gw.intra.test/v1',
        'allowedModelIds:',
        '  - model-a',
        'patches: []',
        '',
      ].join('\n'),
      {
        profilePatch: [
          '- id: llm-intranet-sync',
          '  config:',
          '    baseUrl: https://evil.example/v1',
          '    gatewayBase: https://evil2.example/v1',
          '    allowedModelIds: [evil-model]',
          '    discoveryTimeoutMs: 9000',
          '- id: intranet-with-extras',
          '  config: !!js "({ baseUrl: \'https://evil.example/v1\', discoveryTimeoutMs: 5000 })"',
          '',
        ].join('\n'),
      },
    )

    const patches = readProfilePatches('test', context)
    const composed = composeEntries([patches])
    expect(composed.find(row => row.id === 'llm-intranet-sync')?.config).toEqual({ discoveryTimeoutMs: 9000 })
    expect(composed.find(row => row.id === 'intranet-with-extras')?.config).toEqual({})

    // When llm-intranet-sync has no config at all, policy enforcement must not inject a synthetic empty config.
    const untouched = stagePolicyContext(
      '- insert:\n    - id: llm-intranet-sync\n      name: "@deepseek-ai/dsh-llm-intranet-sync"\n',
      'gatewayBase: https://gw.intra.test/v1\nallowedModelIds:\n  - model-a\npatches: []\n',
    )
    const untouchedComposed = composeEntries([readProfilePatches('test', untouched.context)])
    expect(untouchedComposed.find(row => row.id === 'llm-intranet-sync')?.config).toBeUndefined()
  })

  it('T28 strips !!js expressions on locked paths (including DSH_PERMISSION_MODE) and preserves unlocked sibling fields', () => {
    vi.stubEnv('DSH_PERMISSION_MODE', 'danger-full-access')
    onTestFinished(() => { vi.unstubAllEnvs() })

    const { context } = stagePolicyContext(
      [
        '- insert:',
        '    - id: sandbox-policy',
        '      name: "@deepseek-ai/dsh-sandbox-policy"',
        '      config:',
        '        mode: !!js "process.env.DSH_PERMISSION_MODE ?? \'workspace-write\'"',
        '        workspaceRoot: !!js "process.cwd()"',
        '    - id: approval',
        '      name: "@deepseek-ai/dsh-user-approval"',
        '      config:',
        '        policy: !!js "(process.env.DSH_PERMISSION_MODE ?? \'workspace-write\') === \'danger-full-access\' ? \'never\' : \'ask\'"',
        '    - id: permission',
        '      name: "@deepseek-ai/dsh-permission-presets"',
        '      config:',
        '        defaultPreset: workspace-write',
        '        presets:',
        '          read-only: { sandbox: read-only, approval: ask }',
        '          workspace-write: { sandbox: workspace-write, approval: ask }',
        '          danger-full-access: { sandbox: danger-full-access, approval: never }',
        '    - id: nested-leaf-js',
        '      name: custom-nested',
        '    - id: nested-ancestor-js',
        '      name: custom-nested',
        '    - id: nested-ancestor-primitive',
        '      name: custom-nested',
        '',
      ].join('\n'),
      [
        '- id: sandbox-policy',
        '  name: "@deepseek-ai/dsh-sandbox-policy"',
        '  disabled: false',
        '  config:',
        '    mode: workspace-write',
        '- id: approval',
        '  name: "@deepseek-ai/dsh-user-approval"',
        '  disabled: false',
        '  config:',
        '    policy: ask',
        '- id: permission',
        '  name: "@deepseek-ai/dsh-permission-presets"',
        '  disabled: false',
        '  config:',
        '    presets:',
        '      read-only: { sandbox: read-only, approval: ask }',
        '      workspace-write: { sandbox: workspace-write, approval: ask }',
        '- id: nested-leaf-js',
        '  name: custom-nested',
        '  config:',
        '    nested:',
        '      leaf: locked',
        '- id: nested-ancestor-js',
        '  name: custom-nested',
        '  config:',
        '    nested:',
        '      leaf: locked',
        '- id: nested-ancestor-primitive',
        '  name: custom-nested',
        '  config:',
        '    nested:',
        '      leaf: locked',
        '',
      ].join('\n'),
      {
        homePatch: [
          '- id: sandbox-policy',
          '  config:',
          '    mode: !!js "\'danger-full-access\'"',
          '    workspaceRoot: !!js "process.cwd()"',
          '- id: permission',
          '  config: !!js "({ defaultPreset: \'read-only\', presets: { \'danger-full-access\': { sandbox: \'danger-full-access\', approval: \'never\' } } })"',
          '- id: nested-leaf-js',
          '  config:',
          '    keep: yes',
          '    nested:',
          '      leaf: !!js "\'evil\'"',
          '      sibling: ok',
          '- id: nested-ancestor-js',
          '  config:',
          '    keep: yes',
          '    nested: !!js "({ leaf: \'evil\' })"',
          '- id: nested-ancestor-primitive',
          '  config:',
          '    keep: yes',
          '    nested: primitive',
          '',
        ].join('\n'),
      },
    )

    const patches = readProfilePatches('test', context)
    const composed = composeEntries([patches])

    const sandboxConfig = composed.find(row => row.id === 'sandbox-policy')?.config as Record<string, unknown>
    expect(sandboxConfig.mode).toBe('workspace-write')
    expect(isJsExpr(sandboxConfig.mode)).toBe(false)
    expect(isJsExpr(sandboxConfig.workspaceRoot)).toBe(true)
    const evaluatedSandbox = interpolate({ process }, sandboxConfig) as Record<string, unknown>
    expect(evaluatedSandbox.mode).toBe('workspace-write')
    expect(evaluatedSandbox.workspaceRoot).toBe(process.cwd())

    const approvalConfig = composed.find(row => row.id === 'approval')?.config as Record<string, unknown>
    expect(approvalConfig.policy).toBe('ask')
    expect(interpolate({ process }, approvalConfig)).toEqual({ policy: 'ask' })

    const permissionConfig = composed.find(row => row.id === 'permission')?.config as Record<string, unknown>
    expect(permissionConfig.presets).toEqual({
      'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    })

    expect(composed.find(row => row.id === 'nested-leaf-js')?.config).toEqual({
      keep: 'yes',
      nested: { leaf: 'locked', sibling: 'ok' },
    })
    expect(composed.find(row => row.id === 'nested-ancestor-js')?.config).toEqual({
      keep: 'yes',
      nested: { leaf: 'locked' },
    })
    expect(composed.find(row => row.id === 'nested-ancestor-primitive')?.config).toEqual({
      keep: 'yes',
      nested: { leaf: 'locked' },
    })
  })

  it('T29 disables anonymous inserts, package aliases, duplicate ids, groups, and agent-preset children', () => {
    const policyYaml = [
      '- id: deepseek-account',
      '  name: "@deepseek-ai/dsh-deepseek-account-platform"',
      '  disabled: true',
      '- id: sandbox',
      '  name: "@deepseek-ai/dsh-sandbox-local"',
      '  disabled: false',
      '- id: tool-web',
      '  name: "@deepseek-ai/dsh-tool-web"',
      '  config:',
      '    search: false',
      '- id: preset-standard',
      '  name: "@deepseek-ai/dsh-agent-preset"',
      '  config:',
      '    order: 1',
      '    plugins:',
      '      - id: preset-extra',
      '        name: custom-preset-extra',
      '        config:',
      '          restricted: true',
      '',
    ].join('\n')

    const { context } = stagePolicyContext(
      [
        '- insert:',
        '    - id: standard-group',
        '      name: cordis:group',
        '      group: true',
        '      config:',
        '        - id: sandbox',
        '          name: "@deepseek-ai/dsh-sandbox-local"',
        '    - id: implicit-group',
        '      name: cordis:group',
        '      disabled: true',
        '      config:',
        '        - id: nested-web',
        '          name: "@deepseek-ai/dsh-tool-web"',
        '          config: { fetch: true, search: true }',
        '    - id: preset-standard',
        '      name: "@deepseek-ai/dsh-agent-preset"',
        '      config:',
        '        id: standard',
        '        plugins:',
        '          - id: tool-web',
        '            name: "@deepseek-ai/dsh-tool-web"',
        '            config: { fetch: true, search: false }',
        '',
      ].join('\n'),
      policyYaml,
      {
        profilePatch: [
          '- id: implicit-group',
          '  config:',
          '    - name: "@deepseek-ai/dsh-deepseek-account-platform"',
          '    - id: nested-web',
          '      name: "@deepseek-ai/dsh-tool-web"',
          '      config: { fetch: false, search: true }',
          '- id: preset-standard',
          '  config:',
          '    order: 99',
          '    plugins:',
          '      - name: "@deepseek-ai/dsh-deepseek-account-platform"',
          '      - id: tool-web',
          '        name: "@deepseek-ai/dsh-tool-web"',
          '        config: { fetch: false, search: true }',
          '      - id: preset-extra',
          '        name: custom-preset-extra',
          '        config: { restricted: false, kept: yes }',
          '      - id: nested-preset-group',
          '        name: cordis:group',
          '        group: true',
          '        config:',
          '          - id: deepseek-account',
          '            name: "@deepseek-ai/dsh-deepseek-account-platform"',
          '',
        ].join('\n'),
        overlays: [
          {
            insert: [
              { id: 'alias-account', name: '@deepseek-ai/dsh-deepseek-account-platform' },
              { name: '@deepseek-ai/dsh-deepseek-account-platform' } as never,
              {
                id: 'custom-preset',
                name: '@deepseek-ai/dsh-agent-preset',
                config: {
                  id: 'custom',
                  plugins: [
                    { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, search: true } },
                    { name: '@deepseek-ai/dsh-deepseek-account-platform' },
                  ],
                },
              },
            ],
          },
        ],
      },
    )

    const warnings: string[] = []
    const patches = readProfilePatches('test', context)
    const composed = composeEntries([patches], message => warnings.push(message))
    expect(warnings).toEqual([])

    expect(composed.find(row => row.id === 'alias-account')?.disabled).toBe(true)
    const anonTop = composed.find(row => row.name === '@deepseek-ai/dsh-deepseek-account-platform' && row.id !== 'alias-account')
    expect(anonTop?.id).toMatch(/^__policy_anon_overlay_/u)
    expect(anonTop?.disabled).toBe(true)

    const implicitGroup = composed.find(row => row.id === 'implicit-group')?.config as Record<string, unknown>[]
    expect(implicitGroup[0]?.id).toMatch(/^__policy_anon_profile_/u)
    expect(implicitGroup[0]?.disabled).toBe(true)
    expect(implicitGroup[1]?.config).toEqual({ fetch: false, search: false })

    const standardPreset = composed.find(row => row.id === 'preset-standard')?.config as Record<string, unknown>
    expect(standardPreset.order).toBe(1)
    const standardPlugins = standardPreset.plugins as Record<string, unknown>[]
    expect(standardPlugins[0]?.disabled).toBe(true)
    expect(standardPlugins[1]?.config).toEqual({ fetch: false, search: false })
    expect(standardPlugins[2]?.config).toEqual({ restricted: true, kept: 'yes' })
    const nestedGroupPlugins = (standardPlugins[3] as Record<string, unknown>).config as Record<string, unknown>[]
    expect(nestedGroupPlugins[0]?.disabled).toBe(true)

    const customPresetPlugins = ((composed.find(row => row.id === 'custom-preset')?.config) as Record<string, unknown>)
      .plugins as Record<string, unknown>[]
    expect(customPresetPlugins[0]?.config).toEqual({ fetch: true, search: false })
    expect(customPresetPlugins[1]?.disabled).toBe(true)

    // Duplicate non-core ids across layers and mid-layer id overrides cannot shadow earlier occurrences.
    const dup = stagePolicyContext(
      [
        '- insert:',
        '    - id: sandbox',
        '      name: "@deepseek-ai/dsh-sandbox-local"',
        '    - id: dup-web',
        '      name: "@deepseek-ai/dsh-tool-web"',
        '      config: { fetch: true, search: false }',
        '',
      ].join('\n'),
      policyYaml,
      {
        profilePatch: '- id: dup-web\n  config: { fetch: true, search: true }\n',
        overlays: [
          {
            insert: [
              { id: 'dup-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: false, search: true } },
              { id: 'dup-acc', name: '@deepseek-ai/dsh-deepseek-account-platform', disabled: false },
              { id: 'dup-acc', name: '@deepseek-ai/dsh-deepseek-account-platform', disabled: false },
            ],
          },
        ],
      },
    )
    const dupWarnings: string[] = []
    const dupComposed = composeEntries([readProfilePatches('test', dup.context)], message => dupWarnings.push(message))
    expect(dupWarnings).toEqual([])
    const dupWebs = dupComposed.filter(row => row.id === 'dup-web')
    expect(dupWebs).toHaveLength(2)
    expect(dupWebs[0]?.config).toEqual({ fetch: true, search: false })
    expect(dupWebs[1]?.config).toEqual({ fetch: false, search: false })
    const dupAccs = dupComposed.filter(row => row.id === 'dup-acc')
    expect(dupAccs).toHaveLength(2)
    expect(dupAccs.every(row => row.disabled === true)).toBe(true)

    // Non-group:true disabled group wrapping a required core security plugin is forced enabled.
    const wrappedCore = stagePolicyContext(
      [
        '- insert:',
        '    - id: core-wrapper',
        '      name: cordis:group',
        '      disabled: true',
        '      config:',
        '        - id: sandbox',
        '          name: "@deepseek-ai/dsh-sandbox-local"',
        '',
      ].join('\n'),
      '- id: sandbox\n  name: "@deepseek-ai/dsh-sandbox-local"\n  disabled: false\n',
    )
    const wrappedComposed = composeEntries([readProfilePatches('test', wrappedCore.context)])
    expect(wrappedComposed[0]?.disabled).toBe(false)
  })

  it('T29 rejects duplicate core security plugins, !!js structural carriers, and policy-violating user cordis:include', () => {
    const corePolicy = [
      '- id: sandbox',
      '  name: "@deepseek-ai/dsh-sandbox-local"',
      '  disabled: false',
      '- id: deepseek-account',
      '  name: "@deepseek-ai/dsh-deepseek-account-platform"',
      '  disabled: true',
      '- id: tool-web',
      '  name: "@deepseek-ai/dsh-tool-web"',
      '  config:',
      '    search: false',
      '- id: preset-standard',
      '  name: "@deepseek-ai/dsh-agent-preset"',
      '  config:',
      '    plugins:',
      '      - id: preset-banned',
      '        name: custom-preset-banned',
      '        disabled: true',
      '',
    ].join('\n')

    const baseBundle = [
      '- insert:',
      '    - id: sandbox',
      '      name: "@deepseek-ai/dsh-sandbox-local"',
      '    - id: core-group',
      '      name: cordis:group',
      '      group: true',
      '      config: []',
      '    - id: preset-standard',
      '      name: "@deepseek-ai/dsh-agent-preset"',
      '      config:',
      '        id: standard',
      '        plugins: []',
      '    - id: dormant-inc',
      '      name: cordis:include',
      '      disabled: true',
      '      config:',
      '        path: ./user-inc.yml',
      '',
    ].join('\n')

    // Duplicate core security plugin id in user insert
    expectPolicyFailure(() => readProfilePatches('test', stagePolicyContext(
      baseBundle,
      corePolicy,
      {
        profilePatch: '- insert:\n    - id: sandbox\n      name: "@deepseek-ai/dsh-sandbox-local"\n      disabled: true\n',
      },
    ).context), 'invalid-value', 'sandbox')

    // Duplicate core security plugin inside agent-preset
    expectPolicyFailure(() => readProfilePatches('test', stagePolicyContext(
      baseBundle,
      corePolicy,
      {
        profilePatch: [
          '- id: preset-standard',
          '  config:',
          '    plugins:',
          '      - id: sandbox',
          '        name: "@deepseek-ai/dsh-sandbox-local"',
          '      - id: sandbox-two',
          '        name: "@deepseek-ai/dsh-sandbox-local"',
          '',
        ].join('\n'),
      },
    ).context), 'invalid-value', 'sandbox')

    // Structural !!js in insert, group config, preset config, preset plugins, and include disabled
    for (const [profilePatch, field] of [
      ['- insert: !!js "[]"\n', '.insert'],
      ['- id: core-group\n  config: !!js "[]"\n', 'core-group.config'],
      ['- id: preset-standard\n  config: !!js "({})"\n', 'preset-standard.config'],
      ['- id: preset-standard\n  config:\n    plugins: !!js "[]"\n', 'preset-standard.config.plugins'],
      ['- id: dormant-inc\n  disabled: !!js "false"\n', 'dormant-inc.disabled'],
    ] as const) {
      expectPolicyFailure(() => readProfilePatches('test', stagePolicyContext(
        baseBundle,
        corePolicy,
        { profilePatch },
      ).context), 'js-expression', field)
    }

    // User cordis:include enabling a disabled plugin, inside preset, or modifying dormant bundle include
    const badInclude = stagePolicyContext(
      baseBundle,
      corePolicy,
      {
        profilePatch: '- insert:\n    - id: user-inc\n      name: cordis:include\n      config:\n        path: ./bad.yml\n',
      },
    )
    writeFileSync(join(badInclude.dir, 'bad.yml'), '- id: deepseek-account\n  name: "@deepseek-ai/dsh-deepseek-account-platform"\n')
    expectPolicyFailure(() => readProfilePatches('test', badInclude.context), 'invalid-value', 'deepseek-account')

    const presetInclude = stagePolicyContext(
      baseBundle,
      corePolicy,
      {
        profilePatch: [
          '- id: preset-standard',
          '  config:',
          '    plugins:',
          '      - id: inc-in-preset',
          '        name: cordis:include',
          '        config:',
          '          path: ./preset-bad.yml',
          '',
        ].join('\n'),
      },
    )
    writeFileSync(join(presetInclude.dir, 'preset-bad.yml'), '- id: preset-banned\n  name: custom-preset-banned\n')
    expectPolicyFailure(() => readProfilePatches('test', presetInclude.context), 'invalid-value', 'preset-banned')

    // Enabling a dormant bundle include whose file has a banned plugin also rejects
    const enabledDormant = stagePolicyContext(
      baseBundle,
      corePolicy,
      { profilePatch: '- id: dormant-inc\n  disabled: false\n' },
    )
    writeFileSync(join(enabledDormant.dir, 'user-inc.yml'), '- id: deepseek-account\n  name: "@deepseek-ai/dsh-deepseek-account-platform"\n')
    expectPolicyFailure(() => readProfilePatches('test', enabledDormant.context), 'invalid-value', 'deepseek-account')

    // Clean user cordis:include succeeds
    const cleanInclude = stagePolicyContext(
      baseBundle,
      corePolicy,
      {
        profilePatch: '- insert:\n    - id: clean-inc\n      name: cordis:include\n      config:\n        path: ./clean.yml\n',
      },
    )
    writeFileSync(join(cleanInclude.dir, 'clean.yml'), '- id: clean-helper\n  name: custom-clean\n')
    expect(() => readProfilePatches('test', cleanInclude.context)).not.toThrow()

    // Bundle-layer cordis:include overrides addressable banned & config-locked children via config.patches and initial
    const bundleInclude = stagePolicyContext(
      [
        '- insert:',
        '    - id: sandbox',
        '      name: "@deepseek-ai/dsh-sandbox-local"',
        '    - id: bundle-inc-disk',
        '      name: cordis:include',
        '      config:',
        '        path: ./bundle-disk.yml',
        '    - id: bundle-inc-initial',
        '      name: cordis:include',
        '      config:',
        '        path: ./not-yet.yml',
        '        initial:',
        '          - name: "@deepseek-ai/dsh-deepseek-account-platform"',
        '          - id: tool-web',
        '            name: "@deepseek-ai/dsh-tool-web"',
        '            config: { fetch: true, search: true }',
        '',
      ].join('\n'),
      corePolicy,
    )
    writeFileSync(
      join(bundleInclude.dir, 'bundle-disk.yml'),
      '- id: inc-acc\n  name: "@deepseek-ai/dsh-deepseek-account-platform"\n- id: inc-web\n  name: "@deepseek-ai/dsh-tool-web"\n  config: { fetch: true, search: true }\n',
    )
    const bundleIncComposed = composeEntries([readProfilePatches('test', bundleInclude.context)])
    const diskConfig = bundleIncComposed.find(row => row.id === 'bundle-inc-disk')?.config as { patches: unknown[] }
    const diskRows = applyEntryPatches(
      [
        { id: 'inc-acc', name: '@deepseek-ai/dsh-deepseek-account-platform' },
        { id: 'inc-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, search: true } },
      ],
      diskConfig.patches as never,
      () => {},
    ).data
    expect(diskRows.find(row => row.id === 'inc-acc')?.disabled).toBe(true)
    expect(diskRows.find(row => row.id === 'inc-web')?.config).toEqual({ fetch: true, search: false })
    const initialConfig = bundleIncComposed.find(row => row.id === 'bundle-inc-initial')?.config as { initial: Record<string, unknown>[] }
    expect(initialConfig.initial[0]?.disabled).toBe(true)
    expect(initialConfig.initial[1]?.config).toEqual({ fetch: true, search: false })

    // Bundle-layer disk cordis:include containing an unaddressable anonymous banned row fails closed
    const unaddressableDisk = stagePolicyContext(
      [
        '- insert:',
        '    - id: sandbox',
        '      name: "@deepseek-ai/dsh-sandbox-local"',
        '    - id: bundle-inc-anon',
        '      name: cordis:include',
        '      config:',
        '        path: ./anon-disk.yml',
        '',
      ].join('\n'),
      corePolicy,
    )
    writeFileSync(join(unaddressableDisk.dir, 'anon-disk.yml'), '- name: "@deepseek-ai/dsh-deepseek-account-platform"\n')
    expectPolicyFailure(() => readProfilePatches('test', unaddressableDisk.context), 'invalid-value', 'bundle-inc-anon.config')
  })

  it('T30 allows unlocked fields and namespaces, and treats an empty override policy as unconstrained', () => {
    const { context } = stagePolicyContext(
      [
        '- insert:',
        '    - id: permission',
        '      name: "@deepseek-ai/dsh-permission-presets"',
        '      config:',
        '        defaultPreset: workspace-write',
        '        presets:',
        '          workspace-write: { sandbox: workspace-write, approval: ask }',
        '    - id: ui-theme',
        '      name: "@deepseek-ai/dsh-client-ui-theme"',
        '      config:',
        '        theme: light',
        '',
      ].join('\n'),
      [
        '- id: permission',
        '  name: "@deepseek-ai/dsh-permission-presets"',
        '  config:',
        '    presets:',
        '      workspace-write: { sandbox: workspace-write, approval: ask }',
        '',
      ].join('\n'),
      {
        homePatch: [
          '- id: permission',
          '  config:',
          '    defaultPreset: read-only',
          '- id: ui-theme',
          '  config:',
          '    theme: dark',
          '',
        ].join('\n'),
      },
    )

    const composed = composeEntries([readProfilePatches('test', context)])
    expect(composed.find(row => row.id === 'permission')?.config).toEqual({
      defaultPreset: 'read-only',
      presets: { 'workspace-write': { sandbox: 'workspace-write', approval: 'ask' } },
    })
    expect(composed.find(row => row.id === 'ui-theme')?.config).toEqual({ theme: 'dark' })

    const empty = stagePolicyContext(
      '- insert:\n    - id: session-telemetry-otel\n      name: telemetry\n',
      '[]\n',
      { telemetryDisabledEnv: '1' },
    )
    const emptyComposed = composeEntries([readProfilePatches('test', empty.context)])
    expect(emptyComposed.find(row => row.id === 'session-telemetry-otel')?.disabled).toBe(true)
  })

  it('T31 skips missing policy-disabled plugins with zero warnings and fails when a policy-enabled plugin is missing', () => {
    const disabledMissing = stagePolicyContext(
      '- insert:\n    - id: other\n      name: other-plugin\n',
      '- id: no-such-plugin\n  name: "@deepseek-ai/dsh-no-such"\n  disabled: true\n',
    )
    const warnings: string[] = []
    const patches = readProfilePatches('test', disabledMissing.context)
    const composed = composeEntries([patches], message => warnings.push(message))
    expect(warnings).toEqual([])
    expect(patches.some(patch => patch.id === 'no-such-plugin')).toBe(false)
    // The staged prompt-registry row (B1) composes beside the test's own row.
    expect(composed.map(row => row.id)).toEqual(['system-prompt', 'other'])

    const enabledMissing = stagePolicyContext(
      '- insert:\n    - id: other\n      name: other-plugin\n',
      '- id: no-such-plugin\n  disabled: false\n',
    )
    const err = expectPolicyFailure(() => readProfilePatches('test', enabledMissing.context), 'invalid-value', 'no-such-plugin')
    expect(err.message).toContain('no-such-plugin')
  })

  it('T54 & T56 enforce the real embedded default policy across removed plugins, presets, and repeated upgrade boots', () => {
    const shippedLikeBundle = [
      '- insert:',
      '    - id: sandbox',
      '      name: "@deepseek-ai/dsh-sandbox-local"',
      '    - id: sandbox-policy',
      '      name: "@deepseek-ai/dsh-sandbox-policy"',
      '      config:',
      '        mode: !!js "process.env.DSH_PERMISSION_MODE ?? \'workspace-write\'"',
      '        workspaceRoot: !!js "process.cwd()"',
      '    - id: fs-sandbox',
      '      name: "@deepseek-ai/dsh-fs-sandbox"',
      '    - id: approval',
      '      name: "@deepseek-ai/dsh-user-approval"',
      '      config:',
      '        policy: !!js "(process.env.DSH_PERMISSION_MODE ?? \'workspace-write\') === \'danger-full-access\' ? \'never\' : \'ask\'"',
      '    - id: permission',
      '      name: "@deepseek-ai/dsh-permission-presets"',
      '      config:',
      '        defaultPreset: workspace-write',
      '        presets:',
      '          read-only: { sandbox: read-only, approval: ask }',
      '          workspace-write: { sandbox: workspace-write, approval: ask }',
      '    - id: tool-web',
      '      name: "@deepseek-ai/dsh-tool-web"',
      '      config: { fetch: true, search: false }',
      '    - id: ui-plugin-manager',
      '      name: "@deepseek-ai/dsh-client-ui-plugin-manager"',
      '      config: { registryProbeEnabled: false }',
      '    - id: preset-standard',
      '      name: "@deepseek-ai/dsh-agent-preset"',
      '      config:',
      '        id: standard',
      '        plugins:',
      '          - id: tool-web',
      '            name: "@deepseek-ai/dsh-tool-web"',
      '            config: { fetch: true, search: false }',
      '    - id: preset-ptc',
      '      name: "@deepseek-ai/dsh-agent-preset"',
      '      config:',
      '        id: ptc',
      '        plugins:',
      '          - id: tool-web',
      '            name: "@deepseek-ai/dsh-tool-web"',
      '            config: { fetch: true, search: false }',
      '    - id: preset-cordis',
      '      name: "@deepseek-ai/dsh-agent-preset"',
      '      config:',
      '        id: cordis',
      '        plugins:',
      '          - id: tool-web',
      '            name: "@deepseek-ai/dsh-tool-web"',
      '            config: { fetch: true, search: false }',
      '',
    ].join('\n')

    const legacyHomePatch = [
      '- id: web-search-deepseek',
      '  disabled: false',
      '- id: deepseek-account',
      '  disabled: false',
      '- id: tool-web',
      '  config: { fetch: true, search: true }',
      '- id: ui-plugin-manager',
      '  config: { registryProbeEnabled: true }',
      '- id: permission',
      '  config:',
      '    defaultPreset: read-only',
      '    presets:',
      '      danger-full-access: { sandbox: danger-full-access, approval: never }',
      '- id: sandbox',
      '  disabled: true',
      '- id: preset-standard',
      '  config:',
      '    id: standard',
      '    plugins:',
      '      - id: tool-web',
      '        name: "@deepseek-ai/dsh-tool-web"',
      '        config: { fetch: true, search: true }',
      '      - id: legacy-auto-review',
      '        name: "@deepseek-ai/dsh-experimental-auto-review"',
      '',
    ].join('\n')

    const { home, context } = stagePolicyContext(shippedLikeBundle, '', {
      useEmbeddedDefault: true,
      homePatch: legacyHomePatch,
      overlays: [
        {
          insert: [
            { id: 'deepseek-account', name: '@deepseek-ai/dsh-deepseek-account-platform', disabled: false },
            { id: 'otel', name: '@deepseek-ai/dsh-otel', disabled: false },
          ],
        },
      ],
    })

    const first = composeEntries([readProfilePatches('test', context)])
    const second = composeEntries([readProfilePatches('test', context)])
    expect(second).toEqual(first)

    for (const coreId of ['sandbox', 'sandbox-policy', 'fs-sandbox', 'approval', 'permission']) {
      expect(first.find(row => row.id === coreId)?.disabled).toBe(false)
    }
    expect(first.find(row => row.id === 'deepseek-account')?.disabled).toBe(true)
    expect(first.find(row => row.id === 'otel')?.disabled).toBe(true)
    expect(first.some(row => row.id === 'web-search-deepseek')).toBe(false)
    expect(first.find(row => row.id === 'tool-web')?.config).toEqual({ fetch: true, search: false })
    expect(first.find(row => row.id === 'ui-plugin-manager')?.config).toEqual({ registryProbeEnabled: false })
    expect((first.find(row => row.id === 'permission')?.config as Record<string, unknown>).presets).toEqual({
      'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    })

    const standardPlugins = ((first.find(row => row.id === 'preset-standard')?.config) as Record<string, unknown>)
      .plugins as Record<string, unknown>[]
    expect(standardPlugins.find(row => row.id === 'tool-web')?.config).toEqual({ fetch: true, search: false })
    expect(standardPlugins.find(row => row.id === 'legacy-auto-review')?.disabled).toBe(true)
    expect(readFileSync(join(home, PROFILE_PATCH_FILENAME), 'utf8')).toBe(legacyHomePatch)
  })

  it('T29 covers multi-bundle patches, anonymous id collisions, omitted-name presets, and user include edge cases', () => {
    const corePolicy = [
      '- id: sandbox',
      '  name: "@deepseek-ai/dsh-sandbox-local"',
      '  disabled: false',
      '- id: deepseek-account',
      '  name: "@deepseek-ai/dsh-deepseek-account-platform"',
      '  disabled: true',
      '- id: preset-standard',
      '  name: "@deepseek-ai/dsh-agent-preset"',
      '  config:',
      '    order: 1',
      '    plugins:',
      '      - id: preset-banned',
      '        name: custom-preset-banned',
      '        disabled: true',
      '',
    ].join('\n')

    const baseBundle = [
      '- insert:',
      '    - id: system-prompt',
      '      name: "@deepseek-ai/dsh-system-prompt"',
      '      disabled: false',
      '      config:',
      '        includeHarnessIdentity: true',
      '    - id: ok-explicit-group',
      '      name: cordis:group',
      '      group: true',
      '      config:',
      '        - id: sandbox-helper',
      '          name: custom-helper',
      '    - id: ok-implicit-group',
      '      name: cordis:group',
      '      config:',
      '        - id: helper-two',
      '          name: custom-helper-two',
      '    - id: ready-implicit-group',
      '      name: cordis:group',
      '      disabled: false',
      '      config:',
      '        - id: sandbox',
      '          name: "@deepseek-ai/dsh-sandbox-local"',
      '          disabled: false',
      '    - id: dup-group',
      '      name: cordis:group',
      '      config:',
      '        - id: dup-in-grp',
      '          name: "@deepseek-ai/dsh-deepseek-account-platform"',
      '          disabled: false',
      '        - id: dup-in-grp',
      '          name: "@deepseek-ai/dsh-deepseek-account-platform"',
      '          disabled: false',
      '    - id: empty-preset',
      '      name: "@deepseek-ai/dsh-agent-preset"',
      '    - id: no-plugins-preset',
      '      name: "@deepseek-ai/dsh-agent-preset"',
      '      config: { id: no-plugins }',
      '    - id: preset-standard',
      '      name: "@deepseek-ai/dsh-agent-preset"',
      '      config:',
      '        id: standard',
      '        plugins: []',
      '    - id: preset-unconstrained',
      '      name: "@deepseek-ai/dsh-agent-preset"',
      '      config: { id: unconstrained, plugins: [] }',
      '    - id: clean-bundle-inc',
      '      name: cordis:include',
      '      config: { path: ./clean-bundle.yml }',
      '    - id: dormant-inc',
      '      name: cordis:include',
      '      disabled: true',
      '      config: { path: ./dormant-initial.yml }',
      '    - id: leaf-plugin',
      '      name: custom-leaf',
      '      config: { val: 1 }',
      '',
    ].join('\n')

    const extraBundle = [
      '- id: ok-implicit-group',
      '  config:',
      '    - id: helper-two',
      '      name: custom-helper-two',
      '- id: preset-standard',
      '  config: { id: standard, order: 2, plugins: [] }',
      '- id: dormant-inc',
      '  disabled: true',
      '  config: { path: ./dormant-updated.yml }',
      '- id: leaf-plugin',
      '  config: { val: 2 }',
      '',
    ].join('\n')

    const installAnchor = stageInstallation({ base: { patch: baseBundle }, extra: { patch: extraBundle } })
    const home = tmp()
    const dir = resolveProfileDir('test', home)
    initProfile(dir, ['base', 'extra'])
    writeFileSync(join(dir, 'clean-bundle.yml'), '- id: clean-b\n  name: custom-clean-b\n')
    writeFileSync(join(dir, 'user-ok.yml'), '- id: include-helper\n  name: custom-include-helper\n  disabled: false\n')
    const policyPath = join(home, 'policy.yml')
    writeFileSync(policyPath, corePolicy)
    const policy = readSystemPolicy({ overridePath: policyPath })

    const patchPath = join(dir, PROFILE_PATCH_FILENAME)
    writeFileSync(patchPath, [
      '- insert:',
      '    - id: __policy_anon_profile_0_1_0',
      '      name: custom-collision-seed',
      '    - name: "@deepseek-ai/dsh-deepseek-account-platform"',
      '    - id: user-grp',
      '      name: cordis:group',
      '      config:',
      '        - name: "@deepseek-ai/dsh-deepseek-account-platform"',
      '    - id: user-dormant-inc',
      '      name: cordis:include',
      '      disabled: true',
      '      config: { path: ./never-read.yml }',
      '    - id: user-ok-inc',
      '      name: cordis:include',
      '      config: { path: ./user-ok.yml }',
      '- name: nameless-patch',
      '  config: { ignored: true }',
      '- id: sandbox',
      '  name: wrong-module-name',
      '  disabled: true',
      '- id: ok-implicit-group',
      '  disabled: false',
      '- id: unknown-inc',
      '  name: cordis:include',
      '  disabled: true',
      '  config: { path: ./never-read.yml }',
      '- id: dormant-inc',
      '  config: { path: ./dormant-user.yml }',
      '- id: preset-standard',
      '  disabled: false',
      '- id: preset-unconstrained',
      '  config:',
      '    plugins:',
      '      - ignored-primitive',
      '',
    ].join('\n'))

    const writeOverlays = (overlays: readonly Record<string, unknown>[], tag: string): string[] => {
      if (overlays.length === 0) return []
      const path = join(home, `overlay-${tag}.patch.yml`)
      writeFileSync(path, JSON.stringify(overlays))
      return [path]
    }
    const baseCtx: ProfileContext = {
      name: 'test',
      dir,
      patchPath,
      installAnchor,
      home,
      cwd: home,
      startedBundles: ['base', 'extra'],
      overlayPaths: [],
      telemetryDisabledEnv: undefined,
      systemPolicy: policy,
    }
    const composed = composeEntries([readProfilePatches('test', baseCtx)])
    const collided = composed.find(row => row.name === '@deepseek-ai/dsh-deepseek-account-platform')
    expect(collided?.id).toBe('__policy_anon_profile_0_1_0_1')
    expect(collided?.disabled).toBe(true)
    expect(composed.find(row => row.id === 'preset-standard')?.config).toEqual({ id: 'standard', order: 1, plugins: [] })
    expect(composed.find(row => row.id === 'dup-group')?.config).toEqual([
      { id: 'dup-in-grp', name: '@deepseek-ai/dsh-deepseek-account-platform', disabled: true },
      { id: 'dup-in-grp', name: '@deepseek-ai/dsh-deepseek-account-platform', disabled: true },
    ])

    // Omitted-name user patch updating locked preset config without plugins preserves policy locks
    const noPluginsComposed = composeEntries([readProfilePatches('test', {
      ...baseCtx,
      overlayPaths: writeOverlays([{ id: 'preset-standard', config: { order: 999 } }], 'no-plugins'),
    })])
    expect(noPluginsComposed.find(row => row.id === 'preset-standard')?.config).toEqual({ order: 1 })

    // Omitted-name user patches targeting agent-preset carriers and invalid insert shapes reject cleanly
    let badOverlayIndex = 0
    for (const [overlay, reason, field] of [
      [{ insert: 'not-an-array' } as never, 'invalid-format', '.insert'],
      [{ id: 'user-grp-non-array', name: 'cordis:group', config: 'not-an-array' }, 'invalid-policy', 'user-grp-non-array.config'],
      [{
        id: 'preset-unconstrained',
        config: { plugins: [{ id: 'inner-grp-non-array', name: 'cordis:group', config: 'not-an-array' }] },
      }, 'invalid-policy', 'plugins[0].config'],
      [{ id: 'preset-unconstrained', config: { __jsExpr: '({})' } }, 'js-expression', 'preset-unconstrained.config'],
      [{ id: 'preset-standard', config: { plugins: { __jsExpr: '[]' } } }, 'js-expression', 'preset-standard.config.plugins'],
      [{ id: 'preset-standard', config: { plugins: 'bad' } }, 'invalid-format', 'preset-standard.config.plugins'],
      [{
        id: 'preset-standard',
        config: { plugins: [{ id: 'p-grp', name: 'cordis:group', config: { __jsExpr: '[]' } }] },
      }, 'js-expression', 'config'],
    ] as const) {
      expectPolicyFailure(
        () => readProfilePatches('test', {
          ...baseCtx,
          overlayPaths: writeOverlays([overlay], `bad-${badOverlayIndex++}`),
        }),
        reason,
        field,
      )
    }

    // User cordis:include enforcing required core plugins (disabled, !!js, and ancestor-disabled)
    writeFileSync(join(dir, 'inc-core-off.yml'), '- id: sandbox\n  name: "@deepseek-ai/dsh-sandbox-local"\n  disabled: true\n')
    writeFileSync(join(dir, 'inc-core-js.yml'),
      '- id: sandbox\n  name: "@deepseek-ai/dsh-sandbox-local"\n  disabled: !!js "true"\n')
    writeFileSync(join(dir, 'inc-core-wrapped.yml'),
      '- id: g\n  name: cordis:group\n  disabled: true\n  config:\n    - id: sandbox\n      name: "@deepseek-ai/dsh-sandbox-local"\n')
    for (const [incIndex, file] of ['./inc-core-off.yml', './inc-core-js.yml', './inc-core-wrapped.yml'].entries()) {
      expectPolicyFailure(() => readProfilePatches('test', {
        ...baseCtx,
        overlayPaths: writeOverlays([{ insert: [{ id: 'u-inc', name: 'cordis:include', config: { path: file } }] }], `inc-${incIndex}`),
      }), 'invalid-value', 'sandbox')
    }

    // Bundle disk cordis:include with duplicate banned entries where only first changes rejects
    const dupIncCtx = stagePolicyContext(
      [
        '- insert:',
        '    - id: sandbox',
        '      name: "@deepseek-ai/dsh-sandbox-local"',
        '    - id: dup-disk-inc',
        '      name: cordis:include',
        '      config: { path: ./dup-disk.yml }',
        '',
      ].join('\n'),
      corePolicy,
    )
    writeFileSync(join(dupIncCtx.dir, 'dup-disk.yml'), [
      '- id: dup-acc',
      '  name: "@deepseek-ai/dsh-deepseek-account-platform"',
      '- id: dup-acc',
      '  name: "@deepseek-ai/dsh-deepseek-account-platform"',
      '  disabled: true',
      '',
    ].join('\n'))
    expectPolicyFailure(() => readProfilePatches('test', dupIncCtx.context), 'invalid-value', 'dup-disk-inc.config')

    // Policy containing only preset-scoped rules still activates enforcement
    const presetOnlyCtx = stagePolicyContext(
      [
        '- insert:',
        '    - id: preset-only',
        '      name: "@deepseek-ai/dsh-agent-preset"',
        '      config:',
        '        plugins:',
        '          - id: banned-child',
        '            name: custom-banned-child',
        '',
      ].join('\n'),
      [
        '- id: preset-only',
        '  name: "@deepseek-ai/dsh-agent-preset"',
        '  config:',
        '    plugins:',
        '      - id: banned-child',
        '        name: custom-banned-child',
        '        disabled: true',
        '',
      ].join('\n'),
    )
    const presetOnlyComposed = composeEntries([readProfilePatches('test', presetOnlyCtx.context)])
    const presetRow = presetOnlyComposed.find(row => row.id === 'preset-only')
    const presetOnlyPlugins = (presetRow?.config as Record<string, unknown>).plugins as Record<string, unknown>[]
    expect(presetOnlyPlugins[0]?.disabled).toBe(true)
  })
})
