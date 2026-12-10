import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import CommandRuntime from '../src/index.ts'
import { CommandDefinitionId } from '../src/brand.ts'
import { builtinCommandName, builtinCommandTokens, resolveCommand } from '../src/builtin.ts'
import type { CommandDescriptor } from '../src/types.ts'

const definitions = [
  ['goal', '@deepseek-ai/dsh-command-goal'],
  ['plan', '@deepseek-ai/dsh-plan-mode'],
  ['feedback', '@deepseek-ai/dsh-command-feedback'],
  ['compact', '@deepseek-ai/dsh-command-compact'],
  ['permission', '@deepseek-ai/dsh-permission-presets'],
  ['export', '@deepseek-ai/dsh-session-log-export'],
] as const

describe('builtin command resolution', () => {
  it.each(definitions)('follows the %s identity through canonical, Chinese and renamed input', (name, id) => {
    const descriptor: CommandDescriptor = {
      name: `renamed-${name}`, definitionId: CommandDefinitionId(id), description: 'Renamed command',
    }
    expect(builtinCommandName(descriptor)).toBe(name)
    for (const token of [builtinCommandTokens.en[name], builtinCommandTokens.zh[name], descriptor.name]) {
      expect(resolveCommand(token, [descriptor])).toBe(descriptor)
    }
  })

  it('retains exact-name priority without assigning builtin identity to the replacement', () => {
    const builtin: CommandDescriptor = {
      name: 'planning', definitionId: CommandDefinitionId('@deepseek-ai/dsh-plan-mode'), description: 'Plan',
    }
    const replacement: CommandDescriptor = {
      name: 'plan', definitionId: CommandDefinitionId('example/plan'), description: 'Other command',
    }
    expect(resolveCommand('plan', [builtin, replacement])).toBe(replacement)
    expect(builtinCommandName(replacement)).toBeUndefined()
    expect(resolveCommand('计划', [builtin, replacement])).toBe(builtin)
    expect(resolveCommand('missing', [builtin])).toBeUndefined()
    expect(resolveCommand('plan', [])).toBeUndefined()
  })
})

describe('/permission builtin command (T11, T13)', () => {
  async function mountPermissionCommands() {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(CommandRuntime)
    ctx.provide('shell', {
      sandboxMode: 'workspace-write',
      resolve() { throw new Error('command builtin tests do not execute shell commands') },
      run() { throw new Error('command builtin tests do not execute shell commands') },
      start() { throw new Error('command builtin tests do not execute shell commands') },
    })
    await ctx.plugin(SandboxPolicyService, {
      mode: 'workspace-write',
      allowedModes: ['read-only', 'workspace-write'],
    })
    await ctx.plugin(ApprovalService, { policy: 'ask', allowRuntimeNever: false })
    await ctx.plugin(PermissionPresetService, {
      presets: {
        'read-only': { sandbox: 'read-only', approval: 'ask' },
        'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      },
    })
    const { agent } = await ctx.agents.create({ sessionId: SessionId('builtin-permission-session') })
    return { ctx, agent }
  }

  it('switches to another release preset and emits one permission/preset event (T11)', async () => {
    const { ctx, agent } = await mountPermissionCommands()
    expect(ctx.permissionPresets.current(agent.session)).toBe('workspace-write')
    const beforePresetEvents = agent.session.snapshotEvents().filter(event => event.type === 'permission/preset')
    expect(beforePresetEvents).toHaveLength(1)

    const resolved = resolveCommand('权限', ctx.commands.list(agent))
    expect(resolved?.name).toBe('permission')

    const execution = await ctx.commands.execute(agent, `/${resolved!.name} read-only`, [], new AbortController().signal)
    expect(execution?.result).toEqual({ kind: 'success', text: 'preset read-only' })
    expect(ctx.permissionPresets.current(agent.session)).toBe('read-only')

    const afterPresetEvents = agent.session.snapshotEvents().filter(event => event.type === 'permission/preset')
    expect(afterPresetEvents).toHaveLength(2)
    expect(afterPresetEvents.at(-1)?.data).toEqual({ preset: 'read-only' })
  })

  it('keeps the existing unknown-preset error text without listing danger-full-access (T13)', async () => {
    const { ctx, agent } = await mountPermissionCommands()
    const before = agent.session.snapshotEvents().filter(event =>
      event.type !== 'command/run' && event.type !== 'command/done')

    const execution = await ctx.commands.execute(agent, '/permission foo', [], new AbortController().signal)
    expect(execution?.result).toEqual({
      kind: 'error',
      text: 'unknown preset "foo" (available: read-only, workspace-write)',
    })
    expect(execution?.result.text).not.toContain('danger-full-access')
    expect(ctx.permissionPresets.current(agent.session)).toBe('workspace-write')
    expect(agent.session.snapshotEvents().filter(event =>
      event.type !== 'command/run' && event.type !== 'command/done')).toEqual(before)
  })
})
