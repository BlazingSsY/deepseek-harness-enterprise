/**
 * The `permissions` projection unit and the `/permission` command: mounting
 * the permission service beside the projection registry serves only the
 * effective current value folded from permission events over the composition
 * defaults; the process-level Remote catalog owns selectable options;
 * the command child registers `/permission` whose handler switches
 * through `permission.set` (bare invocation reports, unknown names error).
 * The service requires the projection registry, omits the command without its
 * registry, and removes the projection key on unload (HMR safety).
 */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createUnpublishedSession, MemorySessionDataService, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import { AUTO_PRESET, CUSTOM_PRESET } from '@deepseek-ai/dsh-permission-presets'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { omitsGeneratedPage } from '../../../settings/settings/tests/live-config.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

async function harness(options: {
  withPermission?: boolean
  config?: NonNullable<Parameters<typeof PermissionPresetService.Config>[0]>
  ctx?: Context
} = {}): Promise<{ ctx: Context; session: Session }> {
  const ctx = options.ctx ?? new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(CommandRuntime)
  ctx.provide('shell', {
    sandboxMode: 'workspace-write',
    resolve() { throw new Error('permission tests do not execute bash') },
    run() { throw new Error('permission tests do not execute bash') },
    start() { throw new Error('permission tests do not execute bash') },
  })
  ctx.provide('sandboxPolicy', {
    defaultMode: 'workspace-write',
    allowedModes: () => ['read-only', 'workspace-write', 'danger-full-access'],
  })
  await ctx.plugin(ApprovalService)
  if (options.withPermission !== false) await ctx.plugin(PermissionPresetService, options.config ?? {})
  const { agent } = await ctx.agents.create({ sessionId: brandString<SessionId>('perm-projected') })
  return { ctx, session: agent.session }
}

/** Mint a scoped agent over a live session (the command executor's addressing shape). */
async function agentFor(ctx: Context, session: Session) {
  const inject = vi.fn<Agent['inject']>()
  const agent = { id: session.id, session, inject } as unknown as Agent
  await ctx.plugin(Object.assign((inner: Context) => { createScope(inner, agent) }, { inject: ['commands'] }))
  return { agent, inject }
}

async function mountAuto(ctx: Context) {
  return ctx.plugin(Object.assign((pluginCtx: Context) => {
    pluginCtx.permissionPresets.registerAuto(() => {})
  }, { inject: ['permissionPresets'] }))
}

describe('permissions projection unit', () => {
  it('serves only the pinned new-session current value', async () => {
    const { ctx, session } = await harness()
    const value = ctx.sessionProjections.getProjections(session).values.permissions
    expect(value).toEqual({ currentValue: 'workspace-write' })
    expect(value).not.toHaveProperty('options')
  })

  it('folds the knob events and notifies the change feed per knob append', async () => {
    const { ctx, session } = await harness()
    const changes: { key: string; value: unknown; seq: number }[] = []
    ctx.sessionProjections.onChanged((_session, key, value, seq) => {
      changes.push({ key, value, seq })
    })
    ctx.permissionPresets.set(session, 'danger-full-access')
    const permissionChanges = changes.filter(change => change.key === 'permissions')
    expect(permissionChanges).toHaveLength(3)
    expect(permissionChanges.at(-1)).toMatchObject({ key: 'permissions', value: { currentValue: 'danger-full-access' } })
    session.append('turn/start', { turn: 1 })
    expect(changes.filter(change => change.key === 'permissions')).toEqual(permissionChanges)
  })

  it('projects custom as a current value when the knobs match no preset', async () => {
    const { ctx, session } = await harness()
    session.append('sandbox/mode', { mode: 'read-only' })
    const value = ctx.sessionProjections.getProjections(session).values.permissions
    expect(value).toEqual({ currentValue: 'custom' })
  })

  it('publishes Auto only through the process catalog and never changes Session seq or projection', async () => {
    const { ctx, session } = await harness()
    const beforeSeq = session.seq
    const beforeProjection = ctx.sessionProjections.getProjections(session)
    const notifications: number[] = []
    ctx.on('permission-presets/catalog-changed', () => { notifications.push(notifications.length + 1) })

    expect(ctx.permissionPresets.catalog().options.map(option => option.value))
      .toEqual(['workspace-write', 'danger-full-access'])
    const fiber = await mountAuto(ctx)
    expect(ctx.permissionPresets.catalog().options.map(option => option.value))
      .toEqual(['workspace-write', 'danger-full-access', AUTO_PRESET])
    expect(session.seq).toBe(beforeSeq)
    expect(ctx.sessionProjections.getProjections(session)).toEqual(beforeProjection)

    await fiber.dispose()
    expect(ctx.permissionPresets.catalog().options.map(option => option.value))
      .toEqual(['workspace-write', 'danger-full-access'])
    expect(session.seq).toBe(beforeSeq)
    expect(ctx.sessionProjections.getProjections(session)).toEqual(beforeProjection)

    const reinstalled = await mountAuto(ctx)
    expect(ctx.permissionPresets.catalog().options.map(option => option.value))
      .toEqual(['workspace-write', 'danger-full-access', AUTO_PRESET])
    expect(notifications).toEqual([1, 2, 3])
    await reinstalled.dispose()
    expect(notifications).toEqual([1, 2, 3, 4])
  })

  it('contains synchronous and asynchronous catalog notification failures', async () => {
    const { ctx } = await harness()
    const warned = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    ctx.on('permission-presets/catalog-changed', () => { throw new Error('sync observer failed') })
    ctx.on('permission-presets/catalog-changed', () => { throw 'sync non-error failed' })
    // oxlint-disable-next-line typescript/no-misused-promises -- the runtime intentionally contains thenable listeners.
    ctx.on('permission-presets/catalog-changed', () => Promise.reject(new Error('async observer failed')))
    // oxlint-disable-next-line typescript/no-misused-promises -- the runtime intentionally contains thenable listeners.
    ctx.on('permission-presets/catalog-changed', async () => { throw 'async non-error failed' })

    const fiber = await mountAuto(ctx)
    await vi.waitFor(() => { expect(warned).toHaveBeenCalledTimes(4) })
    expect(warned).toHaveBeenCalledWith('permission: catalog-changed listener failed: sync non-error failed')
    expect(warned).toHaveBeenCalledWith('permission: catalog-changed listener failed: async non-error failed')
    expect(ctx.permissionPresets.names).toContain(AUTO_PRESET)
    await fiber.dispose()
  })

  it('has no permissions key without the service, and drops it on unload (HMR safety)', async () => {
    const { ctx, session } = await harness({ withPermission: false })
    expect('permissions' in ctx.sessionProjections.getProjections(session).values).toBe(false)
    const fiber = await ctx.plugin(PermissionPresetService, {})
    expect(ctx.sessionProjections.getProjections(session).values.permissions)
      .toMatchObject({ currentValue: 'workspace-write' })
    await fiber.dispose()
    expect('permissions' in ctx.sessionProjections.getProjections(session).values).toBe(false)
  })
})

describe('/permission command', () => {
  it('lists and switches a contributed current-session preset', async () => {
    const { ctx, session } = await harness()
    await mountAuto(ctx)
    const { agent } = await agentFor(ctx, session)
    const listed = await ctx.commands.execute(agent, '/permission', [], new AbortController().signal)
    expect(listed?.result).toEqual({
      kind: 'success',
      text: 'current preset workspace-write (available: workspace-write, danger-full-access, auto)',
    })
    const switched = await ctx.commands.execute(agent, '/permission auto', [], new AbortController().signal)
    expect(switched?.result).toEqual({ kind: 'success', text: 'preset auto' })
    expect(ctx.permissionPresets.current(session)).toBe(AUTO_PRESET)
  })

  it('switches through permission.set and logs the lifecycle pair', async () => {
    const { ctx, session } = await harness()
    const { agent, inject } = await agentFor(ctx, session)
    const execution = await ctx.commands.execute(agent, '/permission danger-full-access', [], new AbortController().signal)
    expect(execution?.result).toEqual({ kind: 'success', text: 'preset danger-full-access' })
    expect(ctx.permissionPresets.current(session)).toBe('danger-full-access')
    expect(inject.mock.calls[0]?.[0]).toMatchObject({
      content: [{
        type: 'text',
        text: 'The user changed the approval policy from "ask the user for approval" to "never ask the user for approval".',
      }],
    })
    const run = session.snapshotEvents().find(event => event.type === 'command/run')
    expect(run?.data).toMatchObject({ name: 'permission', args: ' danger-full-access' })
  })

  it('reports the current preset and the table on bare invocation', async () => {
    const { ctx, session } = await harness()
    const { agent } = await agentFor(ctx, session)
    const execution = await ctx.commands.execute(agent, '/permission', [], new AbortController().signal)
    expect(execution?.result).toEqual({
      kind: 'success',
      text: 'current preset workspace-write (available: workspace-write, danger-full-access)',
    })
    expect(session.snapshotEvents().filter(event => event.type === 'permission/preset')).toHaveLength(1)
  })

  it('rejects an unknown preset without touching the log', async () => {
    const { ctx, session } = await harness()
    const { agent } = await agentFor(ctx, session)
    const before = session.snapshotEvents().filter(event =>
      event.type !== 'command/run' && event.type !== 'command/done')
    const execution = await ctx.commands.execute(agent, '/permission yolo', [], new AbortController().signal)
    // The error text carries the same no-self-labelling rule as the success
    // texts: `permission · unknown preset "yolo" (…)`, not `unknown permission
    // preset`, which the row's own title already says.
    expect(execution?.result).toEqual({
      kind: 'error',
      text: 'unknown preset "yolo" (available: workspace-write, danger-full-access)',
    })
    expect(session.snapshotEvents().filter(event =>
      event.type !== 'command/run' && event.type !== 'command/done')).toEqual(before)
  })

  it('surfaces a listener veto during the switch with its own message', async () => {
    const { ctx, session } = await harness()
    const { agent } = await agentFor(ctx, session)
    ctx.on('internal/dispatch', (_mode, name, args) => {
      if (name !== 'session/event') return
      if ((args[1] as { type?: string }).type === 'sandbox/mode') throw new Error('close the persistent terminal first')
    })
    const execution = await ctx.commands.execute(agent, '/permission danger-full-access', [], new AbortController().signal)
    expect(execution?.result).toEqual({ kind: 'error', text: 'close the persistent terminal first' })
  })

  it('keeps selecting the active default preset idempotent across repeated selections (T4)', async () => {
    const { ctx, session } = await harness()
    expect(ctx.permissionPresets.current(session)).toBe('workspace-write')
    ctx.permissionPresets.set(session, 'workspace-write')
    ctx.permissionPresets.set(session, 'workspace-write')
    expect(session.snapshotEvents().filter(event => event.type === 'permission/preset')).toHaveLength(1)
    expect(ctx.approval.overrideOf(session)).toBe('ask')
  })

  it('rejects /permission danger-full-access repeatedly without changing preset or appending events (T12, T14)', async () => {
    const { ctx, session } = await harness({
      config: {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
        },
      },
    })
    const { agent } = await agentFor(ctx, session)
    const warnings: string[] = []
    const warnSpy = vi.spyOn(ctx.logger, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    })
    try {
      const before = session.snapshotEvents().filter(event =>
        event.type !== 'command/run' && event.type !== 'command/done')
      for (let i = 0; i < 2; i++) {
        const execution = await ctx.commands.execute(agent, '/permission danger-full-access', [], new AbortController().signal)
        expect(execution?.result).toEqual({
          kind: 'error',
          text: 'unknown preset "danger-full-access" (available: read-only, workspace-write)',
        })
      }
      expect(ctx.permissionPresets.current(session)).toBe('workspace-write')
      expect(session.snapshotEvents().filter(event =>
        event.type !== 'command/run' && event.type !== 'command/done')).toEqual(before)
      expect(warnings.filter(msg => msg.includes('permission.preset.rejected') && msg.includes('source=command'))).toHaveLength(2)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('maps legacy v4 danger-full-access session logs to custom without mutating history (R100)', async () => {
    const { ctx } = await harness({
      config: {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
        },
      },
    })
    const legacyCtx = new Context()
    await legacyCtx.plugin(MemorySessionDataService)
    onTestFinished(() => legacyCtx.fiber.dispose())
    const legacySource = await createUnpublishedSession(legacyCtx, { id: brandString<SessionId>('legacy-v4-source') })
    legacySource.append('permission/preset', { preset: 'danger-full-access' })
    legacySource.append('sandbox/mode', { mode: 'danger-full-access' })
    legacySource.append('approval/policy', { policy: 'never' })
    const { agent } = await ctx.agents.create({
      sessionId: brandString<SessionId>('legacy-v4-restored'),
      seed: legacySource.snapshotEvents(),
    })
    expect(ctx.permissionPresets.current(agent.session)).toBe(CUSTOM_PRESET)
    expect(agent.session.snapshotEvents().at(-1)?.type).toBe('session/end-seed')
  })
})

it('keeps its own instance off the generated Settings pages', () => omitsGeneratedPage(async (ctx) => {
  await harness({ ctx, withPermission: false })
  return ctx.plugin(PermissionPresetService, {})
}))
