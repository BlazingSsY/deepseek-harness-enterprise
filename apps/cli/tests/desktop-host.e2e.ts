/** Built Desktop Host lifecycle with Electron disconnecting before profile startup settles. */

import { enterpriseClientEnv } from './fixtures/enterprise-client.ts'
import { fork } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { finished } from 'node:stream/promises'
import {
  composeEntries, initProfile, loadProfileDirectory, PROFILE_PATCH_FILENAME,
  readProfilePatches, readSystemPolicy, type ProfileContext,
} from '@deepseek-ai/dsh-app-boot'
import { expect, it, onTestFinished } from 'vitest'

it.each([false, true])('settles startup after parent IPC disconnect (boot failure: %s)', async (fail) => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-disconnect-'))
  const modules = join(root, 'node_modules', '@deepseek-ai')
  const hostDirectory = fileURLToPath(new URL('../../desktop-host/', import.meta.url))
  const manifest = JSON.parse(readFileSync(join(hostDirectory, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
  const stubbed = new Set(['@deepseek-ai/dsh-app-boot', '@deepseek-ai/dsh', '@deepseek-ai/dsh-home-paths'])
  for (const name of Object.keys(manifest.dependencies)) {
    const destination = join(root, 'node_modules', name)
    mkdirSync(dirname(destination), { recursive: true })
    if (stubbed.has(name)) mkdirSync(destination)
    else symlinkSync(realpathSync(join(hostDirectory, 'node_modules', name)), destination, 'junction')
  }
  for (const [name, source] of [
    ['dsh-home-paths', `export const resolveDshHome = () => ${JSON.stringify(root)}`],
  ] as const) {
    writeFileSync(join(modules, name, 'package.json'), '{"type":"module","exports":"./index.js"}')
    writeFileSync(join(modules, name, 'index.js'), source)
  }
  writeFileSync(join(root, 'package.json'), '{"type":"module"}')
  writeFileSync(join(modules, 'dsh-app-boot', 'package.json'), '{"type":"module","exports":"./index.js"}')
  writeFileSync(join(modules, 'dsh-app-boot', 'index.js'), `
    export { EnterpriseConfigError } from ${JSON.stringify(pathToFileURL(join(hostDirectory, 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js')).href)}
    export class StartupError extends Error {}
    export const loadProfileDirectory = () => ({ skippedBundles: [] });
    export const reportSkippedBundles = () => {};
    export const loadLayeredEnv = () => ({});
  `)
  writeFileSync(join(modules, 'dsh', 'package.json'), '{"type":"module","exports":{"./profile-boot":"./profile-boot.js"}}')
  writeFileSync(join(modules, 'dsh', 'profile-boot.js'), `
    export { readClientEnterpriseConfig, readClientSystemPolicy } from ${JSON.stringify(pathToFileURL(join(hostDirectory, 'node_modules/@deepseek-ai/dsh/lib/profile-boot.js')).href)}
    import { writeFileSync } from 'node:fs';
    export function runProfile(options) {
      process.send({ type: 'booting', packageManager: options.packageManager });
      return new Promise((resolve, reject) => process.once('disconnect', () => {
        if (${String(fail)}) { reject(new Error('fixture boot failure')); return; }
        resolve({ ctx: { plugin: async () => {}, effect: () => {}, on: () => {}, inject: () => {},
          connection: { authenticatedUrl: value => value }, webServer: { port: 19387 } },
          shutdown: { shutdown: async () => writeFileSync(${JSON.stringify(join(root, 'stopped'))}, 'stopped') } });
      }));
    }
  `)
  const policyPath = join(root, 'policy.yml')
  writeFileSync(policyPath, '[]\n')
  const entry = join(root, 'index.js')
  copyFileSync(join(hostDirectory, 'lib', 'index.js'), entry)
  const pnpm = join(root, 'bundled-pnpm.mjs')
  const nodeBin = join(root, 'bin')
  const child = fork(entry, [root, root, root, pnpm, nodeBin], {
    execArgv: [],
    env: {
      ...process.env,
      ...enterpriseClientEnv,
      DSH_DESKTOP_SYSTEM_POLICY: policyPath,
      DSH_SYSTEM_POLICY_OVERRIDE: join(root, 'absent-override.yml'),
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  let stderr = ''
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  const exited = new Promise<number | null>(resolve => child.once('exit', resolve))
  const drained = finished(child.stderr!, { cleanup: true })
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await Promise.all([exited, drained])
    rmSync(root, { recursive: true, force: true })
  })
  try {
    const boot = await new Promise<{
      packageManager: { command: string; args: string[]; env: Record<string, string> }
    }>((resolve, reject) => {
      child.on('message', (message) => {
        if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'booting' && 'packageManager' in message) {
          resolve(message as { packageManager: { command: string; args: string[]; env: Record<string, string> } })
        }
      })
      child.once('error', reject)
      child.once('exit', (code) => { reject(new Error(`Host exited before booting: ${String(code)} ${stderr}`)) })
    })
    expect(boot.packageManager.command).toBe(process.execPath)
    expect(boot.packageManager.args).toEqual(['--expose-internals', pnpm])
    expect(boot.packageManager.env.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(boot.packageManager.env.PATH).toBe(`${nodeBin}${delimiter}${process.env.PATH ?? ''}`)
    child.disconnect()
    const exitCode = await exited
    await drained
    expect(child.signalCode).toBeNull()
    expect(exitCode, stderr).toBe(fail ? 1 : 0)
    expect(stderr).not.toContain('ERR_IPC_CHANNEL_CLOSED')
    expect(stderr).not.toContain('Unhandled')
    if (fail) expect(stderr).toContain('fixture boot failure')
    else expect(readFileSync(join(root, 'stopped'), 'utf8')).toBe('stopped')
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await Promise.all([exited, drained])
  }
})

interface ObservedDesktopHostPolicy {
  readonly webSearchDisabled: boolean
  readonly webSearchFiberActive: boolean
  readonly gatewayBase: string | null
  readonly systemPolicy: {
    readonly source: 'embedded' | 'override'
    readonly sourcePath: string
    readonly lockedGatewayBase: string | null
    readonly allowedModelIds: readonly string[] | null
    readonly lockedPlugins: readonly { readonly id: string; readonly moduleName?: string; readonly disabled: boolean }[]
  } | null
}

type ObservedLockedPlugin = NonNullable<ObservedDesktopHostPolicy['systemPolicy']>['lockedPlugins'][number]

function parseObservedLockedPlugin(rule: unknown): ObservedLockedPlugin {
  if (typeof rule !== 'object' || rule === null || !('id' in rule) || !('disabled' in rule)) {
    throw new Error('Invalid observed-policy lockedPlugin entry')
  }
  const { id, disabled } = rule
  if (typeof id !== 'string' || typeof disabled !== 'boolean') {
    throw new Error('Invalid observed-policy lockedPlugin entry')
  }
  if ('moduleName' in rule && rule.moduleName !== undefined) {
    const { moduleName } = rule
    if (typeof moduleName !== 'string') {
      throw new Error('Invalid observed-policy lockedPlugin entry')
    }
    return { id, moduleName, disabled }
  }
  return { id, disabled }
}

function parseObservedSystemPolicy(rawPolicy: unknown): ObservedDesktopHostPolicy['systemPolicy'] {
  if (rawPolicy === null) return null
  if (typeof rawPolicy !== 'object'
    || !('source' in rawPolicy) || !('sourcePath' in rawPolicy)
    || !('lockedGatewayBase' in rawPolicy) || !('allowedModelIds' in rawPolicy)
    || !('lockedPlugins' in rawPolicy)) {
    throw new Error('Invalid observed-policy systemPolicy payload')
  }
  const { source, sourcePath, lockedGatewayBase, allowedModelIds: rawAllowedModelIds, lockedPlugins: rawLockedPlugins } = rawPolicy
  if ((source !== 'embedded' && source !== 'override')
    || typeof sourcePath !== 'string'
    || (lockedGatewayBase !== null && typeof lockedGatewayBase !== 'string')
    || !Array.isArray(rawLockedPlugins)) {
    throw new Error('Invalid observed-policy systemPolicy payload')
  }
  let allowedModelIds: string[] | null
  if (rawAllowedModelIds === null) {
    allowedModelIds = null
  } else if (Array.isArray(rawAllowedModelIds) && rawAllowedModelIds.every((id: unknown): id is string => typeof id === 'string')) {
    allowedModelIds = [...rawAllowedModelIds]
  } else {
    throw new Error('Invalid observed-policy systemPolicy payload')
  }
  return {
    source,
    sourcePath,
    lockedGatewayBase,
    allowedModelIds,
    lockedPlugins: rawLockedPlugins.map((rule: unknown) => parseObservedLockedPlugin(rule)),
  }
}

function parseObservedDesktopHostPolicy(message: object): ObservedDesktopHostPolicy {
  if (!('webSearchDisabled' in message) || !('webSearchFiberActive' in message)
    || !('gatewayBase' in message) || !('systemPolicy' in message)) {
    throw new Error('Invalid observed-policy IPC payload')
  }
  const { webSearchDisabled, webSearchFiberActive, gatewayBase, systemPolicy } = message
  if (typeof webSearchDisabled !== 'boolean'
    || typeof webSearchFiberActive !== 'boolean'
    || (gatewayBase !== null && typeof gatewayBase !== 'string')) {
    throw new Error('Invalid observed-policy IPC payload')
  }
  return {
    webSearchDisabled,
    webSearchFiberActive,
    gatewayBase,
    systemPolicy: parseObservedSystemPolicy(systemPolicy),
  }
}

function createDesktopPolicyFixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-host-policy-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const home = join(root, 'home')
  const profileDir = join(root, 'profile')
  const policyPath = join(root, 'policy.yml')
  const overridePolicyPath = join(root, 'absent-override.yml')
  mkdirSync(home, { recursive: true })
  initProfile(profileDir, [])
  writeFileSync(join(profileDir, 'web-search.mjs'), [
    "import { writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    'export function apply(ctx) {',
    "  writeFileSync(join(ctx.get('profileContext').dir, 'web-search-started'), 'started')",
    '}',
    '',
  ].join('\n'))
  writeFileSync(join(profileDir, 'observe-host.mjs'), [
    'export function apply(ctx) {',
    "  ctx.provide('connection', { authenticatedUrl: value => value })",
    "  ctx.provide('webServer', { protocol: 'http:', port: 0, collectIndexInjections: () => [] })",
    "  ctx.effect(() => ctx.get('appReady').onReady(() => {",
    '    const webSearchEntry = [...ctx.loader.entries()].find(',
    "      entry => entry.options.id === 'web-search' || (typeof entry.id === 'string' && entry.id.replace(/^include:/u, '') === 'web-search'),",
    '    )',
    "    const systemPolicy = ctx.get('systemPolicy')",
    "    const enterpriseConfig = ctx.get('enterpriseConfig')",
    '    process.send?.({',
    "      type: 'observed-policy',",
    '      webSearchDisabled: webSearchEntry?.options.disabled === true && webSearchEntry.disabled === true,',
    '      webSearchFiberActive: webSearchEntry?.fiber !== undefined,',
    '      gatewayBase: enterpriseConfig?.gatewayBase ?? null,',
    '      systemPolicy: systemPolicy === undefined ? null : {',
    '        source: systemPolicy.source,',
    '        sourcePath: systemPolicy.sourcePath,',
    '        lockedGatewayBase: systemPolicy.lockedGatewayBase ?? null,',
    '        allowedModelIds: systemPolicy.allowedModelIds ?? null,',
    '        lockedPlugins: systemPolicy.lockedPlugins,',
    '      },',
    '    })',
    '  }))',
    '}',
    '',
  ].join('\n'))
  writeFileSync(join(profileDir, PROFILE_PATCH_FILENAME), JSON.stringify([
    { insert: [
      // B1: the required prompt-registry row, staged like dsh-base's real layout.
      { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt', disabled: false, config: { includeHarnessIdentity: true } },
      { id: 'web-search', name: './web-search.mjs', disabled: false },
      { id: 'host-observer', name: './observe-host.mjs' },
    ] },
    { id: 'web-search', disabled: false },
  ]))
  writeFileSync(join(home, PROFILE_PATCH_FILENAME), JSON.stringify([
    { id: 'web-search', disabled: false },
  ]))
  writeFileSync(policyPath, [
    'gatewayBase: https://policy-gw.intra.test/v1',
    'allowedModelIds:',
    '  - model-a',
    'patches:',
    '  - id: web-search',
    '    disabled: true',
    '',
  ].join('\n'))

  async function runOnce(): Promise<ObservedDesktopHostPolicy> {
    const hostDirectory = fileURLToPath(new URL('../../desktop-host/', import.meta.url))
    const entry = join(hostDirectory, 'lib', 'index.js')
    const child = fork(entry, [hostDirectory, profileDir], {
      execArgv: [],
      env: {
        ...process.env,
        ...enterpriseClientEnv,
        DSH_HOME: home,
        DSH_AGENTS_HOME: join(root, 'agents'),
        DSH_TELEMETRY_DISABLED: '1',
        DSH_DESKTOP_SYSTEM_POLICY: policyPath,
        DSH_SYSTEM_POLICY_OVERRIDE: overridePolicyPath,
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    let stderr = ''
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    const exited = new Promise<number | null>(resolve => child.once('exit', resolve))
    const drained = finished(child.stderr!, { cleanup: true })
    let observed: ObservedDesktopHostPolicy | undefined
    let readySeen = false
    let shutdownComplete = false
    try {
      await new Promise<void>((resolve, reject) => {
        child.on('message', (message: unknown) => {
          if (typeof message !== 'object' || message === null || !('type' in message)) return
          if (message.type === 'observed-policy') {
            observed = parseObservedDesktopHostPolicy(message)
          } else if (message.type === 'ready') {
            readySeen = true
            resolve()
          } else if (message.type === 'fatal') {
            reject(new Error(`Desktop Host fatal failure: ${JSON.stringify(message)} ${stderr}`))
          }
        })
        child.once('error', reject)
        child.once('exit', (code) => {
          if (!readySeen) reject(new Error(`Desktop Host exited before readiness (${String(code)}): ${stderr}`))
        })
      })
      const stopped = new Promise<void>((resolve, reject) => {
        child.on('message', (message: unknown) => {
          if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'shutdown-complete') {
            shutdownComplete = true
            resolve()
          }
        })
        child.once('exit', () => { if (!shutdownComplete) reject(new Error(`Desktop Host exited without shutdown-complete: ${stderr}`)) })
      })
      child.send({ type: 'shutdown' })
      await stopped
      const exitCode = await exited
      await drained
      expect(exitCode, stderr).toBe(0)
      if (observed === undefined) throw new Error(`Desktop Host became ready without observed-policy: ${stderr}`)
      return observed
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await Promise.all([exited, drained])
    }
  }

  return { home, profileDir, policyPath, overridePolicyPath, runOnce }
}

it('app-boot-T21 enforces systemPolicy on Desktop Host launch consistently with CLI composition', async () => {
  const fixture = createDesktopPolicyFixture()
  const observed = await fixture.runOnce()

  expect(observed).toEqual({
    webSearchDisabled: true,
    webSearchFiberActive: false,
    gatewayBase: 'https://policy-gw.intra.test/v1',
    systemPolicy: {
      source: 'embedded',
      sourcePath: fixture.policyPath,
      lockedGatewayBase: 'https://policy-gw.intra.test/v1',
      allowedModelIds: ['model-a'],
      lockedPlugins: [{ id: 'web-search', disabled: true }],
    },
  })
  expect(existsSync(join(fixture.profileDir, 'web-search-started'))).toBe(false)

  const hostDirectory = fileURLToPath(new URL('../../desktop-host/', import.meta.url))
  const installAnchor = join(hostDirectory, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  const profile = loadProfileDirectory('dsh', fixture.profileDir, installAnchor)
  const policy = readSystemPolicy({ embeddedPath: fixture.policyPath, overridePath: fixture.overridePolicyPath })
  const profileContext: ProfileContext = {
    name: 'desktop',
    dir: fixture.profileDir,
    patchPath: profile.patchPath,
    installAnchor,
    startedBundles: profile.layers.map(layer => layer.packageName),
    cwd: fixture.profileDir,
    home: fixture.home,
    overlays: [],
    telemetryDisabledEnv: undefined,
    systemPolicy: policy,
  }
  const composedRows = composeEntries([readProfilePatches('dsh', profileContext, profile)])
  expect(composedRows.find(row => row.id === 'web-search')?.disabled).toBe(true)
}, 30_000)

it('app-boot-T24 keeps identical systemPolicy locks across Desktop Host restart', async () => {
  const fixture = createDesktopPolicyFixture()
  const first = await fixture.runOnce()
  const second = await fixture.runOnce()

  expect(first.webSearchDisabled).toBe(true)
  expect(first.webSearchFiberActive).toBe(false)
  expect(second).toEqual(first)
  expect(existsSync(join(fixture.profileDir, 'web-search-started'))).toBe(false)
}, 40_000)
