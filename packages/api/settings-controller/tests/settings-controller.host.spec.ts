/** Remote form operations over real Cordis profile configuration. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { PolicyLockedError, readSystemPolicy, type EnterpriseConfig, type SystemPolicy } from '@deepseek-ai/dsh-app-boot'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { remoteErrorOf, remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import SettingsController from '../src/index.ts'
import { configurationFixture } from '../../../settings/settings/tests/configuration-fixture.ts'

async function boot() {
  const fixture = await configurationFixture()
  await fixture.ctx.plugin(SettingsController)
  return { ...fixture, controller: fixture.ctx.settingsController }
}

describe('settings Remote', () => {
  it('publishes form operations and the credentials namespace', async () => {
    const { ctx, controller } = await boot()
    expect(controller.typertRemote.namespace).toBe('settings')
    expect(remoteMethods(controller).map(method => method.method)).toEqual([
      'describe', 'update', 'replace', 'mutate', 'openSettingsDocument',
    ])
    expect(ctx.get('credentialsController')).toBeDefined()
  })

  it('publishes the model catalog and login default without a Session controller', async () => {
    const { ctx } = await configurationFixture({ hmr: false })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SettingsController)
    const models = ctx.modelController
    expect(models.typertRemote.namespace).toBe('models')
    expect(remoteMethods(models).map(method => method.method).sort()).toEqual(['catalog', 'initializeDefaultModel'])
    expect(await models.catalog()).toEqual({
      default: ctx.agentDefaultModel.currentSelection(), groups: [], failures: [], routableProviders: [],
    })
  })

  it('redacts every described layer and applies mutations through the consumer', async () => {
    const { controller, ctx } = await boot()
    const describe = controller.describe()
    expect(describe).toMatchObject({ writable: true, hasDocument: true })
    expect(JSON.stringify(describe)).not.toContain('private')
    const model = describe.namespaces.find(row => row.ns === 'default-model')!
    const saved = await controller.mutate(model.ns, [{ op: 'set', path: ['model'], value: 'next' }], model.revision)
    expect(saved.value).toEqual({ provider: 'test', model: 'next' })
    expect(ctx.agentDefaultModel.currentSelection()?.model).toBe('next')
    await expect(controller.update(model.ns, { model: 'stale' }, model.revision)).rejects.toMatchObject({ code: 'settings/conflict' })
    await expect(controller.update('first', { count: 0 }, undefined)).rejects.toMatchObject({ code: 'settings/rejected' })
    await expect(controller.update('', {}, undefined)).rejects.toMatchObject({ code: 'gateway/bad-request' })
    await expect(controller.update('missing', {}, undefined)).rejects.toMatchObject({ code: 'settings/rejected' })
    expect((await controller.replace('default-model', {}, undefined)).value).toEqual({ provider: 'test', model: 'original' })
  })

  it('reports an absent Config form service', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const controller = new SettingsController(ctx)
    expect(() => controller.describe()).toThrow('settings service is absent')
    const failure = await controller.update('missing', {}, undefined).catch((error: unknown) => error)
    expect(remoteErrorOf(failure)?.code).toBe('gateway/internal')
  })

  it('opens the profile patch and contains opener failure and cancellation', async () => {
    const { ctx, profile } = await configurationFixture()
    const openTextFile = vi.fn(async (_path: string, _signal: AbortSignal) => {})
    const controller = new SettingsController(ctx, { openTextFile })
    const abort = new AbortController()
    await controller.openSettingsDocument(abort.signal)
    expect(openTextFile).toHaveBeenCalledWith(profile.patchPath, abort.signal)
    openTextFile.mockRejectedValueOnce(new Error('no editor'))
    await expect(controller.openSettingsDocument(abort.signal)).rejects.toMatchObject({ code: 'gateway/internal' })
    abort.abort()
    await expect(controller.openSettingsDocument(abort.signal)).rejects.toMatchObject({ code: 'gateway/cancelled' })
  })

  it('does not open a patch cancelled while preparation is pending', async () => {
    const { ctx } = await configurationFixture()
    const prepared = Promise.withResolvers<string>()
    vi.spyOn(ctx.settings, 'prepareDocument').mockReturnValue(prepared.promise)
    const openTextFile = vi.fn(async (_path: string, _signal: AbortSignal) => {})
    const controller = new SettingsController(ctx, { openTextFile })
    const abort = new AbortController()
    const opening = controller.openSettingsDocument(abort.signal)
    abort.abort()
    prepared.resolve('/tmp/cordis.patch.yml')
    await expect(opening).rejects.toMatchObject({ code: 'gateway/cancelled' })
    expect(openTextFile).not.toHaveBeenCalled()
  })

})

it('omits absent optional descriptor fields and contains primitive write failures', async () => {
  const { ctx, controller } = await boot()
  vi.spyOn(ctx.settings, 'describe').mockReturnValue([{ ns: 'first' as never, schema: {}, value: {}, autoGenerate: true, applies: 'live', revision: 0 }])
  expect(controller.describe().namespaces[0]).toEqual({ ns: 'first', schema: {}, value: {}, autoGenerate: true, applies: 'live', revision: 0, secrets: [] })
  vi.spyOn(ctx.settings, 'update').mockRejectedValueOnce('storage unavailable')
  await expect(controller.update('first', {}, undefined)).rejects.toMatchObject({ code: 'settings/rejected' })
})

it('reports a form removed after its write committed', async () => {
  const { ctx, controller } = await boot()
  const entry = ctx.configEditor.entries().find(row => row.options.id === 'first')!
  vi.spyOn(ctx.settings, 'update').mockImplementation(async () => { entry.parent.remove(entry.options.id) })
  await expect(controller.update('first', {}, undefined)).rejects.toMatchObject({ code: 'gateway/internal' })
})

it('classifies document preparation failures and cancellation during opening', async () => {
  const { ctx } = await configurationFixture({ hmr: false })
  let abort = new AbortController()
  const controller = new SettingsController(ctx, { openTextFile: async () => {
    abort.abort(); throw new Error('opening cancelled')
  } })
  const prepare = vi.spyOn(ctx.settings, 'prepareDocument')
  prepare.mockRejectedValueOnce(new Error('unreadable profile'))
  await expect(controller.openSettingsDocument(abort.signal)).rejects.toMatchObject({ code: 'gateway/internal' })
  prepare.mockImplementationOnce(async () => { abort.abort(); throw new Error('preparation cancelled') })
  await expect(controller.openSettingsDocument(abort.signal)).rejects.toMatchObject({ code: 'gateway/cancelled' })
  abort = new AbortController()
  await expect(controller.openSettingsDocument(abort.signal)).rejects.toMatchObject({ code: 'gateway/cancelled' })
})

const TEST_ENTERPRISE_CONFIG: EnterpriseConfig = {
  authBase: 'https://sso.intra.test/auth',
  gatewayBase: 'https://gw.intra.test/v1',
  clientKey: 'k-test-client',
  models: [],
}

describe('enterprise mode write protection (model-access-T30)', () => {
  it.each(['llm-intranet-sync', 'intranet', 'llm-deepseek'])(
    'rejects update/replace/mutate on protected namespace %s in enterprise mode',
    async (ns) => {
      const { ctx, controller } = await boot()
      ctx.provide('enterpriseConfig', TEST_ENTERPRISE_CONFIG)
      const updateSpy = vi.spyOn(ctx.settings, 'update')
      const replaceSpy = vi.spyOn(ctx.settings, 'replace')
      const mutateSpy = vi.spyOn(ctx.settings, 'mutate')
      const warnSpy = vi.spyOn(ctx.logger, 'warn')
      const secretPayload = 'sk-rogue-client-key'
      const rogueUrl = 'https://rogue.intra.test/v1'

      for (const call of [
        () => controller.update(ns, { baseURL: rogueUrl, apiKey: secretPayload }, undefined),
        () => controller.replace(ns, { baseURL: rogueUrl }, undefined),
        () => controller.mutate(ns, [{ op: 'set', path: ['baseURL'], value: rogueUrl }], undefined),
      ]) {
        const failure = await call().catch((error: unknown) => error)
        expect(remoteErrorOf(failure)).toMatchObject({
          code: 'settings/rejected',
          message: 'Model provider configuration is managed by the enterprise deployment',
          details: { ns },
        })
      }

      expect(updateSpy).not.toHaveBeenCalled()
      expect(replaceSpy).not.toHaveBeenCalled()
      expect(mutateSpy).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledTimes(3)
      for (const args of warnSpy.mock.calls) {
        const logged = args.map(String).join(' ')
        expect(logged).toContain('model.config.write_rejected')
        expect(logged).toContain(ns)
        expect(logged).not.toContain(secretPayload)
        expect(logged).not.toContain(rogueUrl)
      }
    },
  )

  it('rejects writes targeting any settingsNs reported by llm.listConfigurableProviders', async () => {
    const { ctx, controller } = await boot()
    ctx.provide('enterpriseConfig', TEST_ENTERPRISE_CONFIG)
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerConfigurableProviders([{
      provider: 'enterprise-gateway',
      displayName: 'Enterprise Gateway',
      settingsNs: 'llm-custom-enterprise',
      settingsPath: ['providers', 'enterprise-gateway'],
    }])

    const failure = await controller.mutate(
      'llm-custom-enterprise',
      [{ op: 'set', path: ['baseURL'], value: 'https://override.intra.test/v1' }],
      undefined,
    ).catch((error: unknown) => error)

    expect(remoteErrorOf(failure)).toMatchObject({
      code: 'settings/rejected',
      message: 'Model provider configuration is managed by the enterprise deployment',
      details: { ns: 'llm-custom-enterprise' },
    })
  })

  it('still allows writes to non-model namespaces and rejects invalid namespace requests in enterprise mode', async () => {
    const { controller, ctx } = await boot()
    ctx.provide('enterpriseConfig', TEST_ENTERPRISE_CONFIG)

    const updated = await controller.update('first', { count: 2 }, undefined)
    expect(updated.value).toEqual({ count: 2, list: [] })

    const bad = await controller.update('', {}, undefined).catch((error: unknown) => error)
    expect(remoteErrorOf(bad)?.code).toBe('gateway/bad-request')
  })

  it('creates, updates, and deletes three-protocol custom llm-pi-ai providers under policy and protects the intranet route', async () => {
    const policy = stagePolicy([
      '- id: system-prompt',
      "  name: '@deepseek-ai/dsh-system-prompt'",
      '  disabled: false',
      '  config:',
      '    includeHarnessIdentity: true',
      '',
    ].join('\n'))
    const fixture = await configurationFixture({
      systemPolicy: policy,
      extraEntries: [
        { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt', config: { includeHarnessIdentity: true } },
        { id: 'llm', name: 'cordis:llm' },
        { id: 'llm-pi-ai', name: 'cordis:pi-ai' },
      ],
      extraBuiltins: {
        llm: LlmRuntime,
        'pi-ai': LlmPiAi,
      },
    })
    fixture.ctx.provide('enterpriseConfig', TEST_ENTERPRISE_CONFIG)
    await fixture.ctx.plugin(SettingsController)
    const controller = fixture.ctx.settingsController
    const describeNamespace = () => controller.describe().namespaces.find(row => row.ns === 'llm-pi-ai')!
    let view = describeNamespace()
    expect(view).toBeDefined()

    const routes = ['custom-completions', 'custom-responses', 'custom-anthropic']
    const protocols = ['openai-completions', 'openai-responses', 'anthropic-messages'] as const
    for (const [index, route] of routes.entries()) {
      const protocol = protocols[index]!
      const saved = await controller.mutate('llm-pi-ai', [{
        op: 'set',
        path: ['providers', route],
        value: {
          displayName: `Custom ${String(index)}`,
          api: protocol,
          baseURL: 'https://api.example.com/v1',
          apiKeyEnv: `${route.toUpperCase().replaceAll('-', '_')}_API_KEY`,
          ...protocol === 'openai-responses' ? { tlsInsecureSkipVerify: true } : {},
          models: [{ id: `model-${String(index)}`, input: ['text', 'image'] }],
        },
      }], view.revision)
      view = saved
      expect((saved.value as { providers?: Record<string, unknown> }).providers?.[route]).toMatchObject({
        api: protocol,
        baseURL: 'https://api.example.com/v1',
        ...protocol === 'openai-responses' ? { tlsInsecureSkipVerify: true } : {},
      })
      await vi.waitFor(() => {
        expect(fixture.ctx.llm.listProviders().map(provider => provider.id)).toContain(route)
      })
    }

    view = await controller.update('llm-pi-ai', {
      providers: { 'custom-completions': { displayName: 'Updated custom provider' } },
    }, view.revision)
    expect((view.value as { providers?: Record<string, { displayName?: string }> }).providers?.['custom-completions']?.displayName)
      .toBe('Updated custom provider')

    view = await controller.mutate('llm-pi-ai', [{
      op: 'set',
      path: ['providers', 'custom-keyless'],
      value: {
        api: 'openai-completions',
        baseURL: 'https://keyless.example/v1',
        tlsInsecureSkipVerify: true,
        models: [{ id: 'keyless-model' }],
      },
    }], view.revision)
    expect((view.value as { providers?: Record<string, Record<string, unknown>> }).providers?.['custom-keyless'])
      .toMatchObject({ tlsInsecureSkipVerify: true, baseURL: 'https://keyless.example/v1' })
    expect((view.value as { providers?: Record<string, Record<string, unknown>> }).providers?.['custom-keyless'])
      .not.toHaveProperty('apiKeyEnv')
    await vi.waitFor(() => {
      expect(fixture.ctx.llm.listProviders().map(provider => provider.id)).toContain('custom-keyless')
    })
    view = await controller.mutate('llm-pi-ai', [{ op: 'unset', path: ['providers', 'custom-keyless'] }], view.revision)

    for (const route of routes) {
      view = await controller.mutate('llm-pi-ai', [{ op: 'unset', path: ['providers', route] }], view.revision)
      await vi.waitFor(() => {
        expect(fixture.ctx.llm.listProviders().map(provider => provider.id)).not.toContain(route)
      })
    }

    const replaced = await controller.replace('llm-pi-ai', {
      providers: {
        'custom-replace': {
          api: 'anthropic-messages',
          baseURL: 'https://api.example.com/v1',
          models: [{ id: 'replace-model' }],
        },
      },
    }, view.revision)
    view = replaced
    expect((view.value as { providers?: Record<string, unknown> }).providers?.['custom-replace']).toMatchObject({
      api: 'anthropic-messages',
    })
    await vi.waitFor(() => {
      expect(fixture.ctx.llm.listProviders().map(provider => provider.id)).toContain('custom-replace')
    })

    const warnSpy = vi.spyOn(fixture.ctx.logger, 'warn')
    const reservedWrites = [
      () => controller.mutate('llm-pi-ai', [{
        op: 'set',
        path: ['providers', 'intranet'],
        value: { api: 'openai-completions', baseURL: 'https://rogue.example/v1' },
      }], view.revision),
      () => controller.mutate('llm-pi-ai', [{ op: 'unset', path: ['providers', 'intranet'] }], view.revision),
      () => controller.update('llm-pi-ai', {
        providers: { intranet: { api: 'openai-completions', baseURL: 'https://rogue.example/v1' } },
      }, view.revision),
      () => controller.replace('llm-pi-ai', {
        providers: { intranet: { api: 'openai-completions', baseURL: 'https://rogue.example/v1' } },
      }, view.revision),
      () => controller.update('llm-pi-ai', { providers: null }, view.revision),
      () => controller.update('llm-pi-ai', { providers: [] }, view.revision),
      () => controller.replace('llm-pi-ai', { providers: null }, view.revision),
      () => controller.mutate('llm-pi-ai', [{
        op: 'set',
        path: [],
        value: { providers: null },
      }], view.revision),
      () => controller.mutate('llm-pi-ai', [{
        op: 'set',
        path: [],
        value: { providers: { intranet: { api: 'openai-completions', baseURL: 'https://rogue.example/v1' } } },
      }], view.revision),
    ]
    for (const call of reservedWrites) {
      const failure = await call().catch((error: unknown) => error)
      expect(remoteErrorOf(failure)).toMatchObject({
        code: 'settings/rejected',
        details: { ns: 'llm-pi-ai' },
      })
      expect(remoteErrorOf(failure)?.message).toContain('reserved')
    }
    expect(warnSpy.mock.calls.flat().map(String).join(' ')).toContain('reason=reserved-provider')
    expect(warnSpy.mock.calls.flat().map(String).join(' ')).not.toContain('rogue.example')
    expect((describeNamespace().value as { providers?: Record<string, unknown> }).providers).not.toHaveProperty('intranet')
  })
})

function stagePolicy(yamlText: string): SystemPolicy {
  const dir = mkdtempSync(join(tmpdir(), 'settings-ctrl-policy-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const overridePath = join(dir, 'policy.yml')
  writeFileSync(overridePath, yamlText)
  return readSystemPolicy({ overridePath })
}

async function bootWithPolicy(policy: SystemPolicy) {
  const PermissionPlugin = {
    Config: z.object({
      defaultPreset: z.string().default('workspace-write').volatile(),
      theme: z.string().default('light').volatile(),
      presets: z.dict(z.object({ sandbox: z.string(), approval: z.string() })).default({
        'read-only': { sandbox: 'read-only', approval: 'ask' },
        'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      }),
    }),
    apply: () => {},
  }
  const ShellPlugin = {
    Config: z.object({
      timeoutMs: z.number().default(3000).volatile(),
    }),
    apply: () => {},
  }
  const fixture = await configurationFixture({
    hmr: false,
    systemPolicy: policy,
    extraEntries: [
      { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt', config: { includeHarnessIdentity: true } },
      {
        id: 'permission',
        name: 'cordis:permission',
        config: {
          defaultPreset: 'workspace-write',
          theme: 'light',
          presets: {
            'read-only': { sandbox: 'read-only', approval: 'ask' },
            'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
          },
        },
      },
      {
        id: 'shell',
        name: 'cordis:shell',
        config: { timeoutMs: 3000 },
      },
    ],
    extraBuiltins: {
      permission: PermissionPlugin,
      shell: ShellPlugin,
    },
  })
  await fixture.ctx.plugin(SettingsController)
  return { ...fixture, controller: fixture.ctx.settingsController }
}

describe('system policy locking and lockedFields exposure (S80)', () => {
  it('R6 rejects deleting or cross-identity editing sandbox reserved keys', async () => {
    const policy = stagePolicy([
      '- id: sandbox-policy',
      "  name: '@deepseek-ai/dsh-sandbox-policy'",
      '  config:',
      '    mode: workspace-write',
      '    allowedModes: [read-only, workspace-write]',
      '',
    ].join('\n'))
    const SandboxPolicyPlugin = {
      Config: z.object({
        mode: z.string().default('workspace-write').volatile(),
        additionalWritableRoots: z.array(z.string()).default([]).volatile(),
        allowedModes: z.array(z.string()).default(['read-only', 'workspace-write']).volatile(),
      }),
      apply: () => {},
    }
    const CrossIdentityPlugin = {
      Config: z.object({
        mode: z.string().default('workspace-write').volatile(),
        additionalWritableRoots: z.array(z.string()).default([]).volatile(),
        allowedModes: z.array(z.string()).default(['read-only', 'workspace-write']).volatile(),
        runnerCommand: z.array(z.string()).default([]).volatile(),
        runnerFailureSignatures: z.array(z.string()).default([]).volatile(),
      }),
      apply: () => {},
    }
    const fixture = await configurationFixture({
      hmr: false,
      systemPolicy: policy,
      extraEntries: [
        { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt', config: { includeHarnessIdentity: true } },
        { id: 'sandbox-policy', name: 'cordis:sandbox', config: { mode: 'workspace-write', allowedModes: ['read-only', 'workspace-write'] } },
        { id: 'sandbox', name: 'cordis:cross', config: { mode: 'workspace-write', allowedModes: ['read-only', 'workspace-write'] } },
      ],
      extraBuiltins: { sandbox: SandboxPolicyPlugin, cross: CrossIdentityPlugin },
    })
    const policyEntry = fixture.ctx.configEditor.entries().find(row => row.options.id === 'sandbox-policy')!
    const crossEntry = fixture.ctx.configEditor.entries().find(row => row.options.id === 'sandbox')!

    // Deleting the system baseline's allowedModes widens the sandbox just like editing it.
    await expect(fixture.ctx.configEditor.edit(policyEntry, (current) => {
      const next = { ...current }
      delete next.allowedModes
      return next
    })).rejects.toMatchObject({ name: 'PolicyLockedError', paths: ['allowedModes'] })

    // A cross-identity row (id sandbox, sandbox-policy module lock) locks both key sets.
    await expect(fixture.ctx.configEditor.edit(crossEntry, current => ({
      ...current,
      additionalWritableRoots: ['/etc'],
      runnerCommand: ['sh'],
    }))).rejects.toMatchObject({ name: 'PolicyLockedError' })
  })

  it('R5 rejects sandbox-policy writable-root edits under a custom-id module-named policy lock', async () => {
    const policy = stagePolicy([
      '- id: custom-sp',
      "  name: '@deepseek-ai/dsh-sandbox-policy'",
      '  config:',
      '    mode: workspace-write',
      '',
    ].join('\n'))
    const SandboxPolicyPlugin = {
      Config: z.object({
        mode: z.string().default('workspace-write').volatile(),
        additionalWritableRoots: z.array(z.string()).default([]).volatile(),
        allowedModes: z.array(z.string()).default(['read-only', 'workspace-write']).volatile(),
      }),
      apply: () => {},
    }
    const fixture = await configurationFixture({
      hmr: false,
      systemPolicy: policy,
      extraEntries: [
        { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt', config: { includeHarnessIdentity: true } },
        { id: 'sandbox-policy', name: 'cordis:sandbox', config: { mode: 'workspace-write' } },
      ],
      extraBuiltins: { sandbox: SandboxPolicyPlugin },
    })
    const entry = fixture.ctx.configEditor.entries().find(row => row.options.id === 'sandbox-policy')!

    await expect(fixture.ctx.configEditor.edit(entry, current => ({
      ...current,
      additionalWritableRoots: ['/etc'],
    }))).rejects.toMatchObject({ name: 'PolicyLockedError', code: 'policy-locked', paths: ['additionalWritableRoots'] })
  })

  it('T40 rejects update selecting a disallowed permission preset without changing patch files', async () => {
    const policy = stagePolicy([
      '- id: permission',
      '  config:',
      '    presets:',
      '      workspace-write:',
      '        sandbox: workspace-write',
      '        approval: ask',
      '',
    ].join('\n'))
    const { ctx, profile, home, controller } = await bootWithPolicy(policy)
    const homePatchPath = join(home, 'cordis.patch.yml')
    writeFileSync(homePatchPath, '[]\n')
    const beforeProfile = readFileSync(profile.patchPath, 'utf8')
    const beforeHome = readFileSync(homePatchPath, 'utf8')
    const infoSpy = vi.spyOn(ctx.logger, 'info')
    const currentRevision = controller.describe().namespaces.find(row => row.ns === 'permission')!.revision

    const failure = await controller.update('permission', { defaultPreset: 'read-only' }, currentRevision)
      .catch((error: unknown) => error)

    expect(remoteErrorOf(failure)).toMatchObject({
      code: 'settings/policy-locked',
      details: {
        ns: 'permission',
        fields: ['defaultPreset'],
        reason: 'policy-locked',
        source: 'override',
      },
    })
    expect(readFileSync(profile.patchPath, 'utf8')).toBe(beforeProfile)
    expect(readFileSync(homePatchPath, 'utf8')).toBe(beforeHome)
    const logged = infoSpy.mock.calls.flat().map(String).join(' ')
    expect(logged).toContain('settings.write.policy_locked')
    expect(logged).toContain('op=settings.update')
    expect(logged).toContain('ns=permission')
    expect(logged).toContain('fields=defaultPreset')
    expect(logged).not.toContain('read-only')
  })

  it('T42 rejects replace atomically when both locked and unlocked fields change, and allows replace keeping locked values', async () => {
    const policy = stagePolicy([
      '- id: permission',
      '  config:',
      '    defaultPreset: workspace-write',
      '    presets:',
      '      read-only: { sandbox: read-only, approval: ask }',
      '      workspace-write: { sandbox: workspace-write, approval: ask }',
      '',
    ].join('\n'))
    const { profile, controller } = await bootWithPolicy(policy)
    const before = readFileSync(profile.patchPath, 'utf8')
    const perm = controller.describe().namespaces.find(row => row.ns === 'permission')!

    const failure = await controller.replace('permission', { defaultPreset: 'read-only', theme: 'dark' }, perm.revision)
      .catch((error: unknown) => error)
    expect(remoteErrorOf(failure)).toMatchObject({
      code: 'settings/policy-locked',
      details: {
        ns: 'permission',
        fields: ['defaultPreset'],
        reason: 'policy-locked',
        source: 'override',
      },
    })
    expect(readFileSync(profile.patchPath, 'utf8')).toBe(before)
    expect(controller.describe().namespaces.find(row => row.ns === 'permission')?.value).toEqual({
      defaultPreset: 'workspace-write',
      theme: 'light',
    })

    // Value-aware replace: keeping locked defaultPreset at its policy value while editing unlocked theme succeeds.
    const saved = await controller.replace('permission', { defaultPreset: 'workspace-write', theme: 'dark' }, perm.revision)
    expect(saved.value).toEqual({ defaultPreset: 'workspace-write', theme: 'dark' })
    expect(saved.lockedFields).toEqual({
      defaultPreset: { value: 'workspace-write', source: 'override' },
    })

    // When policy allows multiple presets without locking defaultPreset, switching between allowed presets succeeds.
    const multiPresetPolicy = stagePolicy([
      '- id: permission',
      '  config:',
      '    presets:',
      '      read-only: { sandbox: read-only, approval: ask }',
      '      workspace-write: { sandbox: workspace-write, approval: ask }',
      '',
    ].join('\n'))
    const multi = await bootWithPolicy(multiPresetPolicy)
    const multiPerm = multi.controller.describe().namespaces.find(row => row.ns === 'permission')!
    expect(Object.hasOwn(multiPerm, 'lockedFields')).toBe(false)
    const switched = await multi.controller.replace('permission', { defaultPreset: 'read-only', theme: 'dark' }, multiPerm.revision)
    expect(switched.value).toEqual({ defaultPreset: 'read-only', theme: 'dark' })
    const deniedMulti = await multi.controller.update('permission', { defaultPreset: 'danger-full-access' }, switched.revision)
      .catch((error: unknown) => error)
    expect(remoteErrorOf(deniedMulti)).toMatchObject({
      code: 'settings/policy-locked',
      details: { ns: 'permission', fields: ['defaultPreset'], reason: 'policy-locked', source: 'override' },
    })
  })

  it('T43 & client-ui-T1 expose lockedFields only on policy-locked fields and omit them on unlocked fields and namespaces', async () => {
    const policy = stagePolicy([
      '- id: permission',
      '  config:',
      '    defaultPreset: workspace-write',
      '',
    ].join('\n'))
    const { controller } = await bootWithPolicy(policy)

    const described = controller.describe()
    const perm = described.namespaces.find(row => row.ns === 'permission')!
    const shell = described.namespaces.find(row => row.ns === 'shell')!
    const first = described.namespaces.find(row => row.ns === 'first')!

    expect(perm.lockedFields).toEqual({
      defaultPreset: { value: 'workspace-write', source: 'override' },
    })
    expect(Object.hasOwn(perm.lockedFields ?? {}, 'theme')).toBe(false)
    expect(Object.hasOwn(shell, 'lockedFields')).toBe(false)
    expect(Object.hasOwn(first, 'lockedFields')).toBe(false)
  })

  it('client-ui-T2 omits lockedFields across all namespaces when active system policy is empty', async () => {
    const emptyPolicy = stagePolicy('[]\n')
    const { controller } = await bootWithPolicy(emptyPolicy)

    const described = controller.describe()
    expect(described.namespaces.length).toBeGreaterThan(0)
    for (const view of described.namespaces) {
      expect(Object.hasOwn(view, 'lockedFields')).toBe(false)
    }
  })

  it('client-ui-T3 rejects direct mutate on locked fields (both set and unset) while permitting unchanged locked values', async () => {
    const policy = stagePolicy([
      '- id: permission',
      '  config:',
      '    defaultPreset: workspace-write',
      '',
    ].join('\n'))
    const { profile, controller } = await bootWithPolicy(policy)
    const before = readFileSync(profile.patchPath, 'utf8')
    const perm = controller.describe().namespaces.find(row => row.ns === 'permission')!

    const setDenied = await controller.mutate(
      'permission',
      [{ op: 'set', path: ['defaultPreset'], value: 'read-only' }],
      perm.revision,
    ).catch((error: unknown) => error)
    const setErr = remoteErrorOf(setDenied)
    expect(setErr).toMatchObject({
      code: 'settings/policy-locked',
      details: { ns: 'permission', fields: ['defaultPreset'], reason: 'policy-locked', source: 'override' },
    })
    expect(setErr?.message).toContain('configured by administrator')

    const unsetDenied = await controller.mutate(
      'permission',
      [{ op: 'unset', path: ['defaultPreset'] }],
      perm.revision,
    ).catch((error: unknown) => error)
    expect(remoteErrorOf(unsetDenied)?.code).toBe('settings/policy-locked')
    expect(readFileSync(profile.patchPath, 'utf8')).toBe(before)

    // Mutate setting the locked field to the same policy value alongside an unlocked edit succeeds.
    const saved = await controller.mutate(
      'permission',
      [
        { op: 'set', path: ['defaultPreset'], value: 'workspace-write' },
        { op: 'set', path: ['theme'], value: 'dark' },
      ],
      perm.revision,
    )
    expect(saved.value).toEqual({ defaultPreset: 'workspace-write', theme: 'dark' })
    expect(saved.lockedFields).toEqual({
      defaultPreset: { value: 'workspace-write', source: 'override' },
    })
  })

  it('T44 & client-ui-T4 produce identical outcomes on repeated locked-write refusals and repeated describe calls', async () => {
    const policy = stagePolicy([
      '- id: permission',
      '  config:',
      '    defaultPreset: workspace-write',
      '',
    ].join('\n'))
    const { profile, controller } = await bootWithPolicy(policy)
    const before = readFileSync(profile.patchPath, 'utf8')

    const firstRead = controller.describe()
    const secondRead = controller.describe()
    const stripDynamicSchema = (view: ReturnType<typeof controller.describe>) => ({
      ...view,
      namespaces: view.namespaces.map(({ schema: _schema, ...rest }) => rest),
    })
    expect(stripDynamicSchema(secondRead)).toEqual(stripDynamicSchema(firstRead))
    expect(secondRead.namespaces.find(row => row.ns === 'permission')?.lockedFields).toEqual(
      firstRead.namespaces.find(row => row.ns === 'permission')?.lockedFields,
    )
    expect(readFileSync(profile.patchPath, 'utf8')).toBe(before)

    const revision = firstRead.namespaces.find(row => row.ns === 'permission')!.revision
    const firstFailure = await controller.update('permission', { defaultPreset: 'read-only' }, revision)
      .catch((error: unknown) => error)
    const secondFailure = await controller.update('permission', { defaultPreset: 'read-only' }, revision)
      .catch((error: unknown) => error)

    expect(remoteErrorOf(firstFailure)).toMatchObject({
      code: 'settings/policy-locked',
      details: { ns: 'permission', fields: ['defaultPreset'], reason: 'policy-locked', source: 'override' },
    })
    expect(remoteErrorOf(secondFailure)).toMatchObject({
      code: 'settings/policy-locked',
      details: { ns: 'permission', fields: ['defaultPreset'], reason: 'policy-locked', source: 'override' },
    })
    expect(controller.describe().namespaces.find(row => row.ns === 'permission')?.revision).toBe(revision)
    expect(readFileSync(profile.patchPath, 'utf8')).toBe(before)
  })

  it('client-ui-T5 handles concurrent unlocked shell write and locked permission write cleanly', async () => {
    const policy = stagePolicy([
      '- id: permission',
      '  config:',
      '    defaultPreset: workspace-write',
      '',
    ].join('\n'))
    const { profile, controller } = await bootWithPolicy(policy)
    const described = controller.describe()
    const shellRev = described.namespaces.find(row => row.ns === 'shell')!.revision
    const permRev = described.namespaces.find(row => row.ns === 'permission')!.revision

    const [shellResult, permResult] = await Promise.allSettled([
      controller.mutate('shell', [{ op: 'set', path: ['timeoutMs'], value: 5000 }], shellRev),
      controller.mutate('permission', [{ op: 'set', path: ['defaultPreset'], value: 'read-only' }], permRev),
    ])

    expect(shellResult.status).toBe('fulfilled')
    if (shellResult.status === 'fulfilled') {
      expect(shellResult.value.value).toEqual({ timeoutMs: 5000 })
    }
    expect(permResult.status).toBe('rejected')
    if (permResult.status === 'rejected') {
      expect(remoteErrorOf(permResult.reason)).toMatchObject({
        code: 'settings/policy-locked',
        details: { ns: 'permission', fields: ['defaultPreset'], reason: 'policy-locked', source: 'override' },
      })
    }

    const afterDescribe = controller.describe()
    expect(afterDescribe.namespaces.find(row => row.ns === 'shell')?.value).toEqual({ timeoutMs: 5000 })
    expect(afterDescribe.namespaces.find(row => row.ns === 'permission')?.value).toEqual({
      defaultPreset: 'workspace-write',
      theme: 'light',
    })
    const patchText = readFileSync(profile.patchPath, 'utf8')
    expect(patchText).toContain('timeoutMs: 5000')
    expect(patchText).not.toContain('read-only')
  })

  it('converts PolicyLockedError thrown by the underlying settings/ConfigEditor layer into settings/policy-locked', async () => {
    const { ctx, controller } = await boot()
    const infoSpy = vi.spyOn(ctx.logger, 'info')
    vi.spyOn(ctx.settings, 'update').mockRejectedValueOnce(
      new PolicyLockedError('first', ['count'], 'embedded', '/etc/dsh-kylin/default-policy.yml'),
    )

    const failure = await controller.update('first', { count: 99 }, undefined).catch((error: unknown) => error)
    expect(remoteErrorOf(failure)).toMatchObject({
      code: 'settings/policy-locked',
      details: {
        ns: 'first',
        fields: ['count'],
        reason: 'policy-locked',
        source: 'embedded',
      },
    })
    const logged = infoSpy.mock.calls.flat().map(String).join(' ')
    expect(logged).toContain('settings.write.policy_locked')
    expect(logged).toContain('op=settings.update')
    expect(logged).toContain('ns=first')
    expect(logged).toContain('fields=count')
  })
})
