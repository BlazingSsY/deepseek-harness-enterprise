/** Real 0.2.x intranet plugin packages pass the native compatibility layer through install, profile load, config and removal. */
import { execFileSync } from 'node:child_process'
import {
  createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createGunzip } from 'node:zlib'
import { x as extract } from 'tar'
import { describe, expect, it } from 'vitest'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import {
  composeEntries, evaluatePluginCompatibility, initProfile, loadProfileDirectory,
  readProfileManifest, readProfileVersionExemptions, resolveBundleDir, writeProfileManifest,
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

const intranetRepoRoot = resolve(repoRoot, 'releases', 'plugins', '内网插件仓')
const intranetRepoPresent = existsSync(intranetRepoRoot)
const marketTemplatePath = join(intranetRepoRoot, 'market', 'index.template.json')
const requireReleaseFixtures = process.env.DSH_REQUIRE_RELEASE_FIXTURES === '1'
const skipMissingSiblingReleases = !requireReleaseFixtures && (!intranetRepoPresent || process.env.DSH_ALLOW_MISSING_SIBLING_RELEASES === '1')
const availableSources = SOURCES.filter(source => existsSync(source.path))

describe('real 0.2.x plugin closed loop', () => {
  if (skipMissingSiblingReleases) {
    it.skip('skips real plugin closed loop when sibling releases/plugins/内网插件仓 is absent (set DSH_REQUIRE_RELEASE_FIXTURES=1 to require)', () => {})
  } else {
    it('requires sibling intranet plugin sources to be present (never silently passes with 0 cases)', () => {
      expect(intranetRepoPresent, 'missing sibling releases/plugins/内网插件仓; set DSH_REQUIRE_RELEASE_FIXTURES=1 only when fixtures are present, or DSH_ALLOW_MISSING_SIBLING_RELEASES=1 in standalone CI').toBe(true)
      expect(availableSources.length, 'expected at least one real plugin source tarball/directory to exist').toBeGreaterThan(0)
    })

    it.each(availableSources)('$label: preflight → install → profile load → config → remove', async (source) => {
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
    }, 60_000)
  }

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

const upgradeRoot = join(repoRoot, 'releases', 'plugins', '内网插件仓', 'work', 'upgrade-20261225')

const UPGRADE_SOURCES: readonly RealSource[] = [
  // 5 pure intranet self-developed packages (tgz/custom/)
  {
    label: 'upgrade/custom dsh-kbase-0.1.3.tgz',
    path: join(upgradeRoot, 'tgz', 'custom', 'dsh-kbase-0.1.3.tgz'),
    kind: 'tarball',
    expectedName: 'dsh-kbase',
  },
  {
    label: 'upgrade/custom dsh-doc-layout-check-0.1.1.tgz',
    path: join(upgradeRoot, 'tgz', 'custom', 'dsh-doc-layout-check-0.1.1.tgz'),
    kind: 'tarball',
    expectedName: 'dsh-doc-layout-check',
  },
  {
    label: 'upgrade/custom dsh-intranet-ocr-0.1.1.tgz',
    path: join(upgradeRoot, 'tgz', 'custom', 'dsh-intranet-ocr-0.1.1.tgz'),
    kind: 'tarball',
    expectedName: 'dsh-intranet-ocr',
  },
  {
    label: 'upgrade/custom dsh-offline-charts-0.1.1.tgz',
    path: join(upgradeRoot, 'tgz', 'custom', 'dsh-offline-charts-0.1.1.tgz'),
    kind: 'tarball',
    expectedName: 'dsh-offline-charts',
  },
  {
    label: 'upgrade/custom dsh-skill-hub-0.1.1.tgz',
    path: join(upgradeRoot, 'tgz', 'custom', 'dsh-skill-hub-0.1.1.tgz'),
    kind: 'tarball',
    expectedName: 'dsh-skill-hub',
  },
  // 4 newly repacked -intranet.1 customized packages (tgz/custom/)
  {
    label: 'upgrade/custom goodandready__dsh-session-search-0.1.10-intranet.1.tgz',
    path: join(upgradeRoot, 'tgz', 'custom', 'goodandready__dsh-session-search-0.1.10-intranet.1.tgz'),
    kind: 'tarball',
    expectedName: '@goodandready/dsh-session-search',
  },
  {
    label: 'upgrade/custom whybebabo__dsh-file-review-tab-0.8.0-intranet.1.tgz',
    path: join(upgradeRoot, 'tgz', 'custom', 'whybebabo__dsh-file-review-tab-0.8.0-intranet.1.tgz'),
    kind: 'tarball',
    expectedName: '@whybebabo/dsh-file-review-tab',
  },
  {
    label: 'upgrade/custom dsh-data-quality-0.3.42-intranet.1.tgz',
    path: join(upgradeRoot, 'tgz', 'custom', 'dsh-data-quality-0.3.42-intranet.1.tgz'),
    kind: 'tarball',
    expectedName: 'dsh-data-quality',
  },
  {
    label: 'upgrade/custom dsh-ecc-skills-0.6.3-intranet.1.tgz',
    path: join(upgradeRoot, 'tgz', 'custom', 'dsh-ecc-skills-0.6.3-intranet.1.tgz'),
    kind: 'tarball',
    expectedName: 'dsh-ecc-skills',
  },
  // Key public upgraded packages & 3 curated C-tier packages (S7c plan-2 84-plugin set)
  {
    label: 'upgrade/plugins dsh-live-compact-1.3.0.tgz',
    path: join(upgradeRoot, 'tgz', 'plugins', 'dsh-live-compact-1.3.0.tgz'),
    kind: 'tarball',
    expectedName: 'dsh-live-compact',
  },
  {
    label: 'upgrade/plugins dsh-memento-0.6.8.tgz',
    path: join(upgradeRoot, 'tgz', 'plugins', 'dsh-memento-0.6.8.tgz'),
    kind: 'tarball',
    expectedName: 'dsh-memento',
  },
  {
    label: 'upgrade/kept-c dsh-plugin-mermaid-gb-svg-0.1.5.tgz',
    path: join(upgradeRoot, 'tgz', 'kept-c', 'dsh-plugin-mermaid-gb-svg-0.1.5.tgz'),
    kind: 'tarball',
    expectedName: 'dsh-plugin-mermaid-gb-svg',
  },
  {
    label: 'upgrade/kept-c dsh-knowledge-sqlite-0.1.10.tgz',
    path: join(upgradeRoot, 'tgz', 'kept-c', 'dsh-knowledge-sqlite-0.1.10.tgz'),
    kind: 'tarball',
    expectedName: 'dsh-knowledge-sqlite',
  },
  {
    label: 'upgrade/custom dsh-prd-workflow-0.1.1-intranet.2.tgz',
    path: join(upgradeRoot, 'tgz', 'custom', 'dsh-prd-workflow-0.1.1-intranet.2.tgz'),
    kind: 'tarball',
    expectedName: 'dsh-prd-workflow',
  },
]

const sensevoiceSource: RealSource = {
  label: 'upgrade/voice-addon dsh-sensevoice-intranet-1.0.2.tgz',
  path: join(upgradeRoot, 'tgz', 'voice-addon', 'dsh-sensevoice-intranet-1.0.2.tgz'),
  kind: 'tarball',
  expectedName: 'dsh-sensevoice-intranet',
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasRuntimeDependencies(manifest: Record<string, unknown>): boolean {
  return isPlainObject(manifest.dependencies) && Object.keys(manifest.dependencies).length > 0
}

function collectExportTargets(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    if (!value.includes('*')) out.add(value)
    return
  }
  if (isPlainObject(value)) {
    for (const nested of Object.values(value)) collectExportTargets(nested, out)
  }
}

function collectBundleEntryFiles(manifest: Record<string, unknown>): string[] {
  const targets = new Set<string>()
  if (isPlainObject(manifest.dsh) && isPlainObject(manifest.dsh.bundle)) {
    const patch = manifest.dsh.bundle.patch
    if (typeof patch === 'string') {
      targets.add(patch)
    } else if (Array.isArray(patch)) {
      for (const item of patch) {
        if (typeof item === 'string') targets.add(item)
      }
    }
  }
  if (typeof manifest.exports === 'string') {
    if (!manifest.exports.includes('*')) targets.add(manifest.exports)
  } else if (isPlainObject(manifest.exports)) {
    for (const [key, value] of Object.entries(manifest.exports)) {
      if (!key.includes('*')) collectExportTargets(value, targets)
    }
  }
  return [...targets]
}

function assertPackageEntriesValid(packageDir: string, manifest: Record<string, unknown>): void {
  const entries = collectBundleEntryFiles(manifest)
  expect(entries.length).toBeGreaterThan(0)
  for (const relPath of entries) {
    const fullPath = join(packageDir, relPath)
    expect(existsSync(fullPath), `missing declared entry ${relPath} in ${packageDir}`).toBe(true)
    if (/\.(?:m|c)?js$/.test(relPath)) {
      execFileSync(process.execPath, ['--check', fullPath], { stdio: 'pipe' })
    }
  }
}

function verifyBundleLoadAndConfig(dir: string, installAnchor: string, name: string): void {
  const loaded = loadProfileDirectory('dsh', dir, installAnchor)
  expect(loaded.skippedBundles).toEqual([])
  expect(loaded.layers.map(layer => layer.packageName)).toContain(name)
  const entries = composeEntries([...loaded.layers.map(layer => layer.patches), loaded.patches])
  const row = firstEntry(entries)
  expect(row).toBeDefined()
  const rowId = row?.id
  expect(typeof rowId).toBe('string')
  if (typeof rowId !== 'string') {
    throw new Error(`Expected first composed entry id for ${name} to be a string`)
  }
  writeFileSync(
    join(dir, 'cordis.patch.yml'),
    `- id: ${JSON.stringify(rowId)}\n  config:\n    compatibilityProbe: real-package\n`,
  )
  const configured = loadProfileDirectory('dsh', dir, installAnchor)
  const configuredEntries = composeEntries([...configured.layers.map(layer => layer.patches), configured.patches])
  expect(configuredEntries.find(entry => entry.id === rowId)?.config)
    .toMatchObject({ compatibilityProbe: 'real-package' })
}

function stageOfflineBundle(
  dir: string,
  extractedRoot: string,
  name: string,
  manifest: Record<string, unknown>,
): string {
  const packageDir = join(dir, 'node_modules', ...name.split('/'))
  mkdirSync(dirname(packageDir), { recursive: true })
  renameSync(join(extractedRoot, 'package'), packageDir)
  const current = readProfileManifest('test', dir)
  const version = typeof manifest.version === 'string' ? manifest.version : '0.0.0'
  writeProfileManifest(dir, {
    ...current,
    dependencies: { ...current.dependencies, [name]: version },
    dsh: {
      ...current.dsh,
      profile: {
        ...current.dsh?.profile,
        bundles: [...(current.dsh?.profile?.bundles ?? []), name],
      },
    },
  })
  return packageDir
}

function readTarField(header: Buffer, start: number, end: number): string {
  const slice = header.subarray(start, end)
  const nullIndex = slice.indexOf(0)
  return slice.subarray(0, nullIndex === -1 ? slice.length : nullIndex).toString('utf8')
}

/** Stream only `package/package.json` from a tarball without extracting large assets to disk. */
function readTarPackageJson(tgzPath: string): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const rs = createReadStream(tgzPath)
    const gz = createGunzip()
    let settled = false
    let headerBuf: Buffer = Buffer.alloc(0)
    let mode: 'header' | 'skip' | 'collect' = 'header'
    let remaining = 0
    let targetSize = 0
    let collected: Buffer[] = []

    const stop = () => {
      rs.destroy()
      gz.destroy()
    }
    const finish = (value: Record<string, unknown>) => {
      if (settled) return
      settled = true
      resolvePromise(value)
      stop()
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      rejectPromise(error instanceof Error ? error : new Error(String(error)))
      stop()
    }

    gz.on('data', (chunk: Buffer) => {
      let pos = 0
      while (pos < chunk.length && !settled) {
        if (mode === 'header') {
          const take = Math.min(512 - headerBuf.length, chunk.length - pos)
          headerBuf = headerBuf.length === 0 && take === 512
            ? chunk.subarray(pos, pos + 512)
            : Buffer.concat([headerBuf, chunk.subarray(pos, pos + take)])
          pos += take
          if (headerBuf.length < 512) return
          if (headerBuf[0] === 0) {
            fail(new Error(`package/package.json not found in ${tgzPath}`))
            return
          }
          const entryName = readTarField(headerBuf, 0, 100)
          const prefix = readTarField(headerBuf, 345, 500)
          const fullName = (prefix === '' ? entryName : `${prefix}/${entryName}`).replace(/^\.\//, '')
          const sizeStr = readTarField(headerBuf, 124, 136).trim()
          const size = Number.parseInt(sizeStr, 8) || 0
          const padded = Math.ceil(size / 512) * 512
          headerBuf = Buffer.alloc(0)
          if (size === 0) continue
          if (fullName === 'package/package.json') {
            mode = 'collect'
            collected = []
            targetSize = size
            remaining = size
          } else {
            mode = 'skip'
            remaining = padded
          }
        } else if (mode === 'skip') {
          const drop = Math.min(remaining, chunk.length - pos)
          pos += drop
          remaining -= drop
          if (remaining === 0) mode = 'header'
        } else {
          const take = Math.min(remaining, chunk.length - pos)
          collected.push(chunk.subarray(pos, pos + take))
          pos += take
          remaining -= take
          if (remaining === 0) {
            try {
              const raw = Buffer.concat(collected, targetSize).toString('utf8')
              finish(JSON.parse(raw) as Record<string, unknown>)
            } catch (error) {
              fail(error)
            }
            return
          }
        }
      }
    })
    gz.on('end', () => {
      if (!settled) fail(new Error(`package/package.json not found in ${tgzPath}`))
    })
    gz.on('error', fail)
    rs.on('error', fail)
    rs.pipe(gz)
  })
}

interface MarketTemplateVersion {
  readonly version: string
  readonly engines?: Record<string, string>
}

interface MarketTemplatePlugin {
  readonly name: string
  readonly versions?: readonly MarketTemplateVersion[]
}

interface MarketTemplateDocument {
  readonly plugins?: readonly MarketTemplatePlugin[]
}

const availableUpgradeSources = UPGRADE_SOURCES.filter(source => existsSync(source.path))

describe('real 0.2.1 (0.3.0-rc.5 kernel) upgraded & intranet custom plugin verification', () => {
  if (skipMissingSiblingReleases) {
    it.skip('skips upgraded plugin verification when sibling releases/plugins/内网插件仓 is absent (set DSH_REQUIRE_RELEASE_FIXTURES=1 to require)', () => {})
  } else {
    it('verifies sibling intranet upgrade tarballs are loaded without silent skipping', () => {
      expect(intranetRepoPresent, 'missing sibling releases/plugins/内网插件仓; set DSH_REQUIRE_RELEASE_FIXTURES=1 only when fixtures are present, or DSH_ALLOW_MISSING_SIBLING_RELEASES=1 in standalone CI').toBe(true)
      expect(availableUpgradeSources.length, 'expected non-zero upgrade tarball samples').toBeGreaterThan(0)
      expect(availableUpgradeSources.length).toBe(UPGRADE_SOURCES.length)
    })

    it('asserts all 84 curated plugins in market/index.template.json pass evaluatePluginCompatibility', () => {
      expect(existsSync(marketTemplatePath), `missing ${marketTemplatePath}`).toBe(true)
      const parsed = JSON.parse(readFileSync(marketTemplatePath, 'utf8')) as MarketTemplateDocument
      expect(Array.isArray(parsed.plugins)).toBe(true)
      const plugins = parsed.plugins ?? []
      expect(plugins.length).toBe(84)
      const incompatible: string[] = []
      for (const plugin of plugins) {
        const latest = plugin.versions?.[0]
        expect(latest, `missing versions[0] for ${plugin.name}`).toBeDefined()
        const manifest = {
          name: plugin.name,
          version: latest?.version ?? '0.0.0',
          ...(latest?.engines === undefined ? {} : { engines: latest.engines }),
        }
        const issue = evaluatePluginCompatibility(manifest)
        if (issue !== undefined) {
          incompatible.push(`${plugin.name}@${manifest.version}: ${JSON.stringify(issue.requirements)}`)
        }
      }
      expect(incompatible).toEqual([])
    })

    it.each(availableUpgradeSources)(
      '$label: compat preflight → offline load → config',
      { timeout: 60_000 },
      async (source) => {
        const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'plugin-upgrade-compat-')))
        try {
          const safeDirName = source.expectedName.replace('/', '__')
          const extracted = join(home, 'extracted', safeDirName)
          mkdirSync(extracted, { recursive: true })
          await extract({ file: source.path, cwd: extracted })
          const manifestPath = join(extracted, 'package', 'package.json')
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>

          // 1. Compatibility preflight accepts the upgraded manifest with no exemption.
          const name = source.expectedName
          expect(manifest.name).toBe(name)
          expect(evaluatePluginCompatibility(manifest)).toBeUndefined()

          const dir = join(home, 'profiles', 'test')
          const installAnchor = join(home, 'package.json')
          writeFileSync(installAnchor, JSON.stringify({ name: 'installation', dependencies: {} }))
          initProfile(dir, [])
          expect(readProfileVersionExemptions(dir)).toEqual({})

          // 2. Full pnpm closed loop for zero-dependency packages; offline extraction for packages with runtime deps.
          if (!hasRuntimeDependencies(manifest)) {
            const context = { home, profile: 'test', dir, installAnchor, cwd: home }
            const installed = await runPluginCommand(context, ['add', source.path], pnpmOptions)
            expect(installed.exitCode, installed.output).toBe(0)
            expect(installed.incompatible).toBeUndefined()
            const afterInstall = readProfileManifest('test', dir)
            expect(afterInstall.dependencies).toHaveProperty(name)
            expect(afterInstall.dsh?.profile?.bundles).toContain(name)
            const bundleDir = resolveBundleDir('dsh', name, installAnchor, dir)
            expect(existsSync(join(bundleDir, 'package.json'))).toBe(true)
            assertPackageEntriesValid(bundleDir, manifest)
            verifyBundleLoadAndConfig(dir, installAnchor, name)

            const removed = await runPluginCommand(context, ['remove', name], pnpmOptions)
            expect(removed.exitCode, removed.output).toBe(0)
            const afterRemove = readProfileManifest('test', dir)
            expect(afterRemove.dependencies ?? {}).not.toHaveProperty(name)
            expect(afterRemove.dsh?.profile?.bundles ?? []).not.toContain(name)
            expect(existsSync(join(dir, 'node_modules', ...name.split('/')))).toBe(false)
            const afterRemoval = loadProfileDirectory('dsh', dir, installAnchor)
            expect(afterRemoval.layers.map(layer => layer.packageName)).not.toContain(name)
            expect(afterRemoval.skippedBundles).toEqual([])
          } else {
            const bundleDir = stageOfflineBundle(dir, extracted, name, manifest)
            assertPackageEntriesValid(bundleDir, manifest)
            verifyBundleLoadAndConfig(dir, installAnchor, name)
          }
        } finally {
          rmSync(home, { recursive: true, force: true })
        }
      },
    )
  }

  it.skipIf(!existsSync(sensevoiceSource.path))(
    'upgrade/voice-addon dsh-sensevoice-intranet-1.0.2.tgz: streaming manifest compat preflight',
    { timeout: 60_000 },
    async () => {
      const manifest = await readTarPackageJson(sensevoiceSource.path)
      expect(manifest.name).toBe(sensevoiceSource.expectedName)
      expect(evaluatePluginCompatibility(manifest)).toBeUndefined()
    },
  )
})
