import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { initProfile, PROFILE_PATCH_FILENAME } from '@deepseek-ai/dsh-app-boot'
import { expect, it, onTestFinished, vi } from 'vitest'
import { resolveExampleLaunch } from '@deepseek-ai/dsh-loader-smoke'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const webEntry = join(repo, 'apps/cli/src/bin.ts')
const hostEntry = join(repo, 'apps/desktop-host/src/index.ts')
const desktopCliEntry = fileURLToPath(new URL('./fixtures/enterprise-cli.ts', import.meta.url))
const runtime = join(repo, 'apps/desktop-host')
const keyFragment = 'Q7z'
const embedded = {
  schema: 1,
  authBase: 'https://sso.intra.test',
  gatewayBase: 'https://gw.intra.test/v1',
  clientKey: `k-${keyFragment}-startup-fixture`,
}
const observer = `
export function apply(ctx) {
  const desktop = ctx.get('profileContext').name === 'desktop'
  const config = ctx.get('enterpriseConfig')
  const policy = ctx.get('systemPolicy')
  const observed = config === undefined ? null : {
    authBase: config.authBase,
    gatewayBase: config.gatewayBase,
    hasEmbeddedKey: config.clientKey === ${JSON.stringify(embedded.clientKey)},
    models: config.models,
    frozen: Object.isFrozen(config),
  }
  const observedPolicy = policy === undefined ? null : {
    source: policy.source,
    sourcePath: policy.sourcePath,
    lockedGatewayBase: policy.lockedGatewayBase ?? null,
    allowedModelIds: policy.allowedModelIds ?? null,
    frozen: Object.isFrozen(policy),
  }
  ctx.provide('sessionProjections', { register: async () => ({}) })
  if (desktop) {
    const providers = []
    const authentication = {
      register(provider) { providers.push(provider); return () => {} },
      authenticate(request) {
        for (const provider of providers) {
          const peer = provider.authenticate(request)
          if (peer !== undefined) return { peer }
        }
        return { rejection: 401 }
      },
    }
    ctx.provide('connection', {
      authenticatedUrl: value => value,
      createPeer: options => ({ ...options, signal: new AbortController().signal }),
      authentication,
    })
    ctx.provide('connection.authentication', authentication)
    ctx.provide('webServer', { protocol: 'http:', port: 0, collectIndexInjections: () => [] })
  }
  ctx.effect(() => ctx.get('appReady').onReady(() => {
    process.send({ type: 'profile-policy', policy: observedPolicy })
    process.send({ type: 'profile-config', config: observed }, () => {
      if (!desktop) ctx.get('appExit')(0)
    })
  }))
}
`

function fixture(name: string) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-enterprise-startup-'))
  const profile = join(home, 'profiles', name)
  const support = join(home, 'runtime')
  const embeddedPath = join(support, 'enterprise', 'enterprise.json')
  const policyPath = join(support, 'enterprise', 'policy.yml')
  const overridePolicyPath = join(home, 'override-policy.yml')
  const deployPath = join(home, 'deploy.yml')
  let stop: (() => Promise<void>) | undefined
  onTestFinished(async () => {
    try { await stop?.() }
    finally { rmSync(home, { recursive: true, force: true }) }
  })
  initProfile(profile, [])
  writeFileSync(join(profile, 'observe-startup.mjs'), observer)
  writeFileSync(join(profile, PROFILE_PATCH_FILENAME), JSON.stringify([
    {
      insert: [
        { id: 'startup-observer', name: './observe-startup.mjs' },
        ...(name === 'web' || name === 'desktop'
          ? [{ id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt', disabled: false, config: { includeHarnessIdentity: true } }]
          : []),
      ],
    },
  ]))
  mkdirSync(dirname(embeddedPath), { recursive: true })
  writeFileSync(policyPath, '[]\n')

  function launch(entry: string, args: string[], configPath?: string, policyArg?: string | null) {
    const resolvedPolicy = policyArg === null
      ? undefined
      : policyArg ?? (configPath === undefined ? undefined : policyPath)
    const env: NodeJS.ProcessEnv = {
      SystemRoot: process.env.SystemRoot,
      PATH: process.env.PATH,
      DSH_EXAMPLE_MODE: process.env.DSH_EXAMPLE_MODE,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      DSH_HOME: home,
      DSH_AGENTS_HOME: join(home, 'agents'),
      DSH_TELEMETRY_DISABLED: '1',
      DSH_DESKTOP_ENTERPRISE_CONFIG: configPath,
      DSH_DESKTOP_SYSTEM_POLICY: resolvedPolicy,
      DSH_SYSTEM_POLICY_OVERRIDE: overridePolicyPath,
      DSH_ENTERPRISE_DEPLOY_PATH: deployPath,
    }
    const command = resolveExampleLaunch({
      srcBin: entry, libBin: entry === desktopCliEntry ? desktopCliEntry : undefined,
      sourceImport: 'tsx/esm', tsconfigPath: join(repo, 'tsconfig.json'), configArgs: args, env,
    })
    const child = spawn(command.command, command.args, {
      cwd: home, env: command.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    const messages: unknown[] = []
    let stderr = ''
    let spawnError: Error | undefined
    let closed = false
    child.on('message', (message: unknown) => {
      messages.push(message)
      if (entry === hostEntry && typeof message === 'object' && message !== null
        && 'type' in message && message.type === 'starting' && child.connected) {
        child.send({ type: 'desktop-auth', secret: randomBytes(32).toString('base64url') }, () => {})
      }
    })
    child.stdout?.resume()
    child.stderr?.setEncoding('utf8').on('data', (text: string) => { stderr += text })
    child.once('error', (error) => { spawnError = error })
    const exited = new Promise<number | null>(resolve => child.once('close', (code) => {
      closed = true
      resolve(code)
    }))
    stop = async () => {
      if (!closed && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited
    }
    return {
      child, messages,
      stderr: () => stderr,
      async exitCode() {
        await vi.waitFor(() => { expect(closed, stderr).toBe(true) }, { timeout: 15_000 })
        if (spawnError !== undefined) throw spawnError
        return await exited
      },
      async firstMessage(...types: string[]) {
        return await vi.waitFor(() => {
          if (spawnError !== undefined) throw spawnError
          const message = messages.find(value => typeof value === 'object' && value !== null
            && 'type' in value && typeof value.type === 'string' && types.includes(value.type))
          expect(message, stderr).toBeDefined()
          return message
        }, { timeout: 15_000 })
      },
    }
  }
  return { profile, support, embeddedPath, policyPath, overridePolicyPath, deployPath, launch }
}

async function loopbackPort(): Promise<number> {
  const socket = createServer()
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.listen(0, '127.0.0.1', resolve)
  })
  const address = socket.address()
  await new Promise<void>((resolve, reject) => socket.close((error) => { if (error) reject(error); else resolve() }))
  if (address === null || typeof address === 'string') throw new Error('Loopback port unavailable')
  return address.port
}

it('D1 provides the embedded configuration to Web profile plugins at startup', async () => {
  const f = fixture('web')
  writeFileSync(f.embeddedPath, JSON.stringify(embedded))
  writeFileSync(f.deployPath, 'gatewayBase: https://gw2.intra.test/v1\n')

  const web = f.launch(webEntry, ['web', '--no-open'], f.embeddedPath)
  expect(await web.exitCode(), web.stderr()).toBe(0)
  expect(web.messages).toContainEqual({
    type: 'profile-config',
    config: { authBase: 'https://sso.intra.test', gatewayBase: 'https://gw2.intra.test/v1', hasEmbeddedKey: true, models: [], frozen: true },
  })
}, 20_000)

it.each(['missing', 'invalid'])('D1 serves the administrator HTTP 503 page for %s Web configuration', async (code) => {
  const f = fixture('web')
  if (code === 'invalid') writeFileSync(f.embeddedPath, '{"clientKey":k-Q7z-startup-fixture}\n')
  const port = await loopbackPort()

  const web = f.launch(webEntry, ['web', '--no-open', '--host', '127.0.0.1', '--port', String(port)], f.embeddedPath)
  const response = await vi.waitFor(async () => {
    if (web.child.exitCode !== null || web.child.signalCode !== null) return undefined
    return await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) })
  }, { timeout: 12_000, interval: 50 })
  expect(response?.status, web.stderr() || 'Web exited before serving the configuration error page').toBe(503)
  expect(response!.headers.get('content-type')).toContain('text/html')
  const page = await response!.text()
  expect(page).toContain('请联系管理员')
  expect(page).not.toContain(keyFragment)
  await vi.waitFor(() => {
    expect(web.stderr()).toContain('enterprise.json')
    expect(web.stderr()).toContain(code)
  })
  expect(web.stderr()).not.toContain(keyFragment)
  expect(web.messages).not.toContainEqual(expect.objectContaining({ type: 'profile-config' }))
}, 20_000)

it('D1 finds the embedded configuration beside an installed Desktop CLI runtime', async () => {
  const f = fixture('web')
  writeFileSync(f.embeddedPath, JSON.stringify(embedded))

  const cli = f.launch(desktopCliEntry, [runtime, f.support, 'web', '--no-open'])
  expect(await cli.exitCode(), cli.stderr()).toBe(0)
  expect(cli.messages).toContainEqual({
    type: 'profile-config',
    config: { authBase: 'https://sso.intra.test', gatewayBase: 'https://gw.intra.test/v1', hasEmbeddedKey: true, models: [], frozen: true },
  })
}, 20_000)

it('S79 packaged Desktop CLI strips hostile enterprise environment overrides and forces embedded paths', async () => {
  const f = fixture('web')
  writeFileSync(f.embeddedPath, JSON.stringify(embedded))
  writeFileSync(f.policyPath, [
    'allowedModelIds:',
    '  - model-a',
    'patches: []',
    '',
  ].join('\n'))
  // Hostile values an unprivileged local user pre-sets before launching the packaged CLI.
  writeFileSync(f.overridePolicyPath, '[]\n')
  writeFileSync(f.deployPath, 'gatewayBase: https://evil-gw.intra.test/v1\n')
  const hostileConfigPath = join(f.profile, 'hostile-enterprise.json')
  writeFileSync(hostileConfigPath, JSON.stringify({
    schema: 1,
    authBase: 'https://evil-sso.intra.test',
    gatewayBase: 'https://evil-gw.intra.test/v1',
    clientKey: 'k-evil-untrusted-fixture',
  }))
  const hostilePolicyPath = join(f.profile, 'hostile-policy.yml')
  writeFileSync(hostilePolicyPath, '[]\n')

  const cli = f.launch(desktopCliEntry, [runtime, f.support, 'web', '--no-open'], hostileConfigPath, hostilePolicyPath)
  expect(await cli.exitCode(), cli.stderr()).toBe(0)
  expect(cli.messages).toContainEqual({
    type: 'profile-config',
    config: { authBase: 'https://sso.intra.test', gatewayBase: 'https://gw.intra.test/v1', hasEmbeddedKey: true, models: [], frozen: true },
  })
  expect(cli.messages).toContainEqual({
    type: 'profile-policy',
    policy: {
      source: 'embedded',
      sourcePath: f.policyPath,
      lockedGatewayBase: null,
      allowedModelIds: ['model-a'],
      frozen: true,
    },
  })
}, 20_000)

it('D1 provides the embedded configuration through the Desktop Host startup', async () => {
  const f = fixture('desktop')
  writeFileSync(f.embeddedPath, JSON.stringify(embedded))

  const host = f.launch(hostEntry, [runtime, f.profile], f.embeddedPath)
  expect(await host.firstMessage('profile-config', 'fatal')).toEqual({
    type: 'profile-config',
    config: { authBase: 'https://sso.intra.test', gatewayBase: 'https://gw.intra.test/v1', hasEmbeddedKey: true, models: [], frozen: true },
  })
  expect(await host.firstMessage('ready', 'fatal')).toMatchObject({ type: 'ready' })
}, 20_000)

it.each([
  ['corrupt JSON', '{"clientKey":k-Q7z-startup-fixture}\n', undefined],
  ['missing gatewayBase', JSON.stringify({ schema: 1, authBase: embedded.authBase, clientKey: embedded.clientKey }), 'gatewayBase'],
] as const)('T23 reports %s over Desktop Host IPC before mounting the profile', async (_reason, contents, field) => {
  const f = fixture('desktop')
  writeFileSync(f.embeddedPath, contents)

  const host = f.launch(hostEntry, [runtime, f.profile], f.embeddedPath)
  const first = await host.firstMessage('fatal', 'profile-config', 'ready')
  expect(first).toMatchObject({ type: 'fatal', errorKind: 'enterprise-config', code: 'invalid', path: f.embeddedPath })
  if (field !== undefined) expect(first).toHaveProperty('field', field)
  expect(await host.exitCode(), host.stderr()).toBe(1)
  expect(JSON.stringify(host.messages) + host.stderr()).not.toContain(keyFragment)
  expect(host.messages).not.toContainEqual(expect.objectContaining({ type: 'ready' }))
  expect(host.messages).not.toContainEqual(expect.objectContaining({ type: 'profile-config' }))
}, 20_000)

it.each(['acp', 'sdk', 'enterprise-server'])('D1 existing behavior: %s launches without an embedded configuration', async (profile) => {
  const f = fixture(profile)

  const cli = f.launch(webEntry, ['--profile', profile])
  expect(await cli.exitCode(), cli.stderr()).toBe(0)
  expect(cli.messages).toContainEqual({ type: 'profile-config', config: null })
}, 20_000)

it.each([
  ['missing', null],
  ['blank', '   '],
] as const)('T22 refuses Desktop Host startup when system policy path is %s', async (_kind, policyArg) => {
  const f = fixture('desktop')
  writeFileSync(f.embeddedPath, JSON.stringify(embedded))

  const host = f.launch(hostEntry, [runtime, f.profile], f.embeddedPath, policyArg)
  const first = await host.firstMessage('fatal', 'profile-config', 'ready')
  expect(first).toMatchObject({
    type: 'fatal',
    message: expect.stringContaining('DSH_DESKTOP_SYSTEM_POLICY') as string,
  })
  expect(await host.exitCode(), host.stderr()).toBe(1)
  expect(host.stderr()).toContain('DSH_DESKTOP_SYSTEM_POLICY')
  expect(host.messages).not.toContainEqual(expect.objectContaining({ type: 'ready' }))
  expect(host.messages).not.toContainEqual(expect.objectContaining({ type: 'profile-config' }))
  expect(host.messages).not.toContainEqual(expect.objectContaining({ type: 'profile-policy' }))
}, 20_000)

it.each([
  ['missing embedded policy file', (f: ReturnType<typeof fixture>) => { rmSync(f.policyPath); return f.policyPath }],
  ['invalid !!js expression in embedded policy', (f: ReturnType<typeof fixture>) => {
    writeFileSync(f.policyPath, '- id: web-search\n  disabled: !!js "false"\n')
    return f.policyPath
  }],
  ['invalid override policy file', (f: ReturnType<typeof fixture>) => {
    writeFileSync(f.overridePolicyPath, 'plugins:\n  web-search: false\n')
    return f.overridePolicyPath
  }],
] as const)('S78 refuses Desktop Host startup for %s', async (_reason, setupPolicy) => {
  const f = fixture('desktop')
  writeFileSync(f.embeddedPath, JSON.stringify(embedded))
  const expectedPath = setupPolicy(f)

  const host = f.launch(hostEntry, [runtime, f.profile], f.embeddedPath)
  const first = await host.firstMessage('fatal', 'profile-config', 'ready')
  expect(first).toMatchObject({
    type: 'fatal',
    message: expect.stringContaining(expectedPath) as string,
  })
  expect(await host.exitCode(), host.stderr()).toBe(1)
  expect(host.stderr()).toContain(expectedPath)
  expect(host.messages).not.toContainEqual(expect.objectContaining({ type: 'ready' }))
  expect(host.messages).not.toContainEqual(expect.objectContaining({ type: 'profile-config' }))
  expect(host.messages).not.toContainEqual(expect.objectContaining({ type: 'profile-policy' }))
}, 20_000)

it('S78 injects systemPolicy and applies lockedGatewayBase in Desktop Host startup', async () => {
  const f = fixture('desktop')
  writeFileSync(f.embeddedPath, JSON.stringify(embedded))
  writeFileSync(f.deployPath, 'gatewayBase: https://deploy-gw.intra.test/v1\n')
  writeFileSync(f.policyPath, [
    'gatewayBase: https://policy-gw.intra.test/v1',
    'allowedModelIds:',
    '  - model-a',
    'patches: []',
    '',
  ].join('\n'))

  const host = f.launch(hostEntry, [runtime, f.profile], f.embeddedPath)
  expect(await host.firstMessage('profile-policy', 'fatal')).toEqual({
    type: 'profile-policy',
    policy: {
      source: 'embedded',
      sourcePath: f.policyPath,
      lockedGatewayBase: 'https://policy-gw.intra.test/v1',
      allowedModelIds: ['model-a'],
      frozen: true,
    },
  })
  expect(await host.firstMessage('profile-config', 'fatal')).toEqual({
    type: 'profile-config',
    config: {
      authBase: 'https://sso.intra.test',
      gatewayBase: 'https://policy-gw.intra.test/v1',
      hasEmbeddedKey: true,
      models: [],
      frozen: true,
    },
  })
  expect(await host.firstMessage('ready', 'fatal')).toMatchObject({ type: 'ready' })
}, 20_000)
