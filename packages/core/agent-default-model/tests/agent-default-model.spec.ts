/** Default model references remain live without a settings service. */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type { EnterpriseProfile, EnterpriseUserId } from '@deepseek-ai/dsh-identity-enterprise'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import DefaultModel, {
  UserSelectionSaveError,
  UserSelectionStore,
  type UserSelectionLogger,
} from '../src/index.ts'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'

const originalDshHome = process.env['DSH_HOME']
let testDshHome = ''

beforeEach(async () => {
  testDshHome = await mkdtemp(join(tmpdir(), 'dsh-agent-default-model-'))
  process.env['DSH_HOME'] = testDshHome
})

afterEach(async () => {
  if (originalDshHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = originalDshHome
  if (testDshHome.length > 0) {
    await rm(testDshHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
    testDshHome = ''
  }
})

function makeProfile(userId: string): EnterpriseProfile {
  return {
    userId: userId as EnterpriseUserId,
    username: userId,
    displayName: userId,
    employeeNo: userId,
    company: 'DeepSeek',
    department: 'Engineering',
  }
}

function provideEnterpriseIdentity(ctx: Context, getProfile: () => EnterpriseProfile | undefined): void {
  ctx.provide('enterpriseIdentity', {
    get profile() { return getProfile() },
  } as never)
}

async function readStoreJson(storeFile: string): Promise<{ schema: number; byUser: Record<string, unknown> }> {
  return JSON.parse(await readFile(storeFile, 'utf8')) as { schema: number; byUser: Record<string, unknown> }
}

it('reads complete selections from volatile config and clears omitted reasoning effort', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const live = await liveConfig(ctx, DefaultModel, { provider: 'p', model: 'm' })
  const consumer = ctx.agentDefaultModel
  await live.update({ provider: 'q', model: 'n', reasoningEffort: 'high' })
  expect(consumer.currentSelection()).toEqual({ provider: 'q', model: 'n', reasoningEffort: 'high' })
  await live.replace({ provider: 'p', model: 'm' })
  expect(consumer.currentSelection()).toEqual({ provider: 'p', model: 'm' })
  await consumer.saveSelection({ provider: 'unsaved', model: 'unsaved' })
  expect(consumer.currentSelection()).toEqual({ provider: 'p', model: 'm' })
})

it('persists complete selections through its owning profile entry', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ReasoningEffortId } = await import('@deepseek-ai/dsh-llm')
  const { ctx } = await configurationFixture({ hmr: false })
  await ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'next', reasoningEffort: ReasoningEffortId('high') })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'next', reasoningEffort: 'high' })
  await ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'final' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'final' })
  const standalone = new Context()
  onTestFinished(() => standalone.fiber.dispose())
  await standalone.plugin(DefaultModel, { provider: 'test', model: 'original' })
  await standalone.agentDefaultModel.saveSelection({ provider: 'test', model: 'ignored' })
  expect(standalone.agentDefaultModel.currentSelection()?.model).toBe('original')
  await standalone.agentDefaultModel.clearSelection()
  expect(standalone.agentDefaultModel.currentSelection()?.model).toBe('original')
})

it('serializes overlapping saves and continues after a rejected write', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx } = await configurationFixture({ hmr: false })
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const editor = ctx.configEditor
  const edit = editor.edit.bind(editor)
  const calls: string[] = []
  const intercepted = vi.spyOn(editor, 'edit').mockImplementationOnce(async () => {
    calls.push('rejected')
    entered.resolve(undefined)
    await release.promise
    throw new Error('read-only document')
  }).mockImplementation(async (entry, change) => {
    calls.push('saved')
    await edit(entry, change)
  })
  const first = ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'rejected' })
  const failed = expect(first).rejects.toThrow('read-only document')
  const lastSelection = { provider: 'test', model: 'final' }
  const last = ctx.agentDefaultModel.saveSelection(lastSelection)
  onTestFinished(async () => {
    release.resolve(undefined)
    await Promise.allSettled([failed, last])
    intercepted.mockRestore()
  })
  lastSelection.model = 'mutated'
  await entered.promise
  expect(calls).toEqual(['rejected'])
  release.resolve(undefined)
  await failed
  await last
  expect(calls).toEqual(['rejected', 'saved'])
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'final' })
})

it('returns undefined when config omits provider or model and clears saved non-enterprise selection', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const live = await liveConfig(ctx, DefaultModel, {})
  expect(ctx.agentDefaultModel.currentSelection()).toBeUndefined()
  await live.update({ provider: 'p' })
  expect(ctx.agentDefaultModel.currentSelection()).toBeUndefined()

  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const fixture = await configurationFixture({ hmr: false })
  await fixture.ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'saved' })
  expect(fixture.ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'saved' })
  await fixture.ctx.agentDefaultModel.clearSelection()
  expect(fixture.ctx.agentDefaultModel.currentSelection()).toBeUndefined()
})

it('leaves enterprise logins unselected initially and isolates saved selections by user', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  let profile: { userId: EnterpriseUserId } | undefined
  ctx.provide('enterpriseIdentity', {
    get profile() { return profile },
  } as never)
  await ctx.plugin(DefaultModel, { provider: 'legacy', model: 'legacy-model' })

  expect(ctx.agentDefaultModel.currentSelection()).toBeUndefined()
  await ctx.agentDefaultModel.saveSelection({ provider: 'p', model: 'ignored-signed-out' })
  await ctx.agentDefaultModel.clearSelection()
  expect(ctx.agentDefaultModel.currentSelection()).toBeUndefined()

  profile = { userId: 'usr_u1' as EnterpriseUserId }
  expect(ctx.agentDefaultModel.currentSelection()).toBeUndefined()
  await ctx.agentDefaultModel.saveSelection({ provider: 'intranet-gateway', model: 'deepseek-r1' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'intranet-gateway', model: 'deepseek-r1' })

  profile = { userId: 'usr_u2' as EnterpriseUserId }
  expect(ctx.agentDefaultModel.currentSelection()).toBeUndefined()

  profile = { userId: 'usr_u1' as EnterpriseUserId }
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'intranet-gateway', model: 'deepseek-r1' })
  await ctx.agentDefaultModel.clearSelection()
  expect(ctx.agentDefaultModel.currentSelection()).toBeUndefined()
})

it('persists per-user selections across sign-out and restart with private permissions', async () => {
  const { ReasoningEffortId } = await import('@deepseek-ai/dsh-llm')
  let profile: EnterpriseProfile | undefined
  const ctx1 = new Context()
  onTestFinished(() => ctx1.fiber.dispose())
  provideEnterpriseIdentity(ctx1, () => profile)
  await ctx1.plugin(DefaultModel, { provider: 'legacy', model: 'legacy-model' })

  profile = makeProfile('usr_u1')
  ctx1.emit('enterprise-identity/signed-in', profile)
  expect(ctx1.agentDefaultModel.currentSelection()).toBeUndefined()
  await ctx1.agentDefaultModel.saveSelection({
    provider: 'intranet-gateway',
    model: 'deepseek-r1',
    reasoningEffort: ReasoningEffortId('high'),
  })
  expect(ctx1.agentDefaultModel.currentSelection()).toEqual({
    provider: 'intranet-gateway',
    model: 'deepseek-r1',
    reasoningEffort: 'high',
  })

  profile = undefined
  ctx1.emit('enterprise-identity/signed-out', 'user')
  expect(ctx1.agentDefaultModel.currentSelection()).toBeUndefined()

  const storeDir = join(testDshHome, 'user-state')
  const storeFile = join(storeDir, 'model-selections.json')
  expect(await readStoreJson(storeFile)).toEqual({
    schema: 1,
    byUser: {
      usr_u1: { provider: 'intranet-gateway', model: 'deepseek-r1', reasoningEffort: 'high' },
    },
  })
  if (process.platform !== 'win32') {
    expect((await stat(storeDir)).mode & 0o777).toBe(0o700)
    expect((await stat(storeFile)).mode & 0o777).toBe(0o600)
  }

  profile = makeProfile('usr_u2')
  ctx1.emit('enterprise-identity/signed-in', profile)
  expect(ctx1.agentDefaultModel.currentSelection()).toBeUndefined()
  await ctx1.agentDefaultModel.saveSelection({ provider: 'intranet-gateway', model: 'deepseek-chat' })

  profile = undefined
  ctx1.emit('enterprise-identity/signed-out', 'user')
  profile = makeProfile('usr_u1')
  ctx1.emit('enterprise-identity/signed-in', profile)
  expect(ctx1.agentDefaultModel.currentSelection()).toEqual({
    provider: 'intranet-gateway',
    model: 'deepseek-r1',
    reasoningEffort: 'high',
  })
  await ctx1.fiber.dispose()

  const ctx2 = new Context()
  onTestFinished(() => ctx2.fiber.dispose())
  provideEnterpriseIdentity(ctx2, () => profile)
  await ctx2.plugin(DefaultModel, { provider: 'legacy', model: 'legacy-model' })
  expect(ctx2.agentDefaultModel.currentSelection()).toEqual({
    provider: 'intranet-gateway',
    model: 'deepseek-r1',
    reasoningEffort: 'high',
  })

  profile = makeProfile('usr_u2')
  ctx2.emit('enterprise-identity/signed-in', profile)
  const u2Selection = ctx2.agentDefaultModel.currentSelection()
  expect(u2Selection).toEqual({ provider: 'intranet-gateway', model: 'deepseek-chat' })
  expect('reasoningEffort' in (u2Selection ?? {})).toBe(false)

  await ctx2.agentDefaultModel.clearSelection()
  expect(ctx2.agentDefaultModel.currentSelection()).toBeUndefined()
  expect(await readStoreJson(storeFile)).toEqual({
    schema: 1,
    byUser: {
      usr_u1: { provider: 'intranet-gateway', model: 'deepseek-r1', reasoningEffort: 'high' },
    },
  })
})

it('skips redundant disk writes when the enterprise selection is unchanged', async () => {
  const { ReasoningEffortId } = await import('@deepseek-ai/dsh-llm')
  const profile = makeProfile('usr_u1')
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  provideEnterpriseIdentity(ctx, () => profile)
  await ctx.plugin(DefaultModel, {})

  await ctx.agentDefaultModel.saveSelection({ provider: 'intranet-gateway', model: 'deepseek-chat' })
  const writeSpy = vi.spyOn(UserSelectionStore.prototype, 'write')
  onTestFinished(() => { writeSpy.mockRestore() })

  await ctx.agentDefaultModel.saveSelection({ provider: 'intranet-gateway', model: 'deepseek-chat' })
  await ctx.agentDefaultModel.saveSelection({ provider: 'intranet-gateway', model: 'deepseek-chat' })
  expect(writeSpy).not.toHaveBeenCalled()

  await ctx.agentDefaultModel.saveSelection({
    provider: 'intranet-gateway',
    model: 'deepseek-chat',
    reasoningEffort: ReasoningEffortId('high'),
  })
  expect(writeSpy).toHaveBeenCalledTimes(1)

  await ctx.agentDefaultModel.saveSelection({
    provider: 'intranet-gateway',
    model: 'deepseek-chat',
    reasoningEffort: ReasoningEffortId('high'),
  })
  expect(writeSpy).toHaveBeenCalledTimes(1)

  await ctx.fiber.dispose()
  const reloaded = new Context()
  onTestFinished(() => reloaded.fiber.dispose())
  provideEnterpriseIdentity(reloaded, () => profile)
  await reloaded.plugin(DefaultModel, {})
  expect(reloaded.agentDefaultModel.currentSelection()).toEqual({
    provider: 'intranet-gateway',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
  })
})

it('serializes overlapping enterprise saves without mixing fields and handles mid-flight sign-out', async () => {
  const { ReasoningEffortId } = await import('@deepseek-ai/dsh-llm')
  let profile: EnterpriseProfile | undefined = makeProfile('usr_u1')
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  provideEnterpriseIdentity(ctx, () => profile)
  await ctx.plugin(DefaultModel, {})

  // Clearing before any entry exists for the user skips disk writes cleanly.
  await ctx.agentDefaultModel.clearSelection()

  let pauseFirst = true
  let interceptActive = true
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const writes: Array<{ provider: string; model: string; reasoningEffort?: string }> = []
  let writeSpy = vi.spyOn(UserSelectionStore.prototype, 'write')
  async function interceptWrite(
    this: UserSelectionStore,
    userId: string,
    selection: ModelSelection,
  ): Promise<void> {
    writes.push({ ...selection })
    if (pauseFirst) {
      pauseFirst = false
      entered.resolve(undefined)
      await release.promise
    }
    writeSpy.mockRestore()
    const pending = this.write(userId, selection)
    if (interceptActive) {
      writeSpy = vi.spyOn(UserSelectionStore.prototype, 'write').mockImplementation(interceptWrite)
    }
    return pending
  }
  writeSpy.mockImplementation(interceptWrite)
  onTestFinished(() => {
    interceptActive = false
    release.resolve(undefined)
    writeSpy.mockRestore()
  })

  const firstInput = {
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: ReasoningEffortId('low'),
  }
  const first = ctx.agentDefaultModel.saveSelection(firstInput)
  firstInput.model = 'mutated'
  const second = ctx.agentDefaultModel.saveSelection({ provider: 'provider-b', model: 'model-b' })
  await entered.promise
  expect(writes).toEqual([{ provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' }])
  release.resolve(undefined)
  await Promise.all([first, second])
  writeSpy.mockRestore()
  expect(writes).toEqual([
    { provider: 'provider-a', model: 'model-a', reasoningEffort: 'low' },
    { provider: 'provider-b', model: 'model-b' },
  ])
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'provider-b', model: 'model-b' })
  const storeFile = join(testDshHome, 'user-state', 'model-selections.json')
  expect(await readStoreJson(storeFile)).toEqual({
    schema: 1,
    byUser: { usr_u1: { provider: 'provider-b', model: 'model-b' } },
  })

  const saveEntered = Promise.withResolvers<undefined>()
  const saveRelease = Promise.withResolvers<undefined>()
  const midWriteSpy = vi.spyOn(UserSelectionStore.prototype, 'write')
  midWriteSpy.mockImplementationOnce(async function (this: UserSelectionStore, userId, selection) {
    saveEntered.resolve(undefined)
    await saveRelease.promise
    midWriteSpy.mockRestore()
    return this.write(userId, selection)
  })
  onTestFinished(() => {
    saveRelease.resolve(undefined)
    midWriteSpy.mockRestore()
  })
  const midWriteSave = ctx.agentDefaultModel.saveSelection({ provider: 'provider-c', model: 'model-c' })
  await saveEntered.promise
  profile = undefined
  ctx.emit('enterprise-identity/signed-out', 'user')
  saveRelease.resolve(undefined)
  await midWriteSave
  expect(ctx.agentDefaultModel.currentSelection()).toBeUndefined()

  profile = makeProfile('usr_u1')
  ctx.emit('enterprise-identity/signed-in', profile)
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'provider-c', model: 'model-c' })

  const clearEntered = Promise.withResolvers<undefined>()
  const clearRelease = Promise.withResolvers<undefined>()
  const clearSpy = vi.spyOn(UserSelectionStore.prototype, 'clear')
  clearSpy.mockImplementationOnce(async function (this: UserSelectionStore, userId) {
    clearEntered.resolve(undefined)
    await clearRelease.promise
    clearSpy.mockRestore()
    return this.clear(userId)
  })
  onTestFinished(() => {
    clearRelease.resolve(undefined)
    clearSpy.mockRestore()
  })
  const midClear = ctx.agentDefaultModel.clearSelection()
  await clearEntered.promise
  profile = undefined
  ctx.emit('enterprise-identity/signed-out', 'user')
  clearRelease.resolve(undefined)
  await midClear

  profile = makeProfile('usr_u1')
  ctx.emit('enterprise-identity/signed-in', profile)
  expect(ctx.agentDefaultModel.currentSelection()).toBeUndefined()
})

it('recovers from corrupted or unreadable user stores and surfaces redacted save failures without blocking', async () => {
  const warnings: string[] = []
  const logger: UserSelectionLogger = { warn: (message) => { warnings.push(message) } }
  const store = new UserSelectionStore(logger)
  const storeDir = join(testDshHome, 'user-state')
  const storeFile = join(storeDir, 'model-selections.json')

  await expect(store.write('', { provider: 'p', model: 'm' })).rejects.toThrow('userId must not be empty')
  await expect(store.clear('')).resolves.toBeUndefined()
  expect(await store.readAll()).toEqual(new Map())
  expect(warnings).toEqual([])

  await mkdir(storeDir, { recursive: true })
  await writeFile(storeFile, 'not-json{', 'utf8')
  expect(await store.readAll()).toEqual(new Map())
  expect(warnings.at(-1)).toBe('model.selection.store_corrupted file=$DSH_HOME/user-state/model-selections.json code=INVALID_JSON')

  const invalidPayloads = [
    '[]',
    '123',
    '{"schema":2,"byUser":{}}',
    '{"schema":1,"byUser":[]}',
    '{"schema":1,"byUser":{"":{"provider":"p","model":"m"}}}',
    '{"schema":1,"byUser":{"u1":null}}',
    '{"schema":1,"byUser":{"u1":{"provider":"","model":"m"}}}',
    '{"schema":1,"byUser":{"u1":{"provider":"p","model":123}}}',
    '{"schema":1,"byUser":{"u1":{"provider":"p","model":"m","reasoningEffort":""}}}',
    '{"schema":1,"byUser":{"u1":{"provider":"p","model":"m","reasoningEffort":9}}}',
  ]
  for (const payload of invalidPayloads) {
    await writeFile(storeFile, payload, 'utf8')
    expect(await store.readAll()).toEqual(new Map())
    expect(warnings.at(-1)).toBe('model.selection.store_corrupted file=$DSH_HOME/user-state/model-selections.json code=INVALID_FORMAT')
  }

  await rm(storeFile, { force: true })
  await mkdir(storeFile)
  expect(await store.readAll()).toEqual(new Map())
  expect(warnings.at(-1)).toContain('model.selection.store_corrupted file=$DSH_HOME/user-state/model-selections.json code=')
  expect(warnings.every(line => !line.includes(testDshHome))).toBe(true)
  await rm(storeFile, { recursive: true, force: true })

  await store.write('usr_u1', { provider: 'p1', model: 'm1' })
  await store.write('usr_u1', { provider: 'p1', model: 'm1' })
  await store.clear('usr_missing')
  await store.clear('usr_u1')
  expect(await store.readAll()).toEqual(new Map())

  const silentStore = new UserSelectionStore()
  await writeFile(storeFile, 'not-json{', 'utf8')
  expect(await silentStore.readAll()).toEqual(new Map())

  await rm(storeDir, { recursive: true, force: true })
  await writeFile(storeDir, 'blocker', 'utf8')

  let caught: unknown
  try {
    await store.write('usr_secret_123', { provider: 'p1', model: 'm1' })
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(UserSelectionSaveError)
  if (!(caught instanceof UserSelectionSaveError)) throw new Error('expected UserSelectionSaveError')
  expect(warnings.at(-1)).toBe(
    `model.selection.save_failed user=${caught.userDigest} provider=p1 model=m1 code=${caught.code}`,
  )
  expect(warnings.every(line => !line.includes('usr_secret_123') && !line.includes(testDshHome))).toBe(true)
  await expect(silentStore.write('usr_u1', { provider: 'p1', model: 'm1' })).rejects.toBeInstanceOf(UserSelectionSaveError)

  const profile = makeProfile('usr_u1')
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  provideEnterpriseIdentity(ctx, () => profile)
  await ctx.plugin(DefaultModel, {})
  await expect(ctx.agentDefaultModel.saveSelection({ provider: 'p1', model: 'm1' })).rejects.toBeInstanceOf(UserSelectionSaveError)
  expect(ctx.agentDefaultModel.currentSelection()).toBeUndefined()

  await rm(storeDir, { force: true })
  await ctx.agentDefaultModel.saveSelection({ provider: 'p2', model: 'm2' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'p2', model: 'm2' })

  const thrownValues: unknown[] = [
    'string-failure',
    new Error('plain-failure'),
    Object.assign(new Error('numeric-code'), { code: 42 }),
    Object.assign(new Error('empty-code'), { code: '' }),
  ]
  try {
    vi.resetModules()
    vi.doMock('@deepseek-ai/dsh-atomic-write', () => ({
      writeFileAtomic: async () => { throw thrownValues.shift() },
    }))
    const isolated = await import('../src/user-store.ts')
    const isolatedStore = new isolated.UserSelectionStore(logger)
    for (let index = 0; index < 4; index += 1) {
      await expect(isolatedStore.write('usr_err', { provider: 'p', model: `m${index}` })).rejects.toMatchObject({
        name: 'UserSelectionSaveError',
        code: 'WRITE_FAILED',
      })
    }
  } finally {
    vi.doUnmock('@deepseek-ai/dsh-atomic-write')
    vi.resetModules()
  }
})
