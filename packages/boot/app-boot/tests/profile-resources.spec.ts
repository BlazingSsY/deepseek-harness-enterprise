/** Launcher-owned resource configuration overrides legacy shared paths without changing the profile. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import {
  composeEntries, initProfile, readProfilePatches, readProfileResourcePatches, writeProfileManifest,
  type ProfileContext, type ProfileResourceStore,
} from '../src/index.ts'

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-profile-resources-'))
  onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
  const dir = join(home, 'profiles', 'desktop')
  const bundle = join(home, 'node_modules', 'resource-bundle')
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(home, 'package.json'), JSON.stringify({ dependencies: { 'resource-bundle': '1.0.0' } }))
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({ name: 'resource-bundle', version: '1.0.0',
    dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: [
    { id: 'voice', name: 'voice-provider', config: { model: 'bundled', threads: 2 } },
  ] }]))
  initProfile(dir, ['resource-bundle'])
  writeFileSync(join(dir, 'cordis.patch.yml'), '- id: voice\n  config: { model: old-profile, threads: 4 }\n')
  writeFileSync(join(home, 'cordis.patch.yml'), '- id: voice\n  config: { model: old-home, threads: 6 }\n')
  const store: ProfileResourceStore = { packageName: 'resource-bundle', directory: join(home, 'voice-deb'),
    defaults: [{ id: 'voice', name: 'voice-provider', config: { model: join(home, 'voice-deb', 'missing') } }] }
  const context: ProfileContext = { name: 'desktop', dir, home, cwd: home, patchPath: join(dir, 'cordis.patch.yml'),
    installAnchor: join(home, 'package.json'), startedBundles: ['resource-bundle'],
    overlays: [{ id: 'voice', config: { model: 'old-overlay', threads: 8 } }], resourceStores: [store], telemetryDisabledEnv: undefined }
  const effective = (): unknown => composeEntries([readProfilePatches('test', context)]).find(row => row.id === 'voice')?.config
  return { context, store, effective }
}

it('overrides shared resource paths, rereads the private patch, and returns to isolated defaults after deletion', () => {
  const { context, store, effective } = fixture()
  const before = readFileSync(context.patchPath, 'utf8')
  expect(effective()).toEqual({ model: join(store.directory, 'missing'), threads: 8 })
  mkdirSync(store.directory)
  const patch = join(store.directory, 'cordis.patch.yml')
  writeFileSync(patch, JSON.stringify([{ id: 'voice', config: { model: join(store.directory, 'imported'), threads: 12 } }]))
  expect(effective()).toEqual({ model: join(store.directory, 'imported'), threads: 12 })
  writeFileSync(patch, JSON.stringify([{ id: 'voice', config: { model: join(store.directory, 'imported') } }]))
  expect(effective()).toEqual({ model: join(store.directory, 'imported'), threads: 8 })
  rmSync(store.directory, { recursive: true })
  expect(effective()).toEqual({ model: join(store.directory, 'missing'), threads: 8 })
  expect(readFileSync(context.patchPath, 'utf8')).toBe(before)
})

it('does not activate a bundle or read its private patch when it is unselected', () => {
  const { context, store } = fixture()
  writeProfileManifest(context.dir, { dsh: { profile: { bundles: [] } } })
  mkdirSync(store.directory)
  writeFileSync(join(store.directory, 'cordis.patch.yml'), 'invalid: [yaml')
  const quiet = { ...context, overlays: [], patchPath: join(context.dir, 'missing.yml'), home: join(context.home, 'other') }
  expect(composeEntries([readProfilePatches('test', quiet)])).toEqual([])
})

it('clears inherited explicit model paths so provider downloads stay in the launcher data root', () => {
  const { store } = fixture()
  const entries = [{ id: 'voice', name: 'voice-provider', config: {
    dataRoot: '/old-cache', modelDirectory: '/old-model', vadModelPath: '/old-vad', threads: 4,
  } }]
  const scoped = { ...store, defaults: [{ id: 'voice', config: {
    dataRoot: store.directory, modelDirectory: undefined, vadModelPath: undefined,
  } }] }
  const rows = composeEntries([[{ insert: entries }], readProfileResourcePatches('test', scoped, entries)])
  expect(rows[0]?.config).toEqual({ dataRoot: store.directory, modelDirectory: undefined, vadModelPath: undefined, threads: 4 })
  const config: unknown = rows[0]?.config
  expect(typeof config === 'object' && config !== null && Object.hasOwn(config, 'modelDirectory')).toBe(true)
})

it('reports malformed private configuration and unsupported whole-config expressions', () => {
  const { store, effective } = fixture()
  mkdirSync(store.directory)
  writeFileSync(join(store.directory, 'cordis.patch.yml'), 'invalid: [yaml')
  expect(effective).toThrow('failed to parse patches')
  rmSync(join(store.directory, 'cordis.patch.yml'))
  expect(() => readProfileResourcePatches('test', store,
    [{ id: 'voice', name: 'voice-provider', config: { __jsExpr: 'externalConfiguration' } }]))
    .toThrow('resource defaults require object plugin configuration')
})
