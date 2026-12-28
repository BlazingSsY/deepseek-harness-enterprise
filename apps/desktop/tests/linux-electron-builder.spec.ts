import { chmod, cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { lstatSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { LinuxTargetHelper } from 'app-builder-lib/out/targets/LinuxTargetHelper.js'
import FpmTarget from 'app-builder-lib/out/targets/FpmTarget.js'
import { createLinuxElectronBuilderConfig } from '../linux-electron-builder.config.mjs'
import { runtimeFixture } from './runtime-fixture.ts'
import { smokeDesktopRuntime } from '../scripts/smoke-runtime.ts'
import { DesktopHostProcess } from '../src/host-process.ts'

vi.mock('../src/host-process.ts', { spy: true })

vi.mock('/apps/desktop/lib/types/runtime-tree.js', async () => import('../src/runtime-tree.ts'))

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
const nativeBinary = 'ELF fixture dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX\x01\x0200'
const embed = { schema: 1, authBase: 'https://auth.intra.test/auth', gatewayBase: 'https://gw.intra.test/v1', clientKey: 'k-s60-builder-fixture' }
const defaultPolicy = readFileSync(new URL('../../../packages/boot/app-boot/resources/default-policy.yml', import.meta.url), 'utf8')
const thirdPartyNotices = readFileSync(new URL('../../../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8')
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
    name: 'jz-harness', maintainer: 'BlazingSsY <140572210+BlazingSsY@users.noreply.github.com>',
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
  const descriptor = { ...runtimeFixture(source, manifest.version), platform: 'linux' as const, arch: 'x64' }
  await writeFile(join(source, 'desktop-runtime.json'), `${JSON.stringify(descriptor, undefined, 2)}\n`)
  for (const [path, body] of [
    [join(target, 'runtime/enterprise/enterprise.json'), JSON.stringify(embed)],
    [join(resources, 'runtime/enterprise/enterprise.json'), JSON.stringify(embed)],
    [join(target, 'runtime/enterprise/policy.yml'), defaultPolicy],
    [join(resources, 'runtime/enterprise/policy.yml'), defaultPolicy],
    [join(resources, 'THIRD_PARTY_NOTICES.md'), thirdPartyNotices],
    [join(resources, 'app/lib/main.js'), 'export {}'],
    [join(appOutDir, 'jz-harness'), nativeBinary],
    [join(resources, 'runtime/primary-runtime/runtime.json'), '{}'],
    [join(resources, 'runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs'), 'export {}'],
  ]) {
    await mkdir(dirname(path!), { recursive: true })
    await writeFile(path!, body!, { mode: 0o600 })
  }
  await chmod(appOutDir, 0o700)
  await chmod(join(appOutDir, 'jz-harness'), 0o700)
  if (includeRuntime) await cp(source, join(resources, 'app/dsh'), { recursive: true })
  return { root, target, appOutDir, resources, descriptor, config: createLinuxElectronBuilderConfig({ DSH_DESKTOP_TARGET_ARCH: 'x64' }, target) }
}

it.each(['x64', 'arm64'])('maps the complete prepared Linux %s runtime and shell files', (arch) => {
  const config = createLinuxElectronBuilderConfig({ DSH_DESKTOP_TARGET_ARCH: arch })
  const normalize = (value: string | undefined): string => (value ?? '').replaceAll('\\', '/')
  expect(config.electronFuses).toBeUndefined()
  expect(typeof config.electronDist).toBe('string')
  expect(typeof config.electronDist === 'string' ? normalize(config.electronDist) : undefined).toContain(`linux-${arch}/electron`)
  expect(config.files).toContain('lib/main.js')
  expect(config.files).toContain('!**/._*')
  if (!Array.isArray(config.files) || !Array.isArray(config.extraResources)) throw new Error('missing Linux file mappings')
  const mappings = config.files.filter(file => typeof file !== 'string')
  expect(mappings.some(file => file.to === 'dsh' && normalize(file.from).endsWith(`linux-${arch}/dsh`))).toBe(true)
  expect(mappings.some(file => file.to === 'dsh/node_modules' && normalize(file.from).endsWith(`linux-${arch}/dsh/node_modules`))).toBe(true)
  expect(config.extraResources.some(file => typeof file !== 'string' && file.to === 'runtime'
    && normalize(file.from).endsWith(`linux-${arch}/runtime`))).toBe(true)
  expect(config.extraResources.some(file => typeof file !== 'string' && file.to === 'THIRD_PARTY_NOTICES.md'
    && normalize(file.from).endsWith('THIRD_PARTY_NOTICES.md'))).toBe(true)
})

it('packages lifecycle hooks and the system interpreter for DEB-only voice cleanup', () => {
  const config = createLinuxElectronBuilderConfig({ DSH_DESKTOP_TARGET_ARCH: 'x64', DSH_KYLIN_REVISION: '2' })
  expect(config.deb?.depends).toContain('python3')
  expect(config.deb?.afterRemove?.replaceAll('\\', '/')).toMatch(/linux-x64\/voice-after-remove\.tpl$/u)
  expect(config.deb?.fpm?.map(flag => flag.replaceAll('\\', '/')))
    .toEqual([expect.stringMatching(/^--before-remove=.*linux-x64\/voice-before-remove\.sh$/u)])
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
  expect(packagedManifest.desktopName).toBe('jz-harness.desktop')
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
  expect(LinuxTargetHelper.prototype.getDesktopFileName.call(helper)).toBe('jz-harness')
  expect(config.productName).toBe('jz-harness')
  expect(config.appId).toBe('com.deepseek.harness.desktop')
  expect(linux.executableName).toBe('jz-harness')
  expect(config.deb?.packageName).toBe('jz-harness')
  expect(config.protocols).toEqual([{ name: 'JZ Harness', schemes: ['dsh'] }])
  const entry = await LinuxTargetHelper.prototype.computeDesktopEntry.call(helper, linux)
  expect(entry).toContain('Name=JZ Harness\n')
  expect(entry).toContain('Name[zh_CN]=机载Harness办公助手\n')
  expect(entry).toContain('Comment=专为企业内网定制的 机载Harness办公助手 智能体桌面端\n')
  expect(entry).toContain('StartupWMClass=jz-harness\n')
  expect(entry).toContain('MimeType=x-scheme-handler/dsh;\n')
  expect(entry).toContain('Icon=jz-harness\n')
  expect(entry).toContain('Exec=/opt/jz-harness/jz-harness %U\n')
  const appImageEntry = await LinuxTargetHelper.prototype.computeDesktopEntry.call(
    helper, { ...linux, ...config.appImage }, 'AppRun %U',
  )
  expect(appImageEntry).toContain('Name=JZ Harness\n')
  expect(appImageEntry).toContain('Name[zh_CN]=机载Harness办公助手\n')
  expect(appImageEntry).toContain('Comment=专为企业内网定制的 机载Harness办公助手 智能体桌面端\n')
  expect(appImageEntry).toContain('StartupWMClass=jz-harness-appimage\n')
  expect(appImageEntry).toContain('MimeType=x-scheme-handler/dsh;\n')
  expect(appImageEntry).toContain('Icon=jz-harness\n')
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
  expect(config.linux?.artifactName).toBe(`jz-harness-${manifest.version}-kylin.2-\${arch}.\${ext}`)
  expect(config.deb?.artifactName).toBe(`jz-harness_${manifest.version}-kylin.2_\${arch}.\${ext}`)
  expect(config.extraMetadata).toMatchObject({ dshKylinRevision: 2, dshKylinVersion: `${manifest.version}-kylin.2` })
  expect(config.extraMetadata.version).toBeUndefined()
  expect(LinuxTargetHelper.prototype.getSanitizedVersion.call({ packager: { appInfo: manifest } }, 'deb'))
    .toBe(manifest.version.replaceAll('-', '~'))
})

it.each([undefined, ''])('uses the fixed -kylin tag and keeps version untouched when DSH_KYLIN_REVISION is %j', (revision) => {
  const env: NodeJS.ProcessEnv = revision === undefined
    ? { DSH_DESKTOP_TARGET_ARCH: 'x64' }
    : { DSH_DESKTOP_TARGET_ARCH: 'x64', DSH_KYLIN_REVISION: revision }
  const config = createLinuxElectronBuilderConfig(env)
  expect(config.buildNumber).toBe('kylin')
  expect(config.linux?.artifactName).toBe(`jz-harness-${manifest.version}-kylin-\${arch}.\${ext}`)
  expect(config.deb?.artifactName).toBe(`jz-harness_${manifest.version}-kylin_\${arch}.\${ext}`)
  expect(config.extraMetadata).toMatchObject({ dshKylinVersion: `${manifest.version}-kylin` })
  expect(config.extraMetadata).not.toHaveProperty('dshKylinRevision')
  expect(config.extraMetadata.version).toBeUndefined()
})

it('rejects an invalid Kylin revision before assembling the Linux payload', () => {
  expect(() => createLinuxElectronBuilderConfig({ DSH_DESKTOP_TARGET_ARCH: 'x64', DSH_KYLIN_REVISION: '01' }))
    .toThrow(/DSH_KYLIN_REVISION must be.*positive safe integer/u)
})

it('uses ordinary Linux files when probing for an absent optional Office engine', async () => {
  const input = await fixture(true)
  expect(input.config.asar).toBe(false)
  const require = createRequire(join(input.resources, 'app/dsh/node_modules/@deepseek-ai/libreoffice-kit/lib/index.js'))
  const name = '@deepseek-ai/libreoffice-kit-linux-x64-glibc'
  const searchPaths = (require.resolve.paths(name) ?? []).filter(
    directory => directory === input.root || directory.startsWith(input.root + sep),
  )
  expect(searchPaths.length).toBeGreaterThan(0)
  const installed = searchPaths.some(directory =>
    lstatSync(join(directory, name), { throwIfNoEntry: false }) !== undefined)
  expect(installed).toBe(false)
})

it.skipIf(process.platform === 'win32')('assembles readable application resources and retains the prepared runtime descriptor', async () => {
  const input = await fixture(true)
  await input.config.afterPack({ appOutDir: input.appOutDir })
  for (const path of [input.appOutDir, input.resources, join(input.appOutDir, 'jz-harness')]) {
    expect((await lstat(path)).mode & 0o777).toBe(0o755)
  }
  expect(await readFile(join(input.appOutDir, 'jz-harness.bin'), 'utf8')).toBe(nativeBinary.slice(0, -2) + '10')
  expect(await readFile(join(input.appOutDir, 'jz-harness'), 'utf8')).toContain('exec \"$binary\" \"$@\"')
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

it.each(['beforePack', 'afterPack'] as const)('T3 %s rejects missing and damaged enterprise resources at its own root', async (stage) => {
  const input = await fixture(true)
  const file = join(stage === 'beforePack' ? input.target : input.resources, 'runtime/enterprise/enterprise.json')
  const run = () => stage === 'beforePack' ? input.config.beforePack() : input.config.afterPack({ appOutDir: input.appOutDir })
  await rm(file)
  await expect(run()).rejects.toThrow(/enterprise\.json/u)
  await writeFile(file, '{"clientKey":"k-s60-builder-fixture" broken}')
  const damaged = run()
  await expect(damaged).rejects.toThrow(/enterprise\.json/u)
  await expect(damaged).rejects.not.toThrow(/s60-builder/u)
  await writeFile(file, JSON.stringify({ ...embed, gatewayBase: 'http://gw.intra.test' }))
  await expect(run()).rejects.toThrow(/gatewayBase/u)
})

it('T4 rejects a valid installed configuration that differs from the prepared bytes', async () => {
  const input = await fixture(true)
  await writeFile(join(input.resources, 'runtime/enterprise/enterprise.json'), JSON.stringify(embed, undefined, 2))
  await expect(input.config.afterPack({ appOutDir: input.appOutDir })).rejects.toThrow(/enterprise\.json.*differs/u)
})

it.each(['beforePack', 'afterPack'] as const)('S78 %s rejects missing, blank, or unsafe policy.yml at its own root', async (stage) => {
  const input = await fixture(true)
  const file = join(stage === 'beforePack' ? input.target : input.resources, 'runtime/enterprise/policy.yml')
  const run = () => stage === 'beforePack' ? input.config.beforePack() : input.config.afterPack({ appOutDir: input.appOutDir })
  await rm(file)
  await expect(run()).rejects.toThrow(/policy\.yml/u)
  await writeFile(file, '   \n')
  await expect(run()).rejects.toThrow(/policy\.yml/u)
  await writeFile(file, '- id: sandbox\n  disabled: !!js "false"\n')
  await expect(run()).rejects.toThrow(/policy\.yml/u)
  await writeFile(file, 'invalid: [unclosed\n')
  await expect(run()).rejects.toThrow(/policy\.yml/u)
})

it('S78 rejects a valid installed policy.yml that differs from the prepared bytes', async () => {
  const input = await fixture(true)
  await writeFile(join(input.resources, 'runtime/enterprise/policy.yml'), '[]\n')
  await expect(input.config.afterPack({ appOutDir: input.appOutDir })).rejects.toThrow(/policy\.yml.*differs/u)
})

it.each(['prepared', 'installed'] as const)('T2 smoke passes the %s enterprise resource to the Host and CLI', async (stage) => {
  const input = await fixture(true)
  const dsh = stage === 'prepared' ? join(input.target, 'dsh') : join(input.resources, 'app/dsh')
  const runtime = join(stage === 'prepared' ? input.target : input.resources, 'runtime')
  const expected = join(runtime, 'enterprise/enterprise.json')
  const expectedPolicy = join(runtime, 'enterprise/policy.yml')
  const trace = join(input.root, 'cli-inputs.json')
  const cli = join(dsh, 'node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')
  await writeFile(cli, [
    "void import('node:fs').then(({ readFileSync, writeFileSync }) => {",
    '  const path = process.env.DSH_DESKTOP_ENTERPRISE_CONFIG',
    '  const policyPath = process.env.DSH_DESKTOP_SYSTEM_POLICY',
    "  const config = JSON.parse(readFileSync(path, 'utf8'))",
    '  writeFileSync(process.env.S60_TRACE, JSON.stringify({ path, schema: config.schema, deploy: process.env.DSH_ENTERPRISE_DEPLOY_PATH, policyPath, policyOverride: process.env.DSH_SYSTEM_POLICY_OVERRIDE }))',
    "  process.stderr.write('S60 captured CLI inputs')",
    '  process.exitCode = 42',
    '})',
  ].join('\n'))
  const environment = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, S60_TRACE: trace,
    DSH_DESKTOP_ENTERPRISE_CONFIG: join(input.root, 'decoy.json'), DSH_ENTERPRISE_DEPLOY_PATH: join(input.root, 'decoy.yml'),
    DSH_DESKTOP_SYSTEM_POLICY: join(input.root, 'decoy-policy.yml'), DSH_SYSTEM_POLICY_OVERRIDE: join(input.root, 'decoy-override.yml') }
  await expect(smokeDesktopRuntime(dsh, process.execPath, input.descriptor, environment, runtime))
    .rejects.toThrow(/S60 captured CLI inputs/u)
  const host = vi.mocked(DesktopHostProcess).mock.calls.at(-1)?.[3]?.environment
  expect(host?.DSH_DESKTOP_ENTERPRISE_CONFIG).toBe(expected)
  expect(host?.DSH_DESKTOP_SYSTEM_POLICY).toBe(expectedPolicy)
  expect(host?.DSH_SYSTEM_POLICY_OVERRIDE).toBe(join(host!.DSH_HOME!, 'policy.yml'))
  const observation = JSON.parse(await readFile(trace, 'utf8')) as Record<string, string>
  expect(observation).toEqual({
    path: expected,
    schema: 1,
    deploy: join(host!.DSH_HOME!, 'deploy.yml'),
    policyPath: expectedPolicy,
    policyOverride: join(host!.DSH_HOME!, 'policy.yml'),
  })
  expect(host?.DSH_ENTERPRISE_DEPLOY_PATH).toBe(observation.deploy)
})

it.skipIf(process.platform === 'win32')('T2 both Linux hooks accept the same valid staged and installed resource', async () => {
  const input = await fixture(true)
  await mkdir(join(input.target, 'electron'))
  await input.config.beforePack()
  await input.config.afterPack({ appOutDir: input.appOutDir })
  const resource = join('runtime/enterprise/enterprise.json')
  expect((await readFile(join(input.target, resource))).equals(await readFile(join(input.resources, resource)))).toBe(true)
  const policyResource = join('runtime/enterprise/policy.yml')
  expect((await readFile(join(input.target, policyResource))).equals(await readFile(join(input.resources, policyResource)))).toBe(true)
  expect(await readFile(join(input.resources, 'THIRD_PARTY_NOTICES.md'), 'utf8')).toBe(thirdPartyNotices)
})

it('S88 rejects missing or modified THIRD_PARTY_NOTICES.md in afterPack', async () => {
  const input = await fixture(true)
  const packagedNotices = join(input.resources, 'THIRD_PARTY_NOTICES.md')
  await rm(packagedNotices)
  await expect(input.config.afterPack({ appOutDir: input.appOutDir })).rejects.toThrow(/THIRD_PARTY_NOTICES\.md/u)
  await writeFile(packagedNotices, 'modified notices\n')
  await expect(input.config.afterPack({ appOutDir: input.appOutDir })).rejects.toThrow(/THIRD_PARTY_NOTICES\.md.*differs/u)
})
