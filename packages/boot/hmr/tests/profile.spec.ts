/** Profile watches share HMR's queue and readiness barrier without waiting for package installation. */
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import {
  boot, composeEntries, initProfile, readProfileManifest, readProfilePatches, readSystemPolicy, type ProfileContext,
} from '@deepseek-ai/dsh-app-boot'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { FSWatcher } from 'chokidar'
import { expect, it, onTestFinished, vi } from 'vitest'
import Hmr from '../src/index.ts'

const watchers = vi.hoisted(() => [] as FSWatcher[])
vi.mock('chokidar', async (original) => {
  const native = await original<typeof import('chokidar')>()
  return { ...native, watch: () => {
    const watcher = new native.FSWatcher()
    watchers.push(watcher)
    queueMicrotask(() => watcher.emit('ready'))
    return watcher
  } }
})

async function fixture(beforeWatch?: (profile: ProfileContext) => void, resources = false) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hmr-profile-')))
  const dir = join(home, 'profiles', 'test')
  initProfile(dir, [])
  if (resources) {
    const packageDir = join(dir, 'node_modules', 'resource-probe')
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: 'resource-probe', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
    writeFileSync(join(packageDir, 'cordis.patch.yml'), '- insert:\n    - id: probe\n      name: cordis:probe\n      config: { value: bundled }\n')
    const manifest = readProfileManifest('test', dir)
    manifest.dsh!.profile!.bundles = ['resource-probe']
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  }
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const profile: ProfileContext = {
    name: 'test', dir, patchPath: join(dir, 'cordis.patch.yml'), home, cwd: home,
    installAnchor: join(home, 'package.json'), startedBundles: [], overlays: [], telemetryDisabledEnv: undefined,
    ...resources ? { resourceStores: [{ packageName: 'resource-probe', directory: join(home, 'resources', 'deb'),
      defaults: [{ id: 'probe', config: { value: 'not-imported' } }] }] } : {},
  }
  const rows = [{ insert: [
    { id: 'timer', name: 'cordis:timer' },
    { id: 'hmr', name: 'cordis:hmr', config: { root: [] } },
    ...resources ? [] : [{ id: 'probe', name: 'cordis:probe', config: { value: 'initial' } }],
  ] }]
  writeFileSync(profile.patchPath, JSON.stringify(rows))
  let commit: (() => void) | undefined
  const start = watchers.length
  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (host) => {
    beforeWatch?.(profile)
    host.provide('profileContext', profile)
    host.provide('appReady', { onReady(listener) { commit = listener; return () => { commit = undefined } } })
    host.loader.builtins.timer = Timer
    host.loader.builtins.hmr = Hmr
    host.loader.builtins.probe = { apply(ctx: Context, config: { value: string }) { ctx.provide('profileProbe', config.value) } }
  })
  onTestFinished(async () => { await ctx.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  const configWatches = watchers.slice(start, start + 3 + (resources ? 1 : 0))
  const emit = (index: number, filename: string) => { configWatches[index]!.emit('change', filename) }
  const drain = () => ctx.hmr.runExclusive(async () => {})
  return { ctx, profile, dir, home, emit, drain, commit: () => commit?.() }
}

it('reloads private resource configuration and restores isolated defaults after cleanup', async () => {
  const f = await fixture(undefined, true)
  f.commit()
  expect(f.ctx.get('profileProbe')).toBe('not-imported')
  const directory = f.profile.resourceStores![0]!.directory
  const privatePatch = join(directory, 'cordis.patch.yml')
  mkdirSync(directory, { recursive: true })
  writeFileSync(privatePatch, '- id: probe\n  config: { value: imported-deb }\n')
  f.emit(2, privatePatch)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('imported-deb')
  const otherDirectory = join(f.home, 'resources', 'appimage')
  mkdirSync(otherDirectory)
  writeFileSync(join(otherDirectory, 'cordis.patch.yml'), '- id: probe\n  config: { value: imported-appimage }\n')
  rmSync(directory, { recursive: true })
  f.emit(2, privatePatch)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('not-imported')
  expect(readFileSync(join(otherDirectory, 'cordis.patch.yml'), 'utf8')).toContain('imported-appimage')
})

it('waits for application readiness and applies profile, home and manifest changes', async () => {
  const f = await fixture()
  const patches = [{ insert: [
    { id: 'timer', name: 'cordis:timer' }, { id: 'hmr', name: 'cordis:hmr', config: { root: [] } },
    { id: 'probe', name: 'cordis:probe', config: { value: 'edited' } },
  ] }]
  writeFileSync(f.profile.patchPath, JSON.stringify(patches))
  f.emit(0, f.profile.patchPath)
  let completed = false
  const drained = f.drain().then(() => { completed = true })
  await Promise.resolve(undefined)
  expect(completed).toBe(false)
  expect(f.ctx.get('profileProbe')).toBe('initial')
  f.commit()
  await drained
  expect(f.ctx.get('profileProbe')).toBe('edited')
  const homePatch = join(f.home, 'cordis.patch.yml')
  writeFileSync(homePatch, '- id: probe\n  config: { value: home }\n')
  f.emit(1, homePatch)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('home')
  rmSync(homePatch)
  const manifest = join(f.dir, 'package.json')
  f.emit(1, homePatch)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('edited')
  f.emit(2, manifest)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('edited')
})

it('applies configuration while a CLI operation holds the package writer lock', async () => {
  const f = await fixture()
  f.commit()
  await withFileLock(join(f.dir, 'package.json'), async () => {
    const original = readFileSync(f.profile.patchPath, 'utf8')
    writeFileSync(f.profile.patchPath, original.replace('initial', 'during-install'))
    f.emit(0, f.profile.patchPath)
    await f.drain()
    expect(f.ctx.get('profileProbe')).toBe('during-install')
  })
})

it('ignores dependency-only manifest changes and reloads a changed bundle list', async () => {
  const f = await fixture()
  f.commit()
  const include = [...f.ctx.loader.entries()].find(entry => entry.id === 'include')!
  const update = vi.spyOn(include, 'update')
  onTestFinished(() => { update.mockRestore() })
  const manifestPath = join(f.dir, 'package.json')
  const manifest = readProfileManifest('test', f.dir)
  manifest.dependencies = { added: '1.0.0' }
  delete manifest.dsh!.profile!.bundles
  writeFileSync(manifestPath, JSON.stringify(manifest))
  f.emit(2, manifestPath)
  await f.drain()
  expect(update).not.toHaveBeenCalled()
  const packageDir = join(f.dir, 'node_modules', 'added')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: 'added', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(packageDir, 'cordis.patch.yml'), '- insert:\n    - id: bundled\n      name: cordis:probe\n      disabled: true\n')
  manifest.dsh!.profile!.bundles = ['added']
  writeFileSync(manifestPath, JSON.stringify(manifest))
  f.emit(2, manifestPath)
  await f.drain()
  expect(update).toHaveBeenCalledOnce()
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(update).toHaveBeenCalledOnce()
  expect([...f.ctx.loader.entries()].some(entry => entry.id === 'include:bundled')).toBe(true)
})

it('cancels queued reloads when the application exits before readiness', async () => {
  const f = await fixture()
  f.emit(0, f.profile.patchPath)
  await f.ctx.fiber.dispose()
  f.commit()
  expect(f.ctx.get('hmr')).toBeUndefined()
})

it('reports unreadable inputs and recovers after the file is corrected', async () => {
  const f = await fixture()
  f.commit()
  const warn = vi.spyOn(f.ctx.logger, 'warn').mockImplementation(() => {})
  onTestFinished(() => { warn.mockRestore() })
  const original = readFileSync(f.profile.patchPath, 'utf8')
  rmSync(f.profile.patchPath)
  mkdirSync(f.profile.patchPath)
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(warn).toHaveBeenCalled()
  rmSync(f.profile.patchPath, { recursive: true })
  writeFileSync(f.profile.patchPath, original)
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(readFileSync(f.profile.patchPath, 'utf8')).toBe(original)
})

it('rejects a profile launcher that omits application readiness', async () => {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(process.cwd() + '/').href
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(Loader)
  await ctx.plugin(Timer)
  ctx.provide('profileContext', {} as ProfileContext)
  await expect(ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })).rejects.toThrow('Profile HMR requires application readiness')
})

it('cancels a queued module notification when startup is interrupted', async () => {
  const f = await fixture()
  const queued = Promise.withResolvers<undefined>()
  const hmr = f.ctx.hmr
  const run = hmr.runExclusive.bind(hmr)
  vi.spyOn(hmr, 'runExclusive').mockImplementation((operation) => { queued.resolve(undefined); return run(operation) })
  watchers.at(-1)!.emit('change', 'pending.mjs')
  await queued.promise
  await f.ctx.fiber.dispose()
  expect(f.ctx.get('hmr')).toBeUndefined()
})

it('logs unchanged inactive entries while applying an unrelated file edit', async () => {
  const f = await fixture()
  f.commit()
  const warn = vi.spyOn(f.ctx.logger, 'warn').mockImplementation(() => {})
  onTestFinished(() => { warn.mockRestore() })
  const initial = readFileSync(f.profile.patchPath, 'utf8')
  const rows = JSON.parse(initial) as { insert: { id: string; name: string }[] }[]
  rows[0]!.insert.push({ id: 'missing', name: './missing.mjs' })
  writeFileSync(f.profile.patchPath, JSON.stringify(rows))
  f.emit(0, f.profile.patchPath)
  await f.drain()
  warn.mockClear()
  writeFileSync(f.profile.patchPath, JSON.stringify(rows).replace('initial', 'edited'))
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('edited')
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('missing ('))
})

it('applies a patch edited after boot parsing but before watcher registration', async () => {
  const f = await fixture((profile) => {
    const original = readFileSync(profile.patchPath, 'utf8')
    writeFileSync(profile.patchPath, original.replace('initial', 'edited-during-boot'))
  })
  expect(f.ctx.get('profileProbe')).toBe('initial')
  f.commit()
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('edited-during-boot')
})

it('T14 preserves systemPolicy locks without duplicate stacking across profile HMR reloads', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hmr-profile-policy-')))
  const dir = join(home, 'profiles', 'test')
  initProfile(dir, [])
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const policyPath = join(home, 'policy.yml')
  const policyText = [
    '- id: probe',
    '  config:',
    '    value: policy-locked',
    '- id: banned',
    '  disabled: true',
    '',
  ].join('\n')
  writeFileSync(policyPath, policyText)
  const systemPolicy = readSystemPolicy({ overridePath: policyPath })
  // B1: the required system-prompt registry row must stay staged in every composition.
  const systemPromptDir = join(dir, 'node_modules', '@deepseek-ai', 'dsh-system-prompt')
  mkdirSync(systemPromptDir, { recursive: true })
  writeFileSync(join(systemPromptDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-system-prompt', version: '1.0.0', type: 'module', exports: './index.mjs',
  }))
  writeFileSync(join(systemPromptDir, 'index.mjs'), 'export function apply(ctx) { ctx.provide("systemPromptProbe", true) }\n')
  const systemPromptRow = { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' }
  const profile: ProfileContext = {
    name: 'test',
    dir,
    patchPath: join(dir, 'cordis.patch.yml'),
    home,
    cwd: home,
    installAnchor: join(home, 'package.json'),
    startedBundles: [],
    overlays: [],
    telemetryDisabledEnv: undefined,
    systemPolicy,
  }
  writeFileSync(profile.patchPath, JSON.stringify([{ insert: [
    { id: 'timer', name: 'cordis:timer' },
    { id: 'hmr', name: 'cordis:hmr', config: { root: [] } },
    systemPromptRow,
    { id: 'probe', name: 'cordis:probe', config: { value: 'initial', label: 'boot' } },
    { id: 'banned', name: 'cordis:banned' },
  ] }]))
  let commit: (() => void) | undefined
  const start = watchers.length
  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (host) => {
    host.provide('profileContext', profile)
    host.provide('appReady', { onReady(listener) { commit = listener; return () => { commit = undefined } } })
    host.loader.builtins.timer = Timer
    host.loader.builtins.hmr = Hmr
    host.loader.builtins.probe = {
      apply(inner: Context, config: { value: string; label?: string }) {
        inner.provide('profileProbe', config.label === undefined ? config.value : `${config.value}|${config.label}`)
      },
    }
    host.loader.builtins.banned = {
      apply(inner: Context) {
        inner.provide('bannedProbe', 'active')
      },
    }
  })
  onTestFinished(async () => { await ctx.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  expect(ctx.get('profileProbe')).toBe('policy-locked|boot')
  expect(ctx.get('bannedProbe')).toBeUndefined()
  const configWatches = watchers.slice(start, start + 3)
  expect(configWatches).toHaveLength(3)
  commit?.()
  writeFileSync(profile.patchPath, JSON.stringify([{ insert: [
    { id: 'timer', name: 'cordis:timer' },
    { id: 'hmr', name: 'cordis:hmr', config: { root: [] } },
    systemPromptRow,
    { id: 'probe', name: 'cordis:probe', config: { value: 'profile-bypass', label: 'reloaded-profile' } },
    { id: 'banned', name: 'cordis:banned', disabled: false },
  ] }]))
  configWatches[0]?.emit('change', profile.patchPath)
  await ctx.hmr.runExclusive(async () => {})
  expect(ctx.get('profileProbe')).toBe('policy-locked|reloaded-profile')
  expect(ctx.get('bannedProbe')).toBeUndefined()
  const homePatch = join(home, 'cordis.patch.yml')
  writeFileSync(homePatch, [
    '- id: probe',
    '  config:',
    '    value: !!js "\'home-bypass\'"',
    '    label: reloaded-home',
    '- id: banned',
    '  disabled: false',
    '',
  ].join('\n'))
  configWatches[1]?.emit('change', homePatch)
  await ctx.hmr.runExclusive(async () => {})
  expect(ctx.get('profileProbe')).toBe('policy-locked|reloaded-home')
  expect(ctx.get('bannedProbe')).toBeUndefined()
  const liveEntries = [...ctx.loader.entries()].filter(entry => entry.options.id === 'probe' || entry.options.id === 'banned')
  expect(liveEntries.map(entry => ({ id: entry.options.id, disabled: entry.options.disabled }))).toEqual([
    { id: 'probe', disabled: undefined },
    { id: 'banned', disabled: true },
  ])
  expect(liveEntries[0]?.options.config).toEqual({ value: 'policy-locked', label: 'reloaded-home' })
  expect(liveEntries[1]?.options.config).toBeUndefined()
  const composed = composeEntries([readProfilePatches('test', profile)])
  expect(composed.filter(entry => entry.id === 'probe')).toEqual([
    { id: 'probe', name: 'cordis:probe', config: { value: 'policy-locked', label: 'reloaded-home' } },
  ])
  expect(composed.filter(entry => entry.id === 'banned')).toEqual([
    { id: 'banned', name: 'cordis:banned', disabled: true },
  ])
  expect(readFileSync(policyPath, 'utf8')).toBe(policyText)
})
