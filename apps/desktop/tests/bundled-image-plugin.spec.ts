/** Bundled image generation is adopted once without replacing external plugin state. */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  initProfile, loadProfileDirectory, readProfileManifest, writeProfileManifest,
} from '@deepseek-ai/dsh-app-boot'
import { PROFILE_TEMPLATES } from '@deepseek-ai/dsh-official-bundles'
import { resolveDesktopPaths } from '../src/paths.ts'
import { DesktopProjectManager } from '../src/project-manager.ts'
import { runtimeFixture, writePackage } from './runtime-fixture.ts'

const roots: string[] = []
const plugin = 'dsh-image-gen'
const marker = '.desktop-image-gen-initialized'
const baseBundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']

function setup(): DesktopProjectManager {
  const root = mkdtempSync(join(tmpdir(), 'dsh-bundled-image-test-'))
  roots.push(root)
  const dsh = join(root, 'runtime')
  runtimeFixture(dsh)
  const directory = writePackage(join(dsh, 'node_modules'), plugin, {
    version: '0.9.1', dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  writeFileSync(join(directory, 'cordis.patch.yml'), '- insert:\n    - id: image-gen\n      name: dsh-image-gen\n      config:\n        provider: google\n')
  return new DesktopProjectManager(resolveDesktopPaths(join(root, 'home')), { dsh })
}

function bundles(manager: DesktopProjectManager): readonly string[] {
  return readProfileManifest('dsh', manager.paths.profile).dsh?.profile?.bundles ?? []
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('Desktop bundled image generation', () => {
  it('loads one bundled image layer on a fresh profile without installing dependencies', async () => {
    const manager = setup()
    await manager.applyRelease()
    await manager.applyRelease()
    const profile = loadProfileDirectory('dsh', manager.paths.profile,
      join(manager.runtime.dsh, 'node_modules/@deepseek-ai/dsh/package.json'))
    expect(profile.skippedBundles).toEqual([])
    expect(profile.layers.map(layer => layer.packageName)).toEqual([...baseBundles, plugin])
    expect(readProfileManifest('dsh', manager.paths.profile).dependencies).toEqual({})
    expect(existsSync(join(manager.paths.profile, 'node_modules'))).toBe(false)
    expect(existsSync(join(manager.paths.profile, marker))).toBe(true)
    expect(Object.values(PROFILE_TEMPLATES).every(template => !template.bundles.includes(plugin))).toBe(true)
  })

  it('adds image generation to an existing profile once and preserves its patch, lockfile, and other bundles', async () => {
    const manager = setup()
    initProfile(manager.paths.profile, [...baseBundles, 'another-plugin'])
    const patch = '# User configuration\n[]\n'
    const lockfile = 'lockfileVersion: 9.0\n'
    writeFileSync(join(manager.paths.profile, 'cordis.patch.yml'), patch)
    writeFileSync(join(manager.paths.profile, 'pnpm-lock.yaml'), lockfile)
    await manager.applyRelease()
    await manager.applyRelease()
    expect(bundles(manager)).toEqual([...baseBundles, 'another-plugin', plugin])
    expect(readFileSync(join(manager.paths.profile, 'cordis.patch.yml'), 'utf8')).toBe(patch)
    expect(readFileSync(join(manager.paths.profile, 'pnpm-lock.yaml'), 'utf8')).toBe(lockfile)
  })

  it.each([true, false])('preserves an existing external image plugin with enabled=%s', async (enabled) => {
    const manager = setup()
    initProfile(manager.paths.profile, [...baseBundles, ...enabled ? [plugin] : []])
    const manifest = readProfileManifest('dsh', manager.paths.profile)
    manifest.dependencies = { [plugin]: '0.8.0' }
    writeProfileManifest(manager.paths.profile, manifest)
    const external = join(manager.paths.profile, 'node_modules', plugin)
    mkdirSync(external, { recursive: true })
    writeFileSync(join(external, 'package.json'), '{"name":"dsh-image-gen","version":"0.8.0"}\n')
    const before = readFileSync(join(manager.paths.profile, 'package.json'), 'utf8')
    await manager.applyRelease()
    await manager.applyRelease()
    expect(readFileSync(join(manager.paths.profile, 'package.json'), 'utf8')).toBe(before)
    expect(readFileSync(join(external, 'package.json'), 'utf8')).toContain('0.8.0')
    expect(bundles(manager).filter(name => name === plugin)).toHaveLength(enabled ? 1 : 0)
  })

  it('keeps the bundled plugin disabled after the user deselects it', async () => {
    const manager = setup()
    await manager.applyRelease()
    const manifest = readProfileManifest('dsh', manager.paths.profile)
    manifest.dsh = { ...manifest.dsh, profile: { bundles: [...baseBundles] } }
    writeProfileManifest(manager.paths.profile, manifest)
    await manager.applyRelease()
    expect(bundles(manager)).toEqual(baseBundles)
  })

  it.each([true, false])('keeps image generation disabled after recovery with migration completed=%s', async (initialized) => {
    const manager = setup()
    if (initialized) await manager.applyRelease()
    else initProfile(manager.paths.profile, [...baseBundles, plugin])
    await manager.disableAllPlugins()
    await manager.applyRelease()
    expect(bundles(manager)).toEqual(baseBundles)
    expect(existsSync(join(manager.paths.profile, marker))).toBe(true)
  })

  it('does not mark a failed profile migration complete', async () => {
    const manager = setup()
    initProfile(manager.paths.profile, baseBundles)
    writeFileSync(join(manager.paths.profile, 'package.json'), '{broken')
    await expect(manager.applyRelease()).rejects.toThrow()
    expect(existsSync(join(manager.paths.profile, marker))).toBe(false)
    expect(readFileSync(join(manager.paths.profile, 'package.json'), 'utf8')).toBe('{broken')
  })
})
