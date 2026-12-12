/** Assemble prepared Linux payloads with permissions usable by ordinary installed users. */
import { constants, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { chmod, copyFile, link, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { load } from 'js-yaml'
import { desktopTargetBuildPaths } from './scripts/desktop-build-paths.mjs'
import { resolveDesktopBuildCommit } from './scripts/desktop-build-commit.mjs'
import { normalizeLinuxPackagePermissions } from './scripts/linux-package-permissions.mjs'
import { prepareLinuxPackageIcons } from './scripts/linux-package-icons.mjs'
import { resolveKylinDistributionVersion } from '../../scripts/kylin-distribution-version.mjs'
import { createLinuxVoiceBeforeRemoveScript, createLinuxVoiceAfterRemoveScript } from './scripts/linux-voice-maintainer.mjs'
import { verifyEnterpriseEmbedResources } from './scripts/enterprise-embed.mjs'

const APP_ROOT = fileURLToPath(new URL('.', import.meta.url))
const THIRD_PARTY_NOTICES = join(APP_ROOT, '..', '..', 'THIRD_PARTY_NOTICES.md')

/**
 * Map one prepared Linux target into the DEB and AppImage application payload.
 * @param {NodeJS.ProcessEnv} env Target environment shared with runtime preparation.
 * @param {string | undefined} preparedRoot Alternate prepared target root; ordinary builds use their target-owned directory.
 * @returns {import('./linux-electron-builder.config.mjs').LinuxElectronBuilderConfig} Linux assembly configuration.
 */
export function createLinuxElectronBuilderConfig(env = process.env, preparedRoot = undefined) {
  const arch = env.DSH_DESKTOP_TARGET_ARCH ?? process.arch
  if (arch !== 'x64' && arch !== 'arm64') throw new Error(`Linux package: unsupported architecture ${arch}`)
  const target = desktopTargetBuildPaths(`linux-${arch}`)
  const root = preparedRoot ?? target.root
  const dsh = join(root, 'dsh')
  const runtime = join(root, 'runtime')
  const electron = join(root, 'electron')
  const icons = join(root, 'icons')
  const beforeRemove = join(root, 'voice-before-remove.sh')
  const afterRemove = join(root, 'voice-after-remove.tpl')
  const metadata = load(readFileSync(join(APP_ROOT, 'electron-builder.yml'), 'utf8'))
  const version = JSON.parse(readFileSync(join(APP_ROOT, 'package.json'), 'utf8')).version
  const distribution = resolveKylinDistributionVersion(version, env)
  const packaged = resolveDesktopBuildCommit(env)
  // FPM reads maintainer templates while creating targets, before beforePack runs.
  mkdirSync(root, { recursive: true })
  writeFileSync(beforeRemove, createLinuxVoiceBeforeRemoveScript(), { mode: 0o755 })
  writeFileSync(afterRemove, createLinuxVoiceAfterRemoveScript(), { mode: 0o755 })
  return {
    ...metadata,
    ...(distribution.revision === undefined ? {} : {
      buildNumber: distribution.buildNumber,
    }),
    deb: {
      ...metadata.deb,
      depends: [...new Set([...metadata.deb.depends, 'python3'])],
      afterRemove,
      fpm: [...metadata.deb.fpm ?? [], `--before-remove=${beforeRemove}`],
      ...(distribution.revision === undefined ? {} : {
        artifactName: `jz-harness_${distribution.artifactVersion}_\${arch}.\${ext}`,
      }),
    },
    linux: {
      ...metadata.linux,
      icon: icons,
      desktop: {
        ...metadata.linux?.desktop,
        entry: {
          ...metadata.linux?.desktop?.entry,
          Name: 'JZ Harness',
          'Name[zh_CN]': '机载Harness办公助手',
          Comment: metadata.linux.description,
        },
      },
      ...(distribution.revision === undefined ? {} : {
        artifactName: `jz-harness-${distribution.artifactVersion}-\${arch}.\${ext}`,
      }),
    },
    appImage: {
      ...metadata.appImage,
      desktop: {
        ...metadata.appImage?.desktop,
        entry: {
          ...metadata.appImage?.desktop?.entry,
          Name: 'JZ Harness',
          'Name[zh_CN]': '机载Harness办公助手',
          Comment: metadata.linux.description,
          StartupWMClass: 'jz-harness-appimage',
        },
      },
    },
    directories: { ...metadata.directories, output: join(root, 'artifacts') },
    electronDist: electron,
    // Optional Linux engines rely on Node's missing-file semantics, which Electron's ASAR patch changes.
    asar: false,
    npmRebuild: false,
    extraMetadata: {
      desktopName: `${metadata.executableName}.desktop`,
      dshDesktopAppId: metadata.appId,
      ...(distribution.revision === undefined ? {} : {
        dshKylinRevision: distribution.revision,
        dshKylinVersion: distribution.artifactVersion,
      }),
      ...packaged === undefined ? {} : { dshBuildCommit: packaged.commit, dshBuildDirty: packaged.dirty },
    },
    protocols: [{ name: 'JZ Harness', schemes: ['dsh'] }],
    files: [
      'lib/main.js',
      'lib/welcome/**/*',
      'lib/preload-*.cjs',
      'renderer/**/*',
      'package.json',
      '!**/._*',
      '!**/.DS_Store',
      { from: dsh, to: 'dsh', filter: ['**/*', '!**/._*', '!**/.DS_Store'] },
      // Builder excludes a FileSet's root node_modules unless it has its own mapping.
      { from: join(dsh, 'node_modules'), to: 'dsh/node_modules', filter: ['**/*', '!**/._*', '!**/.DS_Store'] },
    ],
    extraResources: [
      { from: runtime, to: 'runtime', filter: ['**/*', '!**/._*', '!**/.DS_Store'] },
      { from: join(icons, '256x256.png'), to: 'icon.png' },
      { from: THIRD_PARTY_NOTICES, to: 'THIRD_PARTY_NOTICES.md' },
    ],
    publish: null,
    beforePack: async () => {
      await verifyEnterpriseEmbedResources(runtime)
      const noticesSource = await readFile(THIRD_PARTY_NOTICES, 'utf8')
      if (noticesSource.trim() === '') throw new Error('Linux package: THIRD_PARTY_NOTICES.md must not be empty')
      await prepareLinuxPackageIcons(join(APP_ROOT, 'resources/icon-windows.png'), icons)
      const { verifyDesktopRuntime } = await import('./lib/types/runtime-tree.js')
      await verifyDesktopRuntime(dsh, version, { platform: 'linux', arch })
      for (const directory of [dsh, runtime, electron]) await normalizeLinuxPackagePermissions(directory)
      // Permission normalization must not change executable flags in the sealed inventory.
      await verifyDesktopRuntime(dsh, version, { platform: 'linux', arch })
    },
    afterPack: async ({ appOutDir }) => {
      const resources = join(appOutDir, 'resources')
      await verifyEnterpriseEmbedResources(join(resources, 'runtime'), runtime)
      const expectedNotices = await readFile(THIRD_PARTY_NOTICES)
      if (expectedNotices.length === 0) throw new Error('Linux package: THIRD_PARTY_NOTICES.md must not be empty')
      const installedNotices = await readFile(join(resources, 'THIRD_PARTY_NOTICES.md'))
      if (!installedNotices.equals(expectedNotices)) {
        throw new Error('Linux package: installed THIRD_PARTY_NOTICES.md differs from source')
      }
      await normalizeLinuxPackagePermissions(appOutDir)
      const packagedDsh = join(resources, 'app/dsh')
      const expected = await readFile(join(dsh, 'desktop-runtime.json'))
      const actual = await readFile(join(packagedDsh, 'desktop-runtime.json'))
      if (!actual.equals(expected)) throw new Error('Linux package: installed runtime descriptor differs from preparation')
      const { verifyDesktopRuntime } = await import('./lib/types/runtime-tree.js')
      await verifyDesktopRuntime(packagedDsh, version, { platform: 'linux', arch })
      await readFile(join(packagedDsh, 'node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'))
      await readFile(join(resources, 'runtime/primary-runtime/runtime.json'))
      await readFile(join(resources, 'runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs'))
      // Ozone is selected before application JavaScript; the public entry must set graphics switches first.
      const executable = join(appOutDir, 'jz-harness')
      // Builder's automatic fuse pass follows afterPack, when this path already contains the shell entry.
      const { flipFuses, FuseVersion, FuseV1Options } = createRequire(import.meta.resolve('app-builder-lib'))('@electron/fuses')
      await flipFuses(executable, { version: FuseVersion.V1, [FuseV1Options.RunAsNode]: true })
      await link(executable, `${executable}.bin`)
      await unlink(executable)
      await copyFile(join(APP_ROOT, 'scripts/linux-launcher.sh'), executable, constants.COPYFILE_EXCL)
      await chmod(executable, 0o755)
    },
  }
}

export default createLinuxElectronBuilderConfig()
