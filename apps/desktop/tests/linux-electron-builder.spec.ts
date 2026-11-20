import { chmod, cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { lstatSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { LinuxTargetHelper } from 'app-builder-lib/out/targets/LinuxTargetHelper.js'
import FpmTarget from 'app-builder-lib/out/targets/FpmTarget.js'
import { createLinuxElectronBuilderConfig } from '../linux-electron-builder.config.mjs'
import { runtimeFixture } from './runtime-fixture.ts'

vi.mock('/apps/desktop/lib/types/runtime-tree.js', async () => import('../src/runtime-tree.ts'))

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
const nativeBinary = 'ELF fixture dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX\x01\x0200'
const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

it('validates DEB metadata with a distribution maintainer when the upstream author has no email', async () => {
  const config = createLinuxElectronBuilderConfig({ DSH_DESKTOP_TARGET_ARCH: 'x64' })
  const metadata = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    author: { name: string; email?: string }
    homepage: string
  }
  expect(metadata.author.email).toBeUndefined()
  // Exercise the pinned builder's metadata check without starting its asynchronous script generation.
  const target: FpmTarget = Object.assign(Object.create(FpmTarget.prototype) as FpmTarget, {
    options: { ...config.linux, ...config.deb },
    packager: { info: { metadata }, appInfo: { computePackageUrl: async () => metadata.homepage } },
  })
  await expect(target.checkOptions()).resolves.toMatchObject({
    name: 'deepseek-harness', maintainer: 'BlazingSsY <140572210+BlazingSsY@users.noreply.github.com>',
  })
  const withoutMaintainer: FpmTarget = Object.assign(Object.create(FpmTarget.prototype) as FpmTarget, target, {
    options: { ...target.options, maintainer: undefined },
  })
  await expect(withoutMaintainer.checkOptions()).rejects.toThrow("Please specify author 'email'")
})

async function fixture(includeRuntime: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'linux-builder-'))
  roots.push(root)
  const target = join(root, '.desktop-build/targets/linux-x64')
  const appOutDir = join(target, 'artifacts/linux-unpacked')
  const resources = join(appOutDir, 'resources')
  const source = join(target, 'dsh')
  const descriptor = { ...runtimeFixture(source, manifest.version), platform: 'linux', arch: 'x64' }
  await writeFile(join(source, 'desktop-runtime.json'), `${JSON.stringify(descriptor, undefined, 2)}\n`)
  for (const [path, body] of [
    [join(resources, 'app/lib/main.js'), 'export {}'],
    [join(appOutDir, 'deepseek-harness'), nativeBinary],
    [join(resources, 'runtime/primary-runtime/runtime.json'), '{}'],
    [join(resources, 'runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs'), 'export {}'],
  ]) {
    await mkdir(dirname(path!), { recursive: true })
    await writeFile(path!, body!, { mode: 0o600 })
  }
  await chmod(appOutDir, 0o700)
  await chmod(join(appOutDir, 'deepseek-harness'), 0o700)
  if (includeRuntime) await cp(source, join(resources, 'app/dsh'), { recursive: true })
  return { root, target, appOutDir, resources, config: createLinuxElectronBuilderConfig({ DSH_DESKTOP_TARGET_ARCH: 'x64' }, target) }
}

it.each(['x64', 'arm64'])('maps the complete prepared Linux %s runtime and shell files', (arch) => {
  const config = createLinuxElectronBuilderConfig({ DSH_DESKTOP_TARGET_ARCH: arch })
  expect(config.electronFuses).toBeUndefined()
  expect(config.electronDist).toContain(`linux-${arch}/electron`)
  expect(config.files).toContain('lib/main.js')
  expect(config.files).toContain('!**/._*')
  if (!Array.isArray(config.files) || !Array.isArray(config.extraResources)) throw new Error('missing Linux file mappings')
  const mappings = config.files.filter(file => typeof file !== 'string')
  expect(mappings.some(file => file.to === 'dsh' && file.from?.endsWith(`linux-${arch}/dsh`))).toBe(true)
  expect(mappings.some(file => file.to === 'dsh/node_modules' && file.from?.endsWith(`linux-${arch}/dsh/node_modules`))).toBe(true)
  expect(config.extraResources.some(file => typeof file !== 'string' && file.to === 'runtime'
    && file.from?.endsWith(`linux-${arch}/runtime`))).toBe(true)
})

it('packages lifecycle hooks and the system interpreter for DEB-only voice cleanup', () => {
  const config = createLinuxElectronBuilderConfig({ DSH_DESKTOP_TARGET_ARCH: 'x64', DSH_KYLIN_REVISION: '2' })
  expect(config.deb?.depends).toContain('python3')
  expect(config.deb?.afterRemove).toMatch(/linux-x64\/voice-after-remove\.tpl$/u)
  expect(config.deb?.fpm).toEqual([expect.stringMatching(/^--before-remove=.*linux-x64\/voice-before-remove\.sh$/u)])
})

it('provides readable DEB lifecycle scripts before packing a fresh target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'linux-builder-hooks-'))
  roots.push(root)
  const target = join(root, 'fresh/linux-x64')
  const config = createLinuxElectronBuilderConfig({ DSH_DESKTOP_TARGET_ARCH: 'x64' }, target)
  const beforeRemoveOption = config.deb?.fpm?.find(option => option.startsWith('--before-remove='))
  const afterRemove = config.deb?.afterRemove
  if (beforeRemoveOption === undefined || afterRemove === undefined || afterRemove === null) {
    throw new Error('missing DEB lifecycle scripts')
  }
  expect(readFileSync(beforeRemoveOption.slice('--before-remove='.length), 'utf8'))
    .toContain("/usr/bin/python3 - 'before-remove'")
  expect(readFileSync(afterRemove, 'utf8')).toContain("/usr/bin/python3 - 'after-remove'")
})

it('associates Linux windows with the installed desktop entry and application icon', async () => {
  const config = createLinuxElectronBuilderConfig({ DSH_DESKTOP_TARGET_ARCH: 'x64' })
  const linux = config.linux
  if (linux === undefined || linux === null) throw new Error('missing Linux metadata')
  const packagedManifest = { ...manifest, ...config.extraMetadata }
  expect(packagedManifest.desktopName).toBe('deepseek-harness.desktop')
  expect(linux.syncDesktopName).toBe(true)
  const packager = {
    info: { metadata: packagedManifest },
    appInfo: { productName: config.productName, sanitizedProductName: config.productName },
    executableName: linux.executableName,
    platformSpecificBuildOptions: linux,
    fileAssociations: [],
    config,
  }
  const helper = { packager, getDescription: () => linux.description }
  expect(LinuxTargetHelper.prototype.getDesktopFileName.call(helper)).toBe('deepseek-harness')
  const entry = await LinuxTargetHelper.prototype.computeDesktopEntry.call(helper, linux)
  expect(entry).toContain('StartupWMClass=deepseek-harness\n')
  expect(entry).toContain('Icon=deepseek-harness\n')
  expect(entry).toContain('Exec="/opt/DeepSeek Harness/deepseek-harness" %U\n')
  const appImageEntry = await LinuxTargetHelper.prototype.computeDesktopEntry.call(
    helper, { ...linux, ...config.appImage }, 'AppRun %U',
  )
  expect(appImageEntry).toContain('StartupWMClass=deepseek-harness-appimage\n')
  expect(appImageEntry).toContain('Icon=deepseek-harness\n')
  expect(appImageEntry).toContain('Exec=AppRun %U\n')
})

it('uses the staged standard Linux icon set for menus and a 256px native window icon', async () => {
  const input = await fixture(true)
  expect(input.config.linux?.icon).toBe(join(input.target, 'icons'))
  expect(input.config.extraResources).toContainEqual({ from: join(input.target, 'icons/256x256.png'), to: 'icon.png' })
})

it('records the source commit and local changes in the packaged manifest', () => {
  const commit = '0123456789abcdef0123456789abcdef01234567'
  const config = createLinuxElectronBuilderConfig({
    DSH_DESKTOP_TARGET_ARCH: 'x64', DSH_DESKTOP_BUILD_COMMIT: commit, DSH_DESKTOP_BUILD_DIRTY: '1',
  })
  expect(config.extraMetadata).toMatchObject({ dshBuildCommit: commit, dshBuildDirty: true })
})

it.each(['x64', 'arm64'])('assigns a newer Debian iteration and distinct %s artifact names to a Kylin revision', (arch) => {
  const config = createLinuxElectronBuilderConfig({ DSH_DESKTOP_TARGET_ARCH: arch, DSH_KYLIN_REVISION: '2' })
  expect(config.buildNumber).toBe('kylin.2')
  expect(config.linux?.artifactName).toBe(`deepseek-harness-${manifest.version}-kylin.2-\${arch}.\${ext}`)
  expect(config.deb?.artifactName).toBe(`deepseek-harness_${manifest.version}-kylin.2_\${arch}.\${ext}`)
  expect(config.extraMetadata).toMatchObject({ dshKylinRevision: 2, dshKylinVersion: `${manifest.version}-kylin.2` })
  expect(config.extraMetadata.version).toBeUndefined()
  expect(LinuxTargetHelper.prototype.getSanitizedVersion.call({ packager: { appInfo: manifest } }, 'deb'))
    .toBe(manifest.version.replaceAll('-', '~'))
})

it('preserves the original package version and names without a Kylin revision', () => {
  const config = createLinuxElectronBuilderConfig({ DSH_DESKTOP_TARGET_ARCH: 'x64' })
  expect(config.buildNumber).toBeUndefined()
  expect(config.linux?.artifactName).toBe('deepseek-harness-${version}-${arch}.${ext}')
  expect(config.deb?.artifactName).toBe('deepseek-harness_${version}_${arch}.${ext}')
  expect(config.extraMetadata).not.toHaveProperty('dshKylinRevision')
})

it('rejects an invalid Kylin revision before assembling the Linux payload', () => {
  expect(() => createLinuxElectronBuilderConfig({ DSH_DESKTOP_TARGET_ARCH: 'x64', DSH_KYLIN_REVISION: '01' }))
    .toThrow('DSH_KYLIN_REVISION must be a positive safe integer')
})

it('uses ordinary Linux files when probing for an absent optional Office engine', async () => {
  const input = await fixture(true)
  expect(input.config.asar).toBe(false)
  const require = createRequire(join(input.resources, 'app/dsh/node_modules/@deepseek-ai/libreoffice-kit/lib/index.js'))
  const name = '@deepseek-ai/libreoffice-kit-linux-x64-glibc'
  const installed = require.resolve.paths(name)?.some(directory =>
    lstatSync(join(directory, name), { throwIfNoEntry: false }) !== undefined)
  expect(installed).toBe(false)
})

it.skipIf(process.platform === 'win32')('assembles readable application resources and retains the prepared runtime descriptor', async () => {
  const input = await fixture(true)
  await input.config.afterPack({ appOutDir: input.appOutDir })
  for (const path of [input.appOutDir, input.resources, join(input.appOutDir, 'deepseek-harness')]) {
    expect((await lstat(path)).mode & 0o777).toBe(0o755)
  }
  expect(await readFile(join(input.appOutDir, 'deepseek-harness.bin'), 'utf8')).toBe(nativeBinary.slice(0, -2) + '10')
  expect(await readFile(join(input.appOutDir, 'deepseek-harness'), 'utf8')).toContain('exec \"$binary\" \"$@\"')
  expect((await lstat(join(input.resources, 'app/lib/main.js'))).mode & 0o777).toBe(0o644)
  expect(await readFile(join(input.resources, 'app/dsh/desktop-runtime.json'), 'utf8'))
    .toBe(await readFile(join(input.target, 'dsh/desktop-runtime.json'), 'utf8'))
})

it.skipIf(process.platform === 'win32')('rejects a shell-only application before emitting installers', async () => {
  const input = await fixture(false)
  await expect(input.config.afterPack({ appOutDir: input.appOutDir })).rejects.toThrow(/dsh/u)
})

it.skipIf(process.platform === 'win32')('verifies every installed runtime file against the prepared inventory', async () => {
  const input = await fixture(true)
  await writeFile(join(input.resources, 'app/dsh/node_modules/@deepseek-ai/dsh-base/index.js'), 'changed bytes')
  await expect(input.config.afterPack({ appOutDir: input.appOutDir })).rejects.toThrow('integrity verification failed')
})
