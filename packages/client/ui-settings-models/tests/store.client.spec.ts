/** Page-store join: directory × namespaces × credentials, with last-good rows on failure. */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type {
  LlmConfigurableProvider, LlmProviderInfo, ModelCatalog, RpcResponse, SettingsNamespaceView,
} from '@deepseek-ai/dsh-api-remotes/client'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { SettingsDescribeMirror } from '@deepseek-ai/dsh-client-ui-settings/src/client/settings-mirror.ts'
import { settingsSchema } from './settings-schema.client.ts'
import { deriveKeyRef, joinProviderDirectory, ModelsSettingsStore, providerUsable } from '../src/client/store.ts'

it.each([
  ['anthropic', 'ANTHROPIC_API_KEY'],
  ['moonshotai', 'MOONSHOTAI_API_KEY'],
  ['moonshotai-cn', 'MOONSHOTAI_CN_API_KEY'],
  ['google-vertex', 'GOOGLE_VERTEX_API_KEY'],
  ['constructor', 'CONSTRUCTOR_API_KEY'],
])('stores a typed key for route %s under a reference derived from the route id', (provider, ref) => {
  expect(deriveKeyRef(provider)).toBe(ref)
})

it('carries the endpoint and native authentication the adapter reports onto the row', () => {
  const nativeAuth = { env: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'], oauth: true }
  expect(joinProviderDirectory([], [{
    provider: 'anthropic', displayName: 'anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'],
    defaultBaseURL: 'https://api.anthropic.com', baseURLEnv: ['ENDPOINT'], nativeAuth,
  }])).toEqual([{
    provider: 'anthropic', displayName: 'anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'],
    active: false, defaultBaseURL: 'https://api.anthropic.com', baseURLEnv: ['ENDPOINT'], nativeAuth,
  }])
})

it.each([false, true])('retains configuration diagnostics when the route is active: %s', (active) => {
  expect(joinProviderDirectory(active ? [{ id: 'openai', name: 'openai' }] : [], [{
    provider: 'openai', displayName: 'openai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'],
    error: 'catalog unavailable',
  }])).toEqual([{
    provider: 'openai', displayName: 'openai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'],
    active, error: 'catalog unavailable',
  }])
})

it('places account and official before third-party providers', () => {
  const providers = ['custom', 'deepseek-official', 'deepseek-account', 'openai']
  const directory = providers.map(provider => ({
    provider, displayName: provider, settingsNs: 'fixture', settingsPath: [],
  }))
  expect(joinProviderDirectory([], directory).map(row => row.provider))
    .toEqual(['deepseek-account', 'deepseek-official', 'custom', 'openai'])
  expect(directory.map(row => row.provider)).toEqual(providers)
})

let nextRpc = 0
function ok<T>(value: T): RpcResponse<T> {
  return { rpcId: `r-${nextRpc++}` as never, result: { ok: true, value } }
}
function fail<T>(message: string): RpcResponse<T> {
  return { rpcId: `r-${nextRpc++}` as never, result: { ok: false, error: { code: 'gateway/internal', message, details: {} } } }
}

/** Answers over the Remote carrier, which has no envelope. */
type RemoteAnswer<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RemoteError }
function remoteOk<T>(value: T): RemoteAnswer<T> {
  return { ok: true, value }
}
function remoteFail<T>(message: string): RemoteAnswer<T> {
  return { ok: false, error: new RemoteError('gateway/internal', message, {}) }
}

const DIRECTORY = [
  { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [], active: true },
  { provider: 'openai', displayName: 'openai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], active: true },
  { provider: 'anthropic', displayName: 'anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'], active: false },
  { provider: 'ghost', displayName: 'Ghost', settingsNs: '', settingsPath: [], active: true },
]

const NAMESPACES = [
  {
    ns: 'llm-deepseek',
    schema: {},
    value: { apiKeyEnv: 'DEEPSEEK_API_KEY', baseURL: 'https://base' },
    base: { baseURL: 'https://base' },
    autoGenerate: true, applies: 'live' as const,
    secrets: [],
    revision: 0,
  },
  {
    ns: 'llm-deepseek-account',
    schema: {},
    value: { baseURL: 'https://base' },
    base: { baseURL: 'https://base' },
    autoGenerate: true, applies: 'live' as const,
    secrets: [],
    revision: 0,
  },
  {
    ns: 'llm-pi-ai',
    schema: {},
    value: { providers: { openai: { apiKeyEnv: 'OPENAI_API_KEY' } } },
    user: { providers: { openai: { apiKeyEnv: 'OPENAI_API_KEY' } } },
    autoGenerate: true, applies: 'live' as const,
    secrets: [],
    revision: 0,
  },
]

function api(overrides: {
  accountAvailable?: boolean
  providers?: () => Promise<RpcResponse<{ providers: typeof DIRECTORY }>>
  describeSettings?: () => Promise<RemoteAnswer<{ writable: boolean; hasDocument: boolean; namespaces: typeof NAMESPACES }>>
  describeCredentials?: (refs: readonly string[]) => Promise<RemoteAnswer<Record<string, unknown>>>
} = {}) {
  const seenRefs: string[][] = []
  const providers = overrides.providers ?? (() => Promise.resolve(ok({ providers: DIRECTORY })))
  let providerBatch: Promise<RpcResponse<{ providers: typeof DIRECTORY }>> | undefined
  let providerBatchReads = 0
  const readProviderBatch = (): Promise<RpcResponse<{ providers: typeof DIRECTORY }>> => {
    providerBatch ??= providers()
    const current = providerBatch
    providerBatchReads += 1
    if (providerBatchReads % 2 === 0) providerBatch = undefined
    return current
  }
  const mapProviderBatch = async <T>(
    project: (rows: typeof DIRECTORY) => T,
  ): Promise<RemoteAnswer<T>> => {
    const response = await readProviderBatch()
    return response.result.ok
      ? remoteOk(project(response.result.value.providers))
      : remoteFail(response.result.error.message)
  }
  const face = {
    session: { modelCatalog: async () => remoteOk({ groups: overrides.accountAvailable
      ? [{ id: 'deepseek-account', models: [{ id: 'deepseek-flash' }] }] : [] }) },
    llm: {
      listProviders: () => mapProviderBatch(rows => rows
        .filter(row => row.active)
        .map(row => ({ id: row.provider, name: row.displayName }))),
      listConfigurableProviders: () => mapProviderBatch(rows => rows
        .filter(row => row.settingsNs !== '')
        .map(({ active: _active, ...row }) => row)),
      discoverModels: () => Promise.resolve(remoteOk([])),
    },
    settings: {
      describe: overrides.describeSettings
        ?? (() => Promise.resolve(remoteOk({ writable: true, hasDocument: false, namespaces: NAMESPACES }))),
      mutate: () => Promise.resolve(remoteFail('the store spec issues no writes')),
    },
    credentials: {
      describe: (refs: readonly string[]) => {
        seenRefs.push([...refs])
        return (overrides.describeCredentials ?? (asked => Promise.resolve(remoteOk(
          Object.fromEntries(asked.map(ref => [ref, { configured: ref === 'OPENAI_API_KEY', writable: true }])),
        ))))(refs)
      },
      set: () => Promise.resolve(remoteOk(undefined)),
      unset: () => Promise.resolve(remoteOk(undefined)),
    },
  }
  // The page plugin's context, scripted down to the namespaces it reaches.
  const ctx = { remote: face } as never
  return { ctx, face, mirror: new SettingsDescribeMirror(ctx), seenRefs }
}

describe('ModelsSettingsStore', () => {
  it('describes native variables without exposing secret values and respects the 64-reference limit', async () => {
    const providers = Array.from({ length: 65 }, (_, index) => ({
      provider: `fixture-${index}`, displayName: 'fixture', settingsNs: 'llm-pi-ai', settingsPath: ['providers', `fixture-${index}`], active: false,
      nativeAuth: { env: [`NATIVE_${index}`], oauth: false },
    }))
    const { ctx, mirror, seenRefs } = api({ providers: () => Promise.resolve(ok({ providers })) })
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
    await store.load()
    expect(seenRefs.map(refs => refs.length)).toEqual([64, 64, 2])
    expect(seenRefs.flat()).toContain('NATIVE_64')
    expect(store.store.getSnapshot().rows[64]!.credentialChecks)
      .toEqual({ NATIVE_64: { configured: false, writable: true } })
  })

  it('joins rows with configured, removable, and credential state', async () => {
    const { ctx, mirror, seenRefs } = api()
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
    await store.load()
    const state = store.store.getSnapshot()
    expect(state.status).toBe('ready')
    expect(state.writable).toBe(true)
    expect(state.credentialError).toBeNull()
    // Named references first (rows order), then the derived <ROUTE>_API_KEY
    // of every row whose profile names none — one batched describe.
    expect(seenRefs).toEqual([['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GHOST_API_KEY']])
    const byProvider = new Map(state.rows.map(row => [row.entry.provider, row]))
    expect(byProvider.get('deepseek-official')).toMatchObject({
      configured: true,
      removable: false,
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      credential: { configured: false, writable: true },
    })
    expect(byProvider.get('openai')).toMatchObject({
      configured: true,
      removable: true,
      apiKeyEnv: 'OPENAI_API_KEY',
      credential: { configured: true },
    })
    expect(byProvider.get('anthropic')).toMatchObject({ configured: false, removable: false })
    expect(byProvider.get('anthropic')?.apiKeyEnv).toBeUndefined()
    expect(byProvider.get('ghost')).toMatchObject({ configured: false, removable: false })
    expect(state.namespaces.get('llm-pi-ai')?.ns).toBe('llm-pi-ai')
  })

  it('degrades the credential badge, not the page, when the credential domain fails', async () => {
    const { ctx, mirror } = api({ describeCredentials: () => Promise.resolve(remoteFail('no provider')) })
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
    await store.load()
    const state = store.store.getSnapshot()
    expect(state.status).toBe('ready')
    expect(state.credentialError).toBe('no provider')
    expect(state.rows.every(row => row.credential === undefined)).toBe(true)
  })

  it('surfaces a directory failure and keeps the last good rows', async () => {
    const { ctx, mirror } = api()
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
    await store.load()
    expect(store.store.getSnapshot().rows).toHaveLength(4)
    const broken = api({ providers: () => Promise.resolve(fail('directory down')) })
    const failing = new ModelsSettingsStore(broken.ctx, settingsSchema, broken.mirror)
    await failing.load()
    expect(failing.store.getSnapshot()).toMatchObject({ status: 'error', error: 'directory down' })
    // The first store's snapshot is untouched by the second's failure.
    expect(store.store.getSnapshot().status).toBe('ready')
  })

  it('surfaces a configurable-provider directory failure', async () => {
    const { ctx, face, mirror } = api()
    const llm = (face as unknown as {
      llm: { listConfigurableProviders: () => Promise<RemoteAnswer<never>> }
    }).llm
    llm.listConfigurableProviders = () => Promise.resolve(remoteFail<never>('configuration directory down'))
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)

    await store.load()

    expect(store.store.getSnapshot()).toMatchObject({
      status: 'error', error: 'configuration directory down',
    })
  })

  it('lets the newest load win over a stale slow response', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    let call = 0
    const { ctx, mirror } = api({
      providers: async () => {
        call += 1
        if (call === 1) {
          await gate
          return fail('stale slow failure')
        }
        return ok({ providers: DIRECTORY })
      },
    })
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
    const first = store.load()
    const second = store.load()
    release?.()
    await Promise.all([first, second])
    expect(store.store.getSnapshot().status).toBe('ready')
  })

  it('keeps superseded callers pending until the latest joined snapshot is published', async () => {
    const firstRead = Promise.withResolvers<RemoteAnswer<Record<string, unknown>>>()
    const latestRead = Promise.withResolvers<RemoteAnswer<Record<string, unknown>>>()
    const firstStarted = Promise.withResolvers<undefined>()
    const latestStarted = Promise.withResolvers<undefined>()
    let calls = 0
    const { ctx, mirror } = api({ describeCredentials: () => {
      calls += 1
      if (calls === 1) { firstStarted.resolve(undefined); return firstRead.promise }
      latestStarted.resolve(undefined)
      return latestRead.promise
    } })
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
    let firstSettled = false
    const first = store.load().then(() => { firstSettled = true })
    await firstStarted.promise
    const latest = store.load()
    await latestStarted.promise
    try {
      firstRead.resolve(remoteOk({}))
      await firstRead.promise
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      expect(firstSettled).toBe(false)
      expect(store.store.getSnapshot().status).toBe('loading')
      latestRead.resolve(remoteOk({}))
      await Promise.all([first, latest])
      expect(firstSettled).toBe(true)
      expect(store.store.getSnapshot().status).toBe('ready')
    } finally {
      firstRead.resolve(remoteOk({}))
      latestRead.resolve(remoteOk({}))
      await Promise.all([first, latest])
    }
  })

  it('settles callers after the latest credential refusal without waiting for an obsolete read', async () => {
    const obsoleteRead = Promise.withResolvers<RemoteAnswer<Record<string, unknown>>>()
    const latestRead = Promise.withResolvers<RemoteAnswer<Record<string, unknown>>>()
    const obsoleteStarted = Promise.withResolvers<undefined>()
    const latestStarted = Promise.withResolvers<undefined>()
    let calls = 0
    const { ctx, mirror } = api({ describeCredentials: () => {
      calls += 1
      if (calls === 1) { obsoleteStarted.resolve(undefined); return obsoleteRead.promise }
      latestStarted.resolve(undefined)
      return latestRead.promise
    } })
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
    let obsoleteSettled = false
    const obsolete = store.load().then(() => { obsoleteSettled = true })
    await obsoleteStarted.promise
    const latest = store.load()
    await latestStarted.promise
    try {
      latestRead.resolve(remoteFail('latest credentials unavailable'))
      await latest
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      expect(obsoleteSettled).toBe(true)
      expect(store.store.getSnapshot()).toMatchObject({ status: 'ready', credentialError: 'latest credentials unavailable' })
      obsoleteRead.reject(new Error('obsolete transport unavailable'))
      await Promise.allSettled([obsoleteRead.promise])
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      expect(store.store.getSnapshot()).toMatchObject({ status: 'ready', credentialError: 'latest credentials unavailable' })
    } finally {
      obsoleteRead.resolve(remoteOk({}))
      latestRead.resolve(remoteOk({}))
      await Promise.all([obsolete, latest])
    }
  })

  it('propagates the latest unexpected rejection to every waiting caller', async () => {
    const obsoleteRead = Promise.withResolvers<RemoteAnswer<Record<string, unknown>>>()
    const latestRead = Promise.withResolvers<RemoteAnswer<Record<string, unknown>>>()
    const obsoleteStarted = Promise.withResolvers<undefined>()
    const latestStarted = Promise.withResolvers<undefined>()
    let calls = 0
    const { ctx, mirror } = api({ describeCredentials: () => {
      calls += 1
      if (calls === 1) { obsoleteStarted.resolve(undefined); return obsoleteRead.promise }
      latestStarted.resolve(undefined)
      return latestRead.promise
    } })
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
    let firstSettlement: PromiseSettledResult<void> | undefined
    const first = store.load()
    const firstObserved = Promise.allSettled([first]).then(([settlement]) => { firstSettlement = settlement })
    await obsoleteStarted.promise
    const second = store.load()
    await latestStarted.promise
    const latestSettlement = Promise.allSettled([second])
    const rejection = new Error('latest transport unavailable')
    try {
      latestRead.reject(rejection)
      expect(await latestSettlement).toEqual([{ status: 'rejected', reason: rejection }])
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      expect(firstSettlement).toEqual({ status: 'rejected', reason: rejection })
      obsoleteRead.reject(new Error('obsolete transport unavailable'))
      await Promise.allSettled([obsoleteRead.promise])
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      expect(store.store.getSnapshot().status).toBe('loading')
    } finally {
      obsoleteRead.resolve(remoteOk({}))
      latestRead.resolve(remoteOk({}))
      await firstObserved
      await latestSettlement
    }
  })

  it.each(['loading', 'ready', 'error'] as const)('waits for a refresh started by a %s subscriber', async (phase) => {
    const heldRead = Promise.withResolvers<RemoteAnswer<Record<string, unknown>>>()
    const heldStarted = Promise.withResolvers<undefined>()
    let calls = 0
    let providerReads = 0
    const { ctx, mirror } = api({ providers: () => {
      providerReads += 1
      return Promise.resolve(phase === 'error' && providerReads === 1 ? fail('first directory refused') : ok({ providers: DIRECTORY }))
    }, describeCredentials: () => {
      calls += 1
      if ((phase !== 'ready' && calls === 1) || (phase === 'ready' && calls === 2)) {
        heldStarted.resolve(undefined)
        return heldRead.promise
      }
      return Promise.resolve(remoteOk({}))
    } })
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
    let followup: Promise<void> | undefined
    let triggered = false
    const off = store.store.subscribe(() => {
      if (!triggered && store.store.getSnapshot().status === phase) {
        triggered = true
        followup = store.load()
      }
    })
    let settled = false
    const first = store.load().then(() => { settled = true })
    try {
      await heldStarted.promise
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      expect(settled).toBe(false)
      expect(store.store.getSnapshot().status).toBe('loading')
      heldRead.resolve(remoteOk({}))
      await first
      await followup
      expect(store.store.getSnapshot().status).toBe('ready')
    } finally {
      off()
      heldRead.resolve(remoteOk({}))
      await first
      await followup
    }
  })
})

describe('edge joins', () => {
  it('treats a non-object profile as having no credential reference', async () => {
    const { ctx, mirror } = api({
      describeSettings: () => Promise.resolve(remoteOk({
        writable: true,
        hasDocument: false,
        namespaces: [{
          ns: 'llm-pi-ai',
          schema: {},
          value: { providers: { weird: 'oops' } },
          autoGenerate: true, applies: 'live' as const,
          secrets: [],
          revision: 0,
        }] as never,
      })),
      providers: () => Promise.resolve(ok({
        providers: [
          { provider: 'weird', displayName: 'weird', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'weird'], active: false },
        ] as never,
      })),
    })
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
    await store.load()
    const state = store.store.getSnapshot()
    expect(state.rows[0]).toMatchObject({ configured: true, removable: false })
    expect(state.rows[0]?.apiKeyEnv).toBeUndefined()
  })

  it('describes the derived reference for a row whose profile names none', async () => {
    const { ctx, mirror, seenRefs } = api({
      describeSettings: () => Promise.resolve(remoteOk({
        writable: true,
        hasDocument: false,
        namespaces: [{ ns: 'llm-pi-ai', schema: {}, value: { providers: {} }, autoGenerate: true, applies: 'live' as const, secrets: [], revision: 0 }] as never,
      })),
      providers: () => Promise.resolve(ok({
        providers: [
          { provider: 'anthropic', displayName: 'anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'], active: false },
        ] as never,
      })),
      describeCredentials: refs => Promise.resolve(remoteOk(
        Object.fromEntries(refs.map(ref => [ref, { configured: true, writable: true }])),
      )),
    })
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
    await store.load()
    // The dormant row names no reference, so the join asks about the page's
    // own derived <ROUTE>_API_KEY — what the editor would display for it.
    expect(seenRefs).toEqual([['ANTHROPIC_API_KEY']])
    const state = store.store.getSnapshot()
    expect(state.status).toBe('ready')
    expect(state.rows[0]?.credential).toBeUndefined()
    expect(state.rows[0]?.derivedCredential).toMatchObject({ configured: true })
  })

  it('recovers the provider directory when an initial settings failure is retried', async () => {
    let settingsCall = 0
    const { ctx, mirror } = api({
      describeSettings: () => Promise.resolve(++settingsCall === 1
        ? remoteFail('settings down')
        : remoteOk({ writable: true, hasDocument: false, namespaces: NAMESPACES })),
    })
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
    await store.load()
    expect(store.store.getSnapshot()).toMatchObject({ status: 'error', error: 'settings down' })
    await store.load()
    const state = store.store.getSnapshot()
    expect(state).toMatchObject({ status: 'ready', error: null, writable: true })
    expect(state.rows.find(row => row.entry.provider === 'openai')).toMatchObject({
      configured: true,
      apiKeyEnv: 'OPENAI_API_KEY',
      credential: { configured: true, writable: true },
    })
  })

  it('reuses a held settings view after its refresh fails', async () => {
    let settingsCall = 0
    const { ctx, mirror } = api({
      describeSettings: () => {
        settingsCall += 1
        return Promise.resolve(settingsCall === 1
          ? remoteOk({ writable: true, hasDocument: false, namespaces: NAMESPACES })
          : remoteFail('settings refresh down'))
      },
    })
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
    await store.load()
    await mirror.load()
    expect(mirror.getSnapshot().error).toBe('settings refresh down')
    await store.load()
    expect(store.store.getSnapshot()).toMatchObject({ status: 'ready', error: null })
    expect(store.store.getSnapshot().rows).toHaveLength(4)
  })

  it('drops a stale successful response after a newer load finished', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    let call = 0
    const { ctx, mirror } = api({
      providers: async () => {
        call += 1
        if (call === 1) {
          await gate
          return ok({ providers: [] as never })
        }
        return ok({ providers: DIRECTORY })
      },
    })
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
    const first = store.load()
    const second = store.load()
    await second
    release?.()
    await first
    // The stale empty directory never overwrote the newer join.
    expect(store.store.getSnapshot().rows).toHaveLength(4)
  })
})


it.each([false, true])('uses account availability without asking for an API key: %s', async (accountAvailable) => {
  const { ctx, mirror, seenRefs } = api({ accountAvailable, providers: async () => ok({ providers: [{
    provider: 'deepseek-account', displayName: 'DeepSeek Account', settingsNs: 'llm-deepseek-account', settingsPath: [], active: true,
  }] }) })
  const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
  await store.load()
  const rows = store.store.getSnapshot().rows
  expect(rows).toHaveLength(accountAvailable ? 1 : 0)
  if (accountAvailable) {
    expect(rows[0]).toMatchObject({ accountAvailable: true, apiKeyEnv: undefined, credential: undefined })
    expect(providerUsable(rows[0]!)).toBe(true)
  }
  expect(store.store.getSnapshot().namespaces.get('llm-deepseek-account')?.ns).toBe('llm-deepseek-account')
  expect(seenRefs).toEqual([])
})

it('removes the account row after sign-out and restores it after sign-in', async () => {
  const overrides = { accountAvailable: true, providers: async () => ok({ providers: [{
    provider: 'deepseek-account', displayName: 'DeepSeek Account', settingsNs: 'llm-deepseek-account', settingsPath: [], active: true,
  }, ...DIRECTORY] }) }
  const { ctx, mirror } = api(overrides)
  const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)
  await store.load()
  expect(store.store.getSnapshot().rows[0]?.entry.provider).toBe('deepseek-account')
  overrides.accountAvailable = false
  await store.load()
  expect(store.store.getSnapshot().rows.map(row => row.entry.provider)).not.toContain('deepseek-account')
  expect(store.store.getSnapshot().rows).toHaveLength(DIRECTORY.length)
  overrides.accountAvailable = true
  await store.load()
  expect(store.store.getSnapshot().rows[0]?.entry.provider).toBe('deepseek-account')
})

describe('ModelsSettingsStore in enterprise mode', () => {
  function enterpriseApi(
    modelCatalog: () => Promise<RemoteAnswer<ModelCatalog>>,
    intranetModels?: { refresh: () => Promise<{ ok: true; value: { modelCount: number } } | { ok: false; error: RemoteError }> },
  ) {
    const discoverModels = vi.fn(() => Promise.resolve(remoteOk([])))
    const listProviders = vi.fn(() => Promise.resolve(remoteOk([] as LlmProviderInfo[])))
    const listConfigurableProviders = vi.fn(() => Promise.resolve(remoteOk([] as LlmConfigurableProvider[])))
    const describeSettings = vi.fn(() => Promise.resolve(remoteOk({
      writable: true, hasDocument: false, namespaces: [] as SettingsNamespaceView[],
    })))
    const describeCredentials = vi.fn(() => Promise.resolve(remoteOk({})))
    const ctx = {
      remote: {
        session: { modelCatalog },
        llm: { discoverModels, listProviders, listConfigurableProviders },
        settings: { describe: describeSettings, mutate: vi.fn() },
        credentials: { describe: describeCredentials, set: vi.fn(), unset: vi.fn() },
        ...(intranetModels === undefined ? {} : { intranetModels }),
      },
    } as never
    return {
      ctx,
      mirror: new SettingsDescribeMirror(ctx),
      discoverModels,
      listProviders,
      listConfigurableProviders,
      describeSettings,
      describeCredentials,
    }
  }

  it('joins the enterprise catalog with writable settings and directory data without invoking discoverModels (model-access-T31)', async () => {
    const catalog: ModelCatalog = {
      default: null,
      routableProviders: ['intranet'],
      groups: [{
        id: 'intranet',
        name: 'Enterprise Models',
        models: [
          { id: 'model-a', name: 'Model A' },
          { id: 'model-b', name: 'Model B', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
        ],
      }],
      failures: [],
      catalogStatus: 'ok',
    }
    const modelCatalog = vi.fn(async () => remoteOk(catalog))
    const {
      ctx, mirror, discoverModels, listProviders, listConfigurableProviders, describeSettings, describeCredentials,
    } = enterpriseApi(modelCatalog)
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror, true)

    expect(store.store.getSnapshot()).toMatchObject({
      status: 'idle',
      enterpriseMode: true,
      enterpriseCatalog: null,
      writable: false,
    })

    await store.load()

    expect(store.store.getSnapshot()).toMatchObject({
      status: 'ready',
      error: null,
      credentialError: null,
      writable: true,
      enterpriseMode: true,
      enterpriseCatalog: catalog,
      rows: [],
    })
    expect(store.store.getSnapshot().namespaces.size).toBe(0)
    expect(modelCatalog).toHaveBeenCalledTimes(1)
    expect(discoverModels).not.toHaveBeenCalled()
    expect(listProviders).toHaveBeenCalledTimes(1)
    expect(listConfigurableProviders).toHaveBeenCalledTimes(1)
    expect(describeSettings).toHaveBeenCalledTimes(1)
    expect(describeCredentials).not.toHaveBeenCalled()
  })

  it('ignores a stale enterprise catalog response superseded while awaiting it', async () => {
    const firstCatalog = Promise.withResolvers<RemoteAnswer<ModelCatalog>>()
    let calls = 0
    const modelCatalog = vi.fn(() => {
      calls += 1
      return calls === 1
        ? firstCatalog.promise
        : Promise.resolve(remoteOk({
          default: null,
          routableProviders: ['intranet'],
          groups: [{ id: 'intranet', name: 'Newest', models: [{ id: 'new-model', name: 'New Model' }] }],
          failures: [],
          catalogStatus: 'ok' as const,
        }))
    })
    const { ctx, mirror } = enterpriseApi(modelCatalog)
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror, true)
    const first = store.load()
    await new Promise(resolve => setTimeout(resolve, 0))
    const second = store.load()
    await second
    firstCatalog.resolve(remoteOk({
      default: null,
      routableProviders: ['intranet'],
      groups: [{ id: 'intranet', name: 'Stale', models: [{ id: 'old-model', name: 'Old Model' }] }],
      failures: [],
      catalogStatus: 'ok' as const,
    }))
    await first
    expect(store.store.getSnapshot().enterpriseCatalog?.groups[0]?.name).toBe('Newest')
    expect(modelCatalog).toHaveBeenCalledTimes(2)
  })

  it('reuses the enterprise catalog to enrich account availability rows', async () => {
    const catalog: ModelCatalog = {
      default: null,
      routableProviders: ['deepseek-account', 'intranet'],
      groups: [
        { id: 'deepseek-account', name: 'DeepSeek Account', models: [{ id: 'account-model', name: 'Account Model' }] },
        { id: 'intranet', name: 'Enterprise', models: [{ id: 'model-a', name: 'Model A' }] },
      ],
      failures: [],
      catalogStatus: 'ok',
    }
    const modelCatalog = vi.fn(async () => remoteOk(catalog))
    const { ctx, mirror, listProviders, listConfigurableProviders, describeSettings } = enterpriseApi(modelCatalog)
    listProviders.mockResolvedValue(remoteOk([{ id: 'deepseek-account', name: 'DeepSeek Account' }]))
    listConfigurableProviders.mockResolvedValue(remoteOk([{
      provider: 'deepseek-account',
      displayName: 'DeepSeek Account',
      settingsNs: 'llm-deepseek-account',
      settingsPath: [],
      active: true,
    }]))
    describeSettings.mockResolvedValue(remoteOk({
      writable: true,
      hasDocument: true,
      namespaces: [{
        ns: 'llm-deepseek-account',
        schema: {},
        value: {},
        autoGenerate: true,
        applies: 'live',
        secrets: [],
        revision: 0,
      }],
    }))
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror, true)
    await store.load()
    const account = store.store.getSnapshot().rows.find(row => row.entry.provider === 'deepseek-account')
    expect(account?.accountAvailable).toBe(true)
    expect(modelCatalog).toHaveBeenCalledTimes(1)
  })

  it('publishes an error state when session.modelCatalog fails and ignores stale responses', async () => {
    const stale = Promise.withResolvers<RemoteAnswer<ModelCatalog>>()
    const latest = Promise.withResolvers<RemoteAnswer<ModelCatalog>>()
    let call = 0
    const modelCatalog = vi.fn(() => {
      call += 1
      return call === 1 ? stale.promise : latest.promise
    })
    const { ctx, mirror, discoverModels } = enterpriseApi(modelCatalog)
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror, true)

    const first = store.load()
    const second = store.load()
    latest.resolve(remoteFail('catalog service unavailable'))
    await second
    expect(store.store.getSnapshot()).toMatchObject({
      status: 'error',
      error: 'catalog service unavailable',
      enterpriseMode: true,
    })

    stale.resolve(remoteOk({ default: null, routableProviders: [], groups: [], failures: [], catalogStatus: 'ok' }))
    await first
    expect(store.store.getSnapshot()).toMatchObject({
      status: 'error',
      error: 'catalog service unavailable',
    })
    expect(discoverModels).not.toHaveBeenCalled()
  })

  it('retries the enterprise catalog through the Host intranetModels refresh before reloading', async () => {
    let recovered = false
    const modelCatalog = vi.fn(async () => remoteOk(recovered
      ? {
        default: null,
        routableProviders: ['intranet'],
        groups: [{ id: 'intranet', name: 'Enterprise Models', models: [{ id: 'model-a', name: 'Model A' }] }],
        failures: [],
        catalogStatus: 'ok' as const,
      }
      : { default: null, routableProviders: [], groups: [], failures: [], catalogStatus: 'never-fetched' as const }))
    const refresh = vi.fn(async () => {
      recovered = true
      return { ok: true as const, value: { modelCount: 1 } }
    })
    const { ctx, mirror } = enterpriseApi(modelCatalog, { refresh })
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror, true)
    await store.load()
    expect(store.store.getSnapshot()).toMatchObject({
      status: 'ready',
      enterpriseCatalog: { catalogStatus: 'never-fetched', groups: [] },
    })

    await store.retryEnterpriseCatalog()

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(modelCatalog).toHaveBeenCalledTimes(2)
    expect(store.store.getSnapshot().enterpriseCatalog).toMatchObject({ catalogStatus: 'ok' })
    expect(store.store.getSnapshot().enterpriseCatalog?.groups[0]?.models[0]).toMatchObject({ id: 'model-a' })
  })

  it('skips the intranetModels refresh outside enterprise mode and reloads only', async () => {
    const modelCatalog = vi.fn(async () => remoteOk({
      default: null,
      routableProviders: [],
      groups: [],
      failures: [],
      catalogStatus: 'ok' as const,
    }))
    const refresh = vi.fn(async () => ({ ok: true as const, value: { modelCount: 0 } }))
    const { ctx, mirror, listProviders } = enterpriseApi(modelCatalog, { refresh })
    const store = new ModelsSettingsStore(ctx, settingsSchema, mirror)

    await store.retryEnterpriseCatalog()

    expect(refresh).not.toHaveBeenCalled()
    expect(listProviders).toHaveBeenCalledTimes(1)
    expect(store.store.getSnapshot()).toMatchObject({ status: 'ready', rows: [] })
  })

  class TracedStoreRemote extends Service {
    constructor(ctx: Context) { super(ctx, 'remote') }
  }

  async function tracedEnterpriseStore(options: {
    modelCatalog: () => Promise<RemoteAnswer<ModelCatalog>>
    intranetModels?: { refresh: () => Promise<RemoteAnswer<{ modelCount: number }>> }
  }) {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const remote = new TracedStoreRemote(ctx)
    const modelCatalog = vi.fn(options.modelCatalog)
    Object.assign(remote, {
      session: { modelCatalog },
      llm: {
        listProviders: vi.fn(async () => remoteOk([] as LlmProviderInfo[])),
        listConfigurableProviders: vi.fn(async () => remoteOk([] as LlmConfigurableProvider[])),
        discoverModels: vi.fn(async () => remoteOk([])),
      },
      settings: {
        describe: vi.fn(async () => remoteOk({ writable: true, hasDocument: false, namespaces: [] as SettingsNamespaceView[] })),
        mutate: vi.fn(),
      },
      credentials: { describe: vi.fn(async () => remoteOk({})), set: vi.fn(), unset: vi.fn() },
    })
    if (options.intranetModels !== undefined) ctx.provide('remote.intranetModels', options.intranetModels)
    const mirror = new SettingsDescribeMirror(ctx)
    let store!: ModelsSettingsStore
    const fiber = ctx.plugin({
      inject: ['remote'],
      apply(scope: Context) {
        store = new ModelsSettingsStore(scope, settingsSchema, mirror, true)
      },
    })
    await fiber.await()
    return { ctx, store, modelCatalog, refresh: options.intranetModels?.refresh }
  }

  const neverFetchedCatalog: ModelCatalog = {
    default: null,
    routableProviders: [],
    groups: [],
    failures: [],
    catalogStatus: 'never-fetched',
  }
  const recoveredCatalog: ModelCatalog = {
    default: null,
    routableProviders: ['intranet'],
    groups: [{ id: 'intranet', name: 'Enterprise Models', models: [{ id: 'model-a', name: 'Model A' }] }],
    failures: [],
    catalogStatus: 'ok',
  }

  it('retries through a real Cordis dotted intranetModels service without injecting it', async () => {
    let recovered = false
    const refresh = vi.fn(async () => {
      recovered = true
      return remoteOk({ modelCount: 1 })
    })
    const { store, modelCatalog } = await tracedEnterpriseStore({
      modelCatalog: async () => remoteOk(recovered ? recoveredCatalog : neverFetchedCatalog),
      intranetModels: { refresh },
    })
    await store.load()

    await store.retryEnterpriseCatalog()

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(modelCatalog).toHaveBeenCalledTimes(2)
    expect(store.store.getSnapshot().enterpriseCatalog).toEqual(recoveredCatalog)
  })

  it('still reloads the catalog when the dotted intranetModels refresh rejects', async () => {
    const refresh = vi.fn(async () => { throw new Error('intranet/refresh-failed') })
    const { store, modelCatalog } = await tracedEnterpriseStore({
      modelCatalog: async () => remoteOk(recoveredCatalog),
      intranetModels: { refresh },
    })
    const load = vi.spyOn(store, 'load')

    await store.retryEnterpriseCatalog()

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledTimes(1)
    expect(modelCatalog).toHaveBeenCalledTimes(1)
    expect(store.store.getSnapshot()).toMatchObject({ status: 'ready', enterpriseCatalog: recoveredCatalog })
  })

  it('still reloads the catalog when the dotted intranetModels refresh returns an error result', async () => {
    const refresh = vi.fn(async () => remoteFail<{ modelCount: number }>('gateway unreachable'))
    const { store, modelCatalog } = await tracedEnterpriseStore({
      modelCatalog: async () => remoteOk(neverFetchedCatalog),
      intranetModels: { refresh },
    })

    await store.retryEnterpriseCatalog()

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(modelCatalog).toHaveBeenCalledTimes(1)
    expect(store.store.getSnapshot()).toMatchObject({ status: 'ready', enterpriseCatalog: neverFetchedCatalog })
  })

  it('skips refresh and reloads when Cordis has no dotted intranetModels service mounted', async () => {
    const { store, modelCatalog } = await tracedEnterpriseStore({
      modelCatalog: async () => remoteOk(recoveredCatalog),
    })

    await store.retryEnterpriseCatalog()

    expect(modelCatalog).toHaveBeenCalledTimes(1)
    expect(store.store.getSnapshot()).toMatchObject({ status: 'ready', enterpriseCatalog: recoveredCatalog })
  })

  it('does not read the remote property when Cordis declares the service but get returns undefined', async () => {
    const modelCatalog = vi.fn(async () => remoteOk(recoveredCatalog))
    const ctx = {
      get: () => undefined,
      reflect: { props: { 'remote.intranetModels': { type: 'service' } } },
      remote: {
        session: { modelCatalog },
        llm: {
          listProviders: vi.fn(async () => remoteOk([] as LlmProviderInfo[])),
          listConfigurableProviders: vi.fn(async () => remoteOk([] as LlmConfigurableProvider[])),
        },
        get intranetModels(): never { throw new Error('unsafe remote read') },
      },
    } as never
    const describeFace = {
      ensure: vi.fn(async () => {}),
      getSnapshot: () => ({ view: { writable: true, namespaces: [] }, error: null }),
    }
    const store = new ModelsSettingsStore(ctx, settingsSchema, describeFace as never, true)

    await store.retryEnterpriseCatalog()

    expect(modelCatalog).toHaveBeenCalledTimes(1)
    expect(store.store.getSnapshot()).toMatchObject({ status: 'ready', enterpriseCatalog: recoveredCatalog })
  })
})
