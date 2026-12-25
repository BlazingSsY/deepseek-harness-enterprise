/** Real 0.2.x intranet plugin packages pass the native compatibility layer through install, profile load, config and removal. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { x as extract } from 'tar'
import { describe, expect, it } from 'vitest'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import {
  composeEntries, evaluatePluginCompatibility, initProfile, loadProfileDirectory,
  readProfileManifest, readProfileVersionExemptions, resolveBundleDir,
} from '@deepseek-ai/dsh-app-boot'
import { runPluginCommand, type PackageOperationOptions } from '../src/operations.ts'

const repoRoot = resolve(fileURLToPath(new URL('../../../../../', import.meta.url)))
const pnpmEntry = fileURLToPath(new URL('../../../../apps/desktop/node_modules/pnpm/bin/pnpm.mjs', import.meta.url))

interface RealSource {
  readonly label: string
  readonly path: string
  readonly kind: 'directory' | 'tarball'
  readonly expectedName: string
}

const SOURCES: readonly RealSource[] = [
  {
    label: 'releases/plugin/dsh-kbase (directory)',
    path: join(repoRoot, 'releases', 'plugin', 'dsh-kbase', 'package'),
    kind: 'directory',
    expectedName: 'dsh-kbase',
  },
  {
    label: 'releases/plugins/内网插件仓 dsh-live-compact (tarball)',
    path: join(repoRoot, 'releases', 'plugins', '内网插件仓', 'packages', 'rc5-20261130', 'dsh-live-compact-1.1.14.tgz'),
    kind: 'tarball',
    expectedName: 'dsh-live-compact',
  },
  {
    label: 'releases/plugins/内网插件仓 dsh-memento (tarball)',
    path: join(repoRoot, 'releases', 'plugins', '内网插件仓', 'packages', 'rc5-20261130', 'dsh-memento-0.5.35.tgz'),
    kind: 'tarball',
    expectedName: 'dsh-memento',
  },
]

const pnpmOptions: PackageOperationOptions = {
  execution: 'service',
  outputBytes: 32_768,
  command: process.execPath,
  args: ['--expose-internals', pnpmEntry],
  env: { PATH: '', ELECTRON_RUN_AS_NODE: '1' },
  lockWaitMs: 120_000,
  lookupTimeoutMs: 60_000,
  idleTimeoutMs: 120_000,
}

function firstEntry(entries: readonly EntryOptions[]): EntryOptions | undefined {
  for (const entry of entries) {
    if (entry.group === true && Array.isArray(entry.config)) {
      const nested = firstEntry(entry.config as EntryOptions[])
      if (nested !== undefined) return nested
    }
    if (entry.group !== true && typeof entry.id === 'string' && typeof entry.name === 'string') return entry
  }
  return undefined
}

/** Stage a real package for reading without modifying the release tree, or create a clear fallback fixture. */
async function stageSource(
  source: RealSource, workDir: string,
): Promise<{ manifest: Record<string, unknown>; installSpec: string; name: string; fallback: boolean }> {
  if (existsSync(source.path)) {
    if (source.kind === 'directory') {
      const manifest = JSON.parse(readFileSync(join(source.path, 'package.json'), 'utf8')) as Record<string, unknown>
      return { manifest, installSpec: source.path, name: source.expectedName, fallback: false }
    }
    const extracted = join(workDir, 'extracted', source.expectedName)
    mkdirSync(extracted, { recursive: true })
    await extract({ file: source.path, cwd: extracted })
    const manifest = JSON.parse(readFileSync(join(extracted, 'package', 'package.json'), 'utf8')) as Record<string, unknown>
    return { manifest, installSpec: source.path, name: source.expectedName, fallback: false }
  }
  const fallbackDir = join(workDir, 'fallback', source.expectedName)
  mkdirSync(fallbackDir, { recursive: true })
  const name = `fixture-${source.expectedName}`
  const manifest = {
    name,
    version: '0.2.0',
    type: 'module',
    engines: { dsh: '>=0.2.0-rc.2 <0.3.0-0' },
    peerDependencies: { '@deepseek-ai/dsh-tools': '>=0.2.0-rc.2 <0.3.0-0' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
  writeFileSync(join(fallbackDir, 'package.json'), JSON.stringify(manifest, undefined, 2) + '\n')
  writeFileSync(join(fallbackDir, 'cordis.patch.yml'), `- insert:\n    - id: ${name}\n      name: ./plugin.mjs\n`)
  writeFileSync(join(fallbackDir, 'plugin.mjs'), 'export function apply() {}\n')
  return { manifest, installSpec: fallbackDir, name, fallback: true }
}

describe('real 0.2.x plugin closed loop', () => {
  it.each(SOURCES.filter(source => existsSync(source.path)))('$label: preflight → install → profile load → config → remove', async (source) => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'plugin-real-compat-')))
    try {
      const { manifest, installSpec, name } = await stageSource(source, home)
      expect(manifest.name).toBe(name)
      expect(manifest.engines).toMatchObject({ dsh: expect.stringContaining('0.2') as string })
      expect(Object.keys(manifest.peerDependencies as Record<string, string>)).toEqual(
        expect.arrayContaining([expect.stringMatching(/^@deepseek-ai\/dsh/) as string]),
      )
      // 1. Native compatibility preflight accepts the real 0.2.x manifest with no exemption.
      expect(evaluatePluginCompatibility(manifest)).toBeUndefined()

      const dir = join(home, 'profiles', 'test')
      const installAnchor = join(home, 'package.json')
      writeFileSync(installAnchor, JSON.stringify({ name: 'installation', dependencies: {} }))
      initProfile(dir, [])
      expect(readProfileVersionExemptions(dir)).toEqual({})
      const context = { home, profile: 'test', dir, installAnchor, cwd: home }

      // 2. Install with the bundled pnpm without network access, through local path or tarball parsing.
      const installed = await runPluginCommand(context, ['add', installSpec], pnpmOptions)
      expect(installed.exitCode, installed.output).toBe(0)
      expect(installed.incompatible).toBeUndefined()
      const afterInstall = readProfileManifest('test', dir)
      expect(afterInstall.dependencies).toHaveProperty(name)
      expect(afterInstall.dsh?.profile?.bundles).toContain(name)
      expect(existsSync(join(resolveBundleDir('dsh', name, installAnchor, dir), 'package.json'))).toBe(true)

      // 3. Profile startup loading accepts and selects the installed bundle.
      const loaded = loadProfileDirectory('dsh', dir, installAnchor)
      expect(loaded.skippedBundles).toEqual([])
      expect(loaded.layers.map(layer => layer.packageName)).toContain(name)
      const entries = composeEntries([...loaded.layers.map(layer => layer.patches), loaded.patches])
      const row = firstEntry(entries)
      expect(row).toBeDefined()
      expect(typeof row?.id).toBe('string')

      // 4. Read and write the plugin configuration through the profile's patch layer.
      const rowId = String(row?.id)
      writeFileSync(join(dir, 'cordis.patch.yml'), `- id: ${JSON.stringify(rowId)}\n  config:\n    compatibilityProbe: real-package\n`)
      const configured = loadProfileDirectory('dsh', dir, installAnchor)
      const configuredEntries = composeEntries([...configured.layers.map(layer => layer.patches), configured.patches])
      expect(configuredEntries.find(entry => entry.id === rowId)?.config).toMatchObject({ compatibilityProbe: 'real-package' })

      // 5. Removing the plugin cleans its dependency, selection, files and startup layer.
      const removed = await runPluginCommand(context, ['remove', name], pnpmOptions)
      expect(removed.exitCode, removed.output).toBe(0)
      const afterRemove = readProfileManifest('test', dir)
      expect(afterRemove.dependencies ?? {}).not.toHaveProperty(name)
      expect(afterRemove.dsh?.profile?.bundles ?? []).not.toContain(name)
      // pnpm removes tarball copies; a directory link may remain a dangling symlink, which loading ignores.
      if (source.kind === 'tarball') expect(existsSync(join(dir, 'node_modules', name))).toBe(false)
      const afterRemoval = loadProfileDirectory('dsh', dir, installAnchor)
      expect(afterRemoval.layers.map(layer => layer.packageName)).not.toContain(name)
      expect(afterRemoval.skippedBundles).toEqual([])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('keeps an explicit fallback fixture when release packages are absent', async () => {
    const missing: RealSource = {
      label: 'missing release fixture',
      path: join(repoRoot, 'releases', 'definitely-absent-plugin-package'),
      kind: 'directory',
      expectedName: 'fallback-plugin',
    }
    const home = mkdtempSync(join(tmpdir(), 'plugin-real-fallback-'))
    try {
      const staged = await stageSource(missing, home)
      expect(staged.fallback).toBe(true)
      expect(staged.manifest.engines).toEqual({ dsh: '>=0.2.0-rc.2 <0.3.0-0' })
      expect(evaluatePluginCompatibility(staged.manifest)).toBeUndefined()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
