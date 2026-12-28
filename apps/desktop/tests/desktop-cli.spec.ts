/** The installed CLI uses the shared pnpm distribution with Electron's package-operation environment. */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { runCli } from '@deepseek-ai/dsh/lib/bin.js'
import { desktopSupportDir, runDesktopCli, runtimeArchivePath } from '../../desktop-host/src/cli.ts'
import { resolveDesktopPrimaryRuntime } from '../../desktop-host/src/runtime-paths.ts'

vi.mock('@deepseek-ai/dsh/lib/bin.js', () => ({ runCli: vi.fn() }))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

it.each(['system-bin', undefined])('dispatches with bundled pnpm when PATH is %s', async (path) => {
  vi.stubEnv('PATH', path)
  const support = join('Application 中文 with spaces', 'resources', 'runtime')

  await runDesktopCli(support)

  expect(runCli).toHaveBeenCalledExactlyOnceWith({
    manageDesktopProfile: true,
    packageManager: {
      command: process.execPath,
      args: ['--expose-internals', join(support, 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        DSH_DESKTOP_NODE_EXECUTABLE: process.execPath,
        PATH: `${join(support, 'bin')}${delimiter}${path ?? ''}`,
      },
    },
  })
})

it('locates the archive of an ASAR-contained runtime and leaves a prepared runtime without one', () => {
  const resources = join('Application 中文', 'resources')
  expect(runtimeArchivePath(join(resources, 'app.asar', 'dsh'))).toBe(join(resources, 'app.asar'))
  expect(runtimeArchivePath(join(resources, 'app', 'dsh'))).toBeUndefined()
  expect(runtimeArchivePath(join(resources, 'app.asar.unpacked', 'dsh'))).toBeUndefined()
  expect(runtimeArchivePath(join(resources, 'dsh'))).toBeUndefined()
})

it('maps packaged ASAR, unpacked Linux app, and prepared layouts to their external runtime directory', () => {
  const resources = join('Application 中文 with spaces', 'resources')
  const prepared = join('.desktop-build', 'targets', 'linux-x64')
  expect(desktopSupportDir(join(resources, 'app.asar', 'dsh'))).toBe(join(resources, 'runtime'))
  expect(desktopSupportDir(join(resources, 'app', 'dsh'))).toBe(join(resources, 'runtime'))
  expect(desktopSupportDir(join(prepared, 'dsh'))).toBe(join(prepared, 'runtime'))
})

it('resolves unpacked Linux resources/app/dsh to real enterprise config, policy, and pnpm files under resources/runtime', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-cli-kylin-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const resources = join(root, 'linux-unpacked', 'resources')
  const runtimeDir = join(resources, 'app', 'dsh')
  const enterpriseDir = join(resources, 'runtime', 'enterprise')
  const pnpmPath = join(resources, 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')
  mkdirSync(runtimeDir, { recursive: true })
  mkdirSync(enterpriseDir, { recursive: true })
  mkdirSync(dirname(pnpmPath), { recursive: true })
  writeFileSync(join(enterpriseDir, 'enterprise.json'), '{"schema":1}\n')
  writeFileSync(join(enterpriseDir, 'policy.yml'), '[]\n')
  writeFileSync(pnpmPath, 'export {}\n')

  vi.stubEnv('DSH_ENTERPRISE_DEPLOY_PATH', join(root, 'hostile-deploy.yml'))
  vi.stubEnv('DSH_SYSTEM_POLICY_OVERRIDE', join(root, 'hostile-policy.yml'))

  const supportDir = desktopSupportDir(runtimeDir)
  expect(supportDir).toBe(join(resources, 'runtime'))
  await runDesktopCli(supportDir)

  expect(process.env.DSH_DESKTOP_ENTERPRISE_CONFIG).toBe(join(enterpriseDir, 'enterprise.json'))
  expect(process.env.DSH_DESKTOP_SYSTEM_POLICY).toBe(join(enterpriseDir, 'policy.yml'))
  expect(process.env.DSH_ENTERPRISE_DEPLOY_PATH).toBeUndefined()
  expect(process.env.DSH_SYSTEM_POLICY_OVERRIDE).toBeUndefined()
  expect(readFileSync(process.env.DSH_DESKTOP_ENTERPRISE_CONFIG!, 'utf8')).toBe('{"schema":1}\n')
  expect(readFileSync(process.env.DSH_DESKTOP_SYSTEM_POLICY!, 'utf8')).toBe('[]\n')
  expect(readFileSync(pnpmPath, 'utf8')).toBe('export {}\n')
  expect(runCli).toHaveBeenCalledExactlyOnceWith({
    manageDesktopProfile: true,
    packageManager: {
      command: process.execPath,
      args: ['--expose-internals', pnpmPath],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        DSH_DESKTOP_NODE_EXECUTABLE: process.execPath,
        PATH: `${join(resources, 'runtime', 'bin')}${delimiter}${process.env.PATH ?? ''}`,
      },
    },
  })
})

it('preserves explicit primaryRuntime argv and maps fallback Host layouts through desktopSupportDir', () => {
  const resources = join('Application 中文', 'resources')
  const prepared = join('.desktop-build', 'targets', 'linux-x64')
  const explicit = join('custom', 'primary-runtime')

  expect(resolveDesktopPrimaryRuntime(join(resources, 'app', 'dsh'), explicit)).toBe(explicit)
  expect(resolveDesktopPrimaryRuntime(join(resources, 'app', 'dsh'), '')).toBe(join(resources, 'runtime', 'primary-runtime'))
  expect(resolveDesktopPrimaryRuntime(join(resources, 'app', 'dsh'))).toBe(join(resources, 'runtime', 'primary-runtime'))
  expect(resolveDesktopPrimaryRuntime(join(resources, 'app.asar', 'dsh'))).toBe(join(resources, 'runtime', 'primary-runtime'))
  expect(resolveDesktopPrimaryRuntime(join(prepared, 'dsh'))).toBe(join(prepared, 'runtime', 'primary-runtime'))
  expect(join(dirname(resolveDesktopPrimaryRuntime(join(resources, 'app', 'dsh'))), 'enterprise', 'enterprise.json'))
    .toBe(join(resources, 'runtime', 'enterprise', 'enterprise.json'))
})
