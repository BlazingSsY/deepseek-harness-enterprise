/** The real Loader discovers models on activation and withdraws them on unload. */

import { readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Loader, { type Entry, type EntryOptions, type ModuleLoaderV2 } from '@deepseek-ai/cordis-plugin-loader'
import Include, { type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { Agent, AgentRegistry } from '@deepseek-ai/dsh-agent'
import AccountController from '@deepseek-ai/dsh-api-account-controller'
import {
  auditStartupEntries, bundlePatchPaths, composeEntries, loadOverlayPatches, type ProfileContext,
} from '@deepseek-ai/dsh-app-boot'
import IntranetDiagnostics from '@deepseek-ai/dsh-client-ui-settings-intranet'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import LocalEnterpriseIdentity from '@deepseek-ai/dsh-identity-enterprise'
import { ENTERPRISE_LLM_PROVIDER_ID } from '@deepseek-ai/dsh-identity-enterprise/provider-id'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import LlmRuntime, { BlockAssembler, createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
import { PROFILE_TEMPLATES } from '@deepseek-ai/dsh-official-bundles'
import type { DshBundleManifest } from '@deepseek-ai/dsh-package-manifest'
import * as IntranetSync from '../src/index.ts'
import { IntranetSyncController } from '../src/sync-controller.ts'
import { signedIn, toolReply } from './gateway.ts'

async function withInitialSync<T>(action: () => Promise<T>): Promise<T> {
  const start = vi.spyOn(IntranetSyncController.prototype, 'start')
  try {
    const result = await action()
    const controllers = start.mock.contexts.filter((value): value is IntranetSyncController => value instanceof IntranetSyncController)
    await Promise.all(controllers.map(controller => controller.waitForInitialSync()))
    return result
  } finally {
    start.mockRestore()
  }
}

let root: string | undefined
let context: Context | undefined
const extraRoots: string[] = []
const extraContexts: Context[] = []
let previousDshHome: string | undefined
let hadDshHome = false

afterEach(async () => {
  try {
    const active = [...extraContexts.splice(0), ...(context === undefined ? [] : [context])]
    for (const target of active.reverse()) await target.fiber.dispose()
  } finally {
    context = undefined
    if (hadDshHome) process.env.DSH_HOME = previousDshHome
    else delete process.env.DSH_HOME
    hadDshHome = false
    previousDshHome = undefined
    const dirs = [...(root === undefined ? [] : [root]), ...extraRoots.splice(0)]
    root = undefined
    for (const dir of dirs) await rm(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  }
})

const gatewayBase = 'https://gateway.intra.test/v1'
const fixtureEnterpriseConfig = { authBase: 'https://auth.intra.test', gatewayBase, clientKey: 'k-fixture', models: [] }

const workspaceModules: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ['@deepseek-ai/dsh-llm', LlmRuntime],
  ['@deepseek-ai/dsh-credentials-local', LocalCredentialProvider],
  ['@deepseek-ai/dsh-identity-enterprise', LocalEnterpriseIdentity],
  ['@deepseek-ai/dsh-api-account-controller', AccountController],
  ['@deepseek-ai/dsh-llm-intranet-sync', IntranetSync],
  ['@deepseek-ai/dsh-client-ui-settings-intranet', IntranetDiagnostics],
])

async function createLoaderContext(options: {
  initialEntries?: string[]
  patches: PatchOptions[]
  provide?: (ctx: Context, dshHome: string) => void
}): Promise<{ ctx: Context; dshHome: string }> {
  const tempRoot = await mkdtemp(join(tmpdir(), 'dsh-intranet-composition-'))
  if (root === undefined) root = tempRoot
  else extraRoots.push(tempRoot)
  if (!hadDshHome) {
    hadDshHome = Object.hasOwn(process.env, 'DSH_HOME')
    previousDshHome = process.env.DSH_HOME
  }
  const dshHome = join(tempRoot, 'dsh-home')
  process.env.DSH_HOME = dshHome
  const configPath = join(tempRoot, 'cordis.yml')
  await writeFile(configPath, [...(options.initialEntries ?? ['[]']), ''].join('\n'))
  const ctx = new Context()
  if (context === undefined) context = ctx
  else extraContexts.push(ctx)
  options.provide?.(ctx, dshHome)
  ctx.baseUrl = pathToFileURL(configPath).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const internal: ModuleLoaderV2 = {
    version: 'v2',
    loadCache: new Map(),
    import: (specifier: string) => {
      if (!workspaceModules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return Promise.resolve(workspaceModules.get(specifier))
    },
    register(): never { throw new Error('unexpected module hook registration') },
    getOrCreateModuleJob(): never { throw new Error('unexpected module job creation') },
    resolveSync(): never { throw new Error('unexpected synchronous module resolution') },
    load(): never { throw new Error('unexpected module load') },
  }
  ctx.loader.internal = internal
  await ctx.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href, patches: options.patches },
  })
  await ctx.loader.await()
  return { ctx, dshHome }
}

async function loadComposition(withLlm: boolean, config?: Record<string, unknown>) {
  const { ctx } = await createLoaderContext({
    initialEntries: withLlm ? ['- id: llm', "  name: '@deepseek-ai/dsh-llm'"] : ['[]'],
    patches: [{ insert: [{
      id: 'dsh-llm-intranet-sync',
      name: '@deepseek-ai/dsh-llm-intranet-sync',
      ...config === undefined ? {} : { config },
    }] }],
    provide: (target) => {
      target.provide('enterpriseConfig', fixtureEnterpriseConfig)
      target.provide('enterpriseIdentity', signedIn())
    },
  })
  const entry = [...ctx.loader.entries()].find(item => item.options.id === 'dsh-llm-intranet-sync')
  if (entry === undefined) throw new Error('intranet entry was not inserted')
  return { ctx, entry }
}

it.each(['success', 'empty', 'unavailable', 'no-llm'] as const)('loads the plugin when discovery is %s', async (response) => {
  const realFetch = globalThis.fetch
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if ((input instanceof Request ? input.url : input.toString()) === `${gatewayBase}/chat/completions`) {
      return new Response(toolReply.map(frame => `data: ${frame}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
    }
    if ((input instanceof Request ? input.url : input.toString()) !== `${gatewayBase}/models`) return realFetch(input, init)
    if (response === 'unavailable') throw new Error('fixture gateway unavailable')
    return new Response(JSON.stringify({ data: response === 'empty' ? [] : [{ id: 'deepseek-r1' }, { id: 'deepseek-v3' }] }))
  })

  const { ctx, entry } = await withInitialSync(() => loadComposition(response !== 'no-llm'))
  if (response === 'no-llm') {
    expect(entry.fiber?.state).toBe(FiberState.PENDING)
    expect(fetchSpy).not.toHaveBeenCalled()
    await withInitialSync(async () => {
      await ctx.plugin(LlmRuntime)
      await ctx.loader.await()
    })
  }
  expect(entry.fiber?.state).toBe(FiberState.ACTIVE)

  expect(fetchSpy).toHaveBeenCalledWith(`${gatewayBase}/models`, expect.objectContaining({ method: 'GET' }))
  expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).get('authorization')).toBe('Bearer fixture-access')
  expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).get('x-dsh-client-key')).toBe('k-fixture')
  const expectedModels = response === 'success' || response === 'no-llm' ? ['deepseek-r1', 'deepseek-v3'] : []
  expect((await ctx.llm.listModels('intranet')).map(model => model.id)).toEqual(expectedModels)

  if (response === 'success') {
    const assembled = new BlockAssembler()
    for await (const chunk of ctx.llm.stream({
      provider: 'intranet', model: 'deepseek-v3',
      messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Read sample.txt' }] })],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    })) assembled.push(chunk)
    const request = fetchSpy.mock.calls.find(([input]) =>
      (input instanceof Request ? input.url : input.toString()) === `${gatewayBase}/chat/completions`,
    )
    if (request === undefined) throw new Error('missing gateway inference request')
    const [input, init] = request
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    expect(headers.get('authorization')).toBe('Bearer fixture-access')
    expect(headers.get('x-dsh-client-key')).toBe('k-fixture')
    expect(assembled.finish).toEqual({ kind: 'tool-calls' })
    expect(assembled.blocks()).toEqual([expect.objectContaining({ type: 'tool-call', name: 'read_file', arguments: '{"path":"sample.txt"}' })])
  }

  await entry.update({ disabled: true })
  await ctx.loader.await()
  expect(ctx.llm.listProviders()).toEqual([])

  await withInitialSync(async () => {
    await entry.update({ disabled: false })
    await ctx.loader.await()
  })
  expect(entry.fiber?.state).toBe(FiberState.ACTIVE)
  expect(fetchSpy.mock.calls.filter(([input]) => (input instanceof Request ? input.url : input.toString()).endsWith('/models'))).toHaveLength(2)
  expect((await ctx.llm.listModels('intranet')).map(model => model.id)).toEqual(expectedModels)
})

it.each([
  { field: 'fallbackModels', value: ['deepseek-r1', 'deepseek-v3'] },
  { field: 'baseUrl', value: 'https://legacy.intra.test' },
  { field: 'apiKey', value: 'k-obsolete' },
  { field: 'models', value: [] },
])('reports the removed field $field in the Loader startup error', async ({ field, value }) => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [{ id: 'model' }] }))
  const { ctx, entry } = await loadComposition(true, { [field]: value })
  const fiber = entry.fiber
  if (fiber === undefined) throw new Error('intranet entry was not loaded')
  expect(fiber.state).toBe(FiberState.FAILED)
  await expect(fiber.await()).rejects.toMatchObject({
    name: 'ValidationError',
    message: expect.stringContaining(`unknown field "${field}" (at ${field})`) as string,
  })
  expect(ctx.llm.listProviders()).toEqual([])
  expect(fetchSpy).not.toHaveBeenCalled()
})

interface BundleManifestPackage {
  name?: string
  dsh?: { bundle?: DshBundleManifest }
}

function loadBundleCatalog(): Map<string, { packageDir: string; bundle: DshBundleManifest }> {
  const bundlesDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../..', 'bundle')
  const catalog = new Map<string, { packageDir: string; bundle: DshBundleManifest }>()
  for (const entry of readdirSync(bundlesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const packageDir = join(bundlesDir, entry.name)
    const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as BundleManifestPackage
    if (manifest.name !== undefined && manifest.dsh?.bundle !== undefined) {
      catalog.set(manifest.name, { packageDir, bundle: manifest.dsh.bundle })
    }
  }
  return catalog
}

function composeProfile(profileName: string): { entries: EntryOptions[]; webAppPatches: PatchOptions[] } {
  const template = PROFILE_TEMPLATES[profileName]
  if (template === undefined) throw new Error(`missing profile template: ${profileName}`)
  const catalog = loadBundleCatalog()
  let webAppPatches: PatchOptions[] = []
  const layers = template.bundles.map((bundleName) => {
    const bundleInfo = catalog.get(bundleName)
    if (bundleInfo === undefined) throw new Error(`missing workspace bundle manifest: ${bundleName}`)
    const patches = bundlePatchPaths(bundleInfo.packageDir, bundleInfo.bundle).flatMap(patchPath =>
      loadOverlayPatches('dsh', patchPath),
    )
    if (bundleName === '@deepseek-ai/dsh-web-app') webAppPatches = patches
    return patches
  })
  return { entries: composeEntries(layers), webAppPatches }
}

function flattenEntries(entries: readonly EntryOptions[]): EntryOptions[] {
  const result: EntryOptions[] = []
  for (const entry of entries) {
    result.push(entry)
    if (entry.group && Array.isArray(entry.config)) {
      result.push(...flattenEntries(entry.config as EntryOptions[]))
    }
  }
  return result
}

function hasPropertyKey(value: unknown, key: string): boolean {
  if (typeof value !== 'object' || value === null) return false
  if (Array.isArray(value)) return value.some(item => hasPropertyKey(item, key))
  if (Object.hasOwn(value, key)) return true
  return Object.values(value).some(child => hasPropertyKey(child, key))
}

function createProfileContext(name: string, dshHome: string): ProfileContext {
  const dir = join(dshHome, 'profiles', name)
  return {
    name,
    dir,
    patchPath: join(dir, 'cordis.patch.yml'),
    installAnchor: join(dshHome, 'package.json'),
    cwd: dshHome,
    home: dshHome,
    startedBundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
    overlayPaths: [],
    telemetryDisabledEnv: undefined,
  }
}

function requireEntry(ctx: Context, id: string): Entry {
  const found = [...ctx.loader.entries()].find(entry => entry.options.id === id)
  if (found === undefined) throw new Error(`missing Loader entry: ${id}`)
  return found
}

function shippedEnterpriseRows(): {
  identity: EntryOptions
  accountController: EntryOptions
  intranetSync: EntryOptions
  diagnostics: EntryOptions
  webAppPatches: PatchOptions[]
} {
  const { entries, webAppPatches } = composeProfile('web')
  const flattened = flattenEntries(entries)
  const byId = (id: string): EntryOptions => {
    const matches = flattened.filter(entry => entry.id === id)
    expect(matches).toHaveLength(1)
    const [match] = matches
    if (match === undefined) throw new Error(`missing composed entry: ${id}`)
    return match
  }
  return {
    identity: byId('identity-enterprise'),
    accountController: byId('account-controller'),
    intranetSync: byId('llm-intranet-sync'),
    diagnostics: byId('ui-settings-intranet'),
    webAppPatches,
  }
}

async function expectLlmErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise
    throw new Error(`expected LlmError(${code})`)
  } catch (error) {
    expect(error).toBeInstanceOf(LlmError)
    expect(error).toMatchObject({ code })
  }
}

const emptyAgents = (): AgentRegistry => ({ list: (): Agent[] => [] }) as AgentRegistry

it('mounts intranet sync and aligns diagnostics in the desktop and web compositions (intranet-gateway-T46)', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline fixture failure'))
  expect(PROFILE_TEMPLATES.web?.bundles).toEqual(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
  const { identity, accountController, intranetSync, diagnostics, webAppPatches } = shippedEnterpriseRows()

  expect(identity.name).toBe('@deepseek-ai/dsh-identity-enterprise')
  expect(accountController.name).toBe('@deepseek-ai/dsh-api-account-controller')
  expect(intranetSync.name).toBe('@deepseek-ai/dsh-llm-intranet-sync')
  expect(intranetSync.config).toBeUndefined()
  expect(diagnostics.name).toBe('@deepseek-ai/dsh-client-ui-settings-intranet')
  expect(diagnostics.config).toEqual({
    discoveryNamespace: 'llm-intranet-sync',
    providerId: ENTERPRISE_LLM_PROVIDER_ID,
  })
  for (const row of [identity, accountController, intranetSync, diagnostics]) {
    expect(hasPropertyKey(row, 'baseUrl')).toBe(false)
    expect(hasPropertyKey(row, 'apiKey')).toBe(false)
  }
  expect(hasPropertyKey(webAppPatches, 'baseUrl')).toBe(false)
  expect(hasPropertyKey(webAppPatches, 'apiKey')).toBe(false)

  for (const profileName of ['desktop', 'web'] as const) {
    const { ctx } = await createLoaderContext({
      patches: [{
        insert: [
          { id: 'llm', name: '@deepseek-ai/dsh-llm' },
          { id: 'credentials', name: '@deepseek-ai/dsh-credentials-local', config: { watch: false } },
          structuredClone(identity),
          structuredClone(accountController),
          structuredClone(intranetSync),
          structuredClone(diagnostics),
        ],
      }],
      provide: (target, dshHome) => {
        target.provide('profileContext', createProfileContext(profileName, dshHome))
        target.provide('enterpriseConfig', fixtureEnterpriseConfig)
        target.provide('agents', emptyAgents())
        target.provide('launchEnvironment', createLaunchEnvironmentSnapshot([]))
      },
    })

    for (const id of ['identity-enterprise', 'account-controller', 'llm-intranet-sync', 'ui-settings-intranet']) {
      expect(requireEntry(ctx, id).fiber?.state).toBe(FiberState.ACTIVE)
    }
    const controller = ctx.get('accountController') as AccountController | undefined
    expect(controller).toBeDefined()
    if (controller !== undefined) expect(await controller.getState()).toMatchObject({ status: 'signed-out' })
    expect(ctx.get('enterpriseIdentity')).toBeInstanceOf(LocalEnterpriseIdentity)
    expect(ctx.llm.listProviders().map(provider => provider.id)).toContain(ENTERPRISE_LLM_PROVIDER_ID)

    const signedOutReport = await ctx.intranetDiagnostics.report(true, new AbortController().signal)
    expect(signedOutReport.gateway.diagnosis).not.toBe('not-configured')
    expect(signedOutReport.gateway.diagnosis).toBe('authentication')
  }

  fetchSpy.mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : input.toString()
    if (url !== `${gatewayBase}/models`) throw new Error(`unexpected fetch URL: ${url}`)
    return new Response(JSON.stringify({ data: [{ id: 'deepseek-r1' }, { id: 'deepseek-v3' }] }))
  })
  const reachable = await withInitialSync(() => createLoaderContext({
    patches: [{
      insert: [
        { id: 'llm', name: '@deepseek-ai/dsh-llm' },
        structuredClone(intranetSync),
        structuredClone(diagnostics),
      ],
    }],
    provide: (target, dshHome) => {
      target.provide('profileContext', createProfileContext('desktop', dshHome))
      target.provide('enterpriseConfig', fixtureEnterpriseConfig)
      target.provide('enterpriseIdentity', signedIn())
      target.provide('launchEnvironment', createLaunchEnvironmentSnapshot([]))
    },
  }))
  const reachableReport = await reachable.ctx.intranetDiagnostics.report(true, new AbortController().signal)
  expect(reachableReport.gateway).toEqual({ diagnosis: 'available', modelCount: 2, httpStatus: null })
})

it.each(['headless', 'sdk', 'sdk-minimal', 'acp'] as const)(
  'keeps enterprise identity and intranet sync unmounted in %s (intranet-gateway-T47)',
  (profile) => {
    const { entries } = composeProfile(profile)
    const flattened = flattenEntries(entries)
    expect(flattened.filter(entry => entry.name === '@deepseek-ai/dsh-identity-enterprise')).toEqual([])
    expect(flattened.filter(entry => entry.name === '@deepseek-ai/dsh-llm-intranet-sync')).toEqual([])
    expect(flattened.filter(entry => entry.id === 'identity-enterprise')).toEqual([])
    expect(flattened.filter(entry => entry.id === 'llm-intranet-sync' || entry.id === 'dsh-llm-intranet-sync')).toEqual([])
  },
)

it('keeps enterprise identity and intranet sync pending without enterpriseConfig (intranet-gateway-T48)', async () => {
  const { identity, accountController, intranetSync, diagnostics } = shippedEnterpriseRows()
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
    throw new Error('fetch must not run without enterpriseConfig')
  })
  const hadApiKey = Object.hasOwn(process.env, 'DEEPSEEK_API_KEY')
  const previousApiKey = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'k-env-fallback'
  try {
    const { ctx } = await createLoaderContext({
      patches: [{
        insert: [
          { id: 'llm', name: '@deepseek-ai/dsh-llm' },
          { id: 'credentials', name: '@deepseek-ai/dsh-credentials-local', config: { watch: false } },
          structuredClone(identity),
          structuredClone(accountController),
          structuredClone(intranetSync),
          structuredClone(diagnostics),
        ],
      }],
      provide: (target, dshHome) => {
        target.provide('profileContext', createProfileContext('desktop', dshHome))
        target.provide('agents', emptyAgents())
        target.provide('launchEnvironment', createLaunchEnvironmentSnapshot([{
          source: 'process',
          values: { DEEPSEEK_API_KEY: 'k-env-fallback' },
        }]))
      },
    })

    expect(requireEntry(ctx, 'identity-enterprise').fiber?.state).toBe(FiberState.PENDING)
    expect(requireEntry(ctx, 'account-controller').fiber?.state).toBe(FiberState.PENDING)
    expect(requireEntry(ctx, 'llm-intranet-sync').fiber?.state).toBe(FiberState.PENDING)
    expect(requireEntry(ctx, 'ui-settings-intranet').fiber?.state).toBe(FiberState.ACTIVE)

    const warnings: string[] = []
    await auditStartupEntries(ctx, 'dsh', (line) => { warnings.push(line) })
    const warningText = warnings.join('\n')
    expect(warningText).toContain('identity-enterprise')
    expect(warningText).toContain('llm-intranet-sync')
    expect(warningText).toContain('enterpriseConfig')

    expect(ctx.llm.listProviders()).toEqual([])
    expect(ctx.llm.listConfigurableProviders()).toEqual([])
    expect(fetchSpy).not.toHaveBeenCalled()
    await expectLlmErrorCode(IntranetSync.apply(ctx, {}), 'INVALID_CONFIG')
  } finally {
    if (hadApiKey) process.env.DEEPSEEK_API_KEY = previousApiKey
    else delete process.env.DEEPSEEK_API_KEY
  }
})

it('prevents duplicate intranet adapters when a home patch re-inserts intranet sync (intranet-gateway-T49)', async () => {
  const { intranetSync, diagnostics } = shippedEnterpriseRows()
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : input.toString()
    if (url !== `${gatewayBase}/models`) throw new Error(`unexpected fetch URL: ${url}`)
    return new Response(JSON.stringify({ data: [{ id: 'deepseek-r1' }, { id: 'deepseek-v3' }] }))
  })
  const mountWithHomeInsert = (homeEntryId: string) => createLoaderContext({
    patches: [
      {
        insert: [
          { id: 'llm', name: '@deepseek-ai/dsh-llm' },
          structuredClone(intranetSync),
          structuredClone(diagnostics),
        ],
      },
      {
        insert: [{ id: homeEntryId, name: '@deepseek-ai/dsh-llm-intranet-sync' }],
      },
    ],
    provide: (target, dshHome) => {
      target.provide('profileContext', createProfileContext('desktop', dshHome))
      target.provide('enterpriseConfig', fixtureEnterpriseConfig)
      target.provide('enterpriseIdentity', signedIn())
      target.provide('launchEnvironment', createLaunchEnvironmentSnapshot([]))
    },
  })

  const sameId = await withInitialSync(() => mountWithHomeInsert('llm-intranet-sync'))
  const sameIdEntries = [...sameId.ctx.loader.entries()].filter(
    entry => entry.options.name === '@deepseek-ai/dsh-llm-intranet-sync',
  )
  expect(sameIdEntries).toHaveLength(1)
  expect(sameIdEntries[0]?.fiber?.state).toBe(FiberState.ACTIVE)
  expect(sameId.ctx.llm.listProviders().filter(provider => provider.id === ENTERPRISE_LLM_PROVIDER_ID)).toHaveLength(1)
  expect(fetchSpy).toHaveBeenCalledTimes(1)
  expect((await sameId.ctx.intranetDiagnostics.report(true, new AbortController().signal)).gateway).toEqual({
    diagnosis: 'available',
    modelCount: 2,
    httpStatus: null,
  })

  fetchSpy.mockClear()
  const legacyId = await withInitialSync(() => mountWithHomeInsert('dsh-llm-intranet-sync'))
  expect(requireEntry(legacyId.ctx, 'llm-intranet-sync').fiber?.state).toBe(FiberState.ACTIVE)
  const duplicateFiber = requireEntry(legacyId.ctx, 'dsh-llm-intranet-sync').fiber
  if (duplicateFiber === undefined) throw new Error('missing duplicate intranet entry fiber')
  expect(duplicateFiber.state).toBe(FiberState.FAILED)
  await expectLlmErrorCode(duplicateFiber.await(), 'DUPLICATE_ADAPTER')
  const warnings: string[] = []
  await auditStartupEntries(legacyId.ctx, 'dsh', (line) => { warnings.push(line) })
  const warningText = warnings.join('\n')
  expect(warningText).toContain('dsh-llm-intranet-sync')
  expect(warningText).toContain('an adapter for provider "intranet" is already registered')
  expect(legacyId.ctx.llm.listProviders().filter(provider => provider.id === ENTERPRISE_LLM_PROVIDER_ID)).toHaveLength(1)
  expect((await legacyId.ctx.intranetDiagnostics.report(true, new AbortController().signal)).gateway).toEqual({
    diagnosis: 'available',
    modelCount: 2,
    httpStatus: null,
  })
})
