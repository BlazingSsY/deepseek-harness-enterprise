import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime from '../src/index.ts'
import {
  appendDelegatedPolicyOverrides,
  captureDelegatedPolicyOverrides,
  resolveChildAgentOptions,
  resolveChildDepth,
} from '../src/child-agent.ts'
import { mountLocalActivations, startPreparedActivation } from './local-activation.ts'

function parentAgent(): Agent {
  const id = SessionId('parent')
  return {
    id,
    options: {
      provider: 'parent-provider',
      model: 'parent-model',
      reasoningEffort: ReasoningEffortId('high'),
      maxTokens: 512,
    },
    session: Session.create(id),
  } as Agent
}

describe('child Agent options', () => {
  it('inherits the parent effort while the exact route is unchanged', () => {
    expect(resolveChildAgentOptions(parentAgent(), undefined, 1)).toEqual({
      provider: 'parent-provider',
      model: 'parent-model',
      reasoningEffort: 'high',
      maxTokens: 512,
      subagentDepth: 1,
    })
  })

  it('clears an inherited effort when the child route changes', () => {
    expect(resolveChildAgentOptions(parentAgent(), { model: 'child-model' }, 1)).toEqual({
      provider: 'parent-provider',
      model: 'child-model',
      maxTokens: 512,
      subagentDepth: 1,
    })
  })

  it('keeps an explicit child effort when the child route changes', () => {
    expect(resolveChildAgentOptions(parentAgent(), {
      provider: 'child-provider',
      model: 'child-model',
      reasoningEffort: ReasoningEffortId('max'),
    }, 1)).toEqual({
      provider: 'child-provider',
      model: 'child-model',
      reasoningEffort: 'max',
      maxTokens: 512,
      subagentDepth: 1,
    })
  })

  it('inherits the latest logged request selection over creation-time values', () => {
    const parent = parentAgent()
    parent.session.append('request/header', {
      header: {
        config: {
          provider: 'current-provider',
          model: 'current-model',
          reasoningEffort: ReasoningEffortId('low'),
        },
      },
      reason: 'initial',
    })

    expect(resolveChildAgentOptions(parent, undefined, 1)).toEqual({
      provider: 'current-provider',
      model: 'current-model',
      reasoningEffort: 'low',
      maxTokens: 512,
      subagentDepth: 1,
    })
  })
})

describe('delegation depth limits', () => {
  it.each([-1, -0, 0.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects an invalid runtime depth %s', (depth) => {
    const parent = parentAgent()
    parent.options.subagentDepth = depth
    expect(() => resolveChildDepth(parent, undefined)).toThrow('agent subagentDepth must be a non-negative safe integer')
  })

  it('rejects a child depth beyond the exact integer range', () => {
    const parent = parentAgent()
    parent.options.subagentDepth = Number.MAX_SAFE_INTEGER
    expect(() => resolveChildDepth(parent, undefined)).toThrow('subagent child depth exceeds the safe-integer range')
  })
})

describe('delegated policy overrides (T22, T23, T25)', () => {
  async function setupReleaseParent(options: {
    allowedModes?: Array<'read-only' | 'workspace-write' | 'danger-full-access'>
    allowedPermissionPresets?: string[]
    withPermissionPresets?: boolean
    withSandboxPolicy?: boolean
    withApproval?: boolean
  } = {}) {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    ctx.provide('shell', {
      sandboxMode: 'workspace-write',
      resolve() { throw new Error('subagent child-agent tests do not execute shell commands') },
      run() { throw new Error('subagent child-agent tests do not execute shell commands') },
      start() { throw new Error('subagent child-agent tests do not execute shell commands') },
    })
    if (options.allowedPermissionPresets !== undefined) {
      ctx.provide('systemPolicy', { allowedPermissionPresets: options.allowedPermissionPresets })
    }
    if (options.withSandboxPolicy !== false) {
      await ctx.plugin(SandboxPolicyService, {
        mode: 'workspace-write',
        allowedModes: options.allowedModes ?? ['read-only', 'workspace-write'],
      })
    }
    if (options.withApproval !== false) {
      await ctx.plugin(ApprovalService, { policy: 'ask', allowRuntimeNever: false })
    }
    if (options.withPermissionPresets !== false) {
      await ctx.plugin(PermissionPresetService, {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
        },
      })
    }
    const { agent: parent } = await ctx.agents.create({ sessionId: SessionId(`parent-${Math.random()}`) })
    return { ctx, parent }
  }

  it('inherits the parent default and permitted sandbox modes without warnings (T22)', async () => {
    const { ctx, parent } = await setupReleaseParent()
    const warnings: string[] = []
    const warnSpy = vi.spyOn(ctx.logger, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    })
    try {
      const overrides = captureDelegatedPolicyOverrides(parent)
      expect(overrides).toEqual({
        permissionPreset: undefined,
        sandboxMode: 'workspace-write',
        approvalPolicy: 'never',
      })
      const childSession = ctx.sessions.create(SessionId('child-default-inherit'))
      appendDelegatedPolicyOverrides(childSession, overrides)
      expect(ctx.sandboxPolicy.resolve({ session: childSession }).mode).toBe('workspace-write')
      expect(ctx.approval.overrideOf(childSession)).toBe('never')

      parent.session.append('sandbox/mode', { mode: 'read-only' })
      expect(captureDelegatedPolicyOverrides(parent)).toEqual({
        permissionPreset: undefined,
        sandboxMode: 'read-only',
        approvalPolicy: 'never',
      })
      expect(warnings).toEqual([])
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('clamps legacy or injected danger-full-access and auto presets in parent logs and records permission.preset.rejected (T23)', async () => {
    const { ctx, parent } = await setupReleaseParent()
    const warnings: string[] = []
    const warnSpy = vi.spyOn(ctx.logger, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    })
    try {
      parent.session.append('permission/preset', { preset: 'danger-full-access' })
      parent.session.append('sandbox/mode', { mode: 'danger-full-access' })
      parent.session.append('approval/policy', { policy: 'never' })

      const overrides = captureDelegatedPolicyOverrides(parent)
      expect(overrides).toEqual({
        permissionPreset: undefined,
        sandboxMode: 'workspace-write',
        approvalPolicy: 'never',
      })
      const childSession = ctx.sessions.create(SessionId('child-clamped'))
      appendDelegatedPolicyOverrides(childSession, overrides)
      expect(childSession.snapshotEvents().some(event =>
        event.type === 'permission/preset' && (event.data.preset === 'danger-full-access' || event.data.preset === 'auto'),
      )).toBe(false)
      expect(childSession.snapshotEvents().some(event =>
        event.type === 'sandbox/mode' && event.data.mode === 'danger-full-access',
      )).toBe(false)
      expect(ctx.sandboxPolicy.resolve({ session: childSession }).mode).toBe('workspace-write')
      expect(warnings.filter(msg => msg.includes('permission.preset.rejected') && msg.includes('source=subagent'))).toHaveLength(2)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('rejects auto/danger-full-access across systemPolicy, live preset list, and missing services without leaking overrides', async () => {
    // 1. systemPolicy restricts presets even when sandboxPolicy and permissionPresets are omitted.
    const policyOnly = await setupReleaseParent({
      allowedPermissionPresets: ['read-only', 'workspace-write'],
      withSandboxPolicy: false,
      withPermissionPresets: false,
      withApproval: false,
    })
    policyOnly.parent.session.append('permission/preset', { preset: 'auto' })
    const policyWarnings: string[] = []
    const policySpy = vi.spyOn(policyOnly.ctx.logger, 'warn').mockImplementation((...args: unknown[]) => {
      policyWarnings.push(args.map(String).join(' '))
    })
    try {
      expect(captureDelegatedPolicyOverrides(policyOnly.parent)).toEqual({
        permissionPreset: undefined,
        sandboxMode: undefined,
        approvalPolicy: undefined,
      })
      expect(policyWarnings.some(msg => msg.includes('permission.preset.rejected') && msg.includes('preset="auto"'))).toBe(true)
    } finally {
      policySpy.mockRestore()
    }

    // 2. PermissionPresetService excludes danger-full-access while sandboxPolicy is unrestricted and systemPolicy is absent.
    const liveTableOnly = await setupReleaseParent({
      allowedModes: ['read-only', 'workspace-write', 'danger-full-access'],
      withPermissionPresets: true,
    })
    liveTableOnly.parent.session.append('permission/preset', { preset: 'danger-full-access' })
    expect(captureDelegatedPolicyOverrides(liveTableOnly.parent).permissionPreset).toBeUndefined()

    // 3. Unrestricted SDK without permissionPresets ignores logged auto without emitting rejection warnings.
    const unmountedPresets = await setupReleaseParent({
      allowedModes: ['read-only', 'workspace-write', 'danger-full-access'],
      withPermissionPresets: false,
    })
    unmountedPresets.parent.session.append('permission/preset', { preset: 'auto' })
    expect(captureDelegatedPolicyOverrides(unmountedPresets.parent).permissionPreset).toBeUndefined()
  })

  it('concurrently starts two subagents from a tainted parent log and clamps both to workspace-write (T25)', async () => {
    const workspace = await realpath(await mkdtemp(join(tmpdir(), 'dsh-subagent-concurrent-')))
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      await mountLocalActivations(ctx)
      await ctx.plugin(SubagentRuntime)
      await ctx.plugin(SandboxPolicyService, {
        mode: 'workspace-write',
        allowedModes: ['read-only', 'workspace-write'],
        workspaceRoot: workspace,
      })
      await ctx.plugin(SandboxedFileSystem, { cwd: workspace })
      await ctx.plugin(ToolFs)
      await ctx.plugin(ApprovalService, { policy: 'ask', allowRuntimeNever: false })
      await ctx.plugin(PermissionPresetService, {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
        },
      })
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.llm.registerAdapter(['mock'], new MockAdapter([textResponse('child 1 done'), textResponse('child 2 done')]))
      const parent = await ctx.agentLoop.create(
        SessionId('concurrent-tainted-parent'),
        { provider: 'mock', model: 'mock' },
        { cwd: workspace },
      )
      parent.session.append('permission/preset', { preset: 'danger-full-access' })
      parent.session.append('sandbox/mode', { mode: 'danger-full-access' })
      parent.session.append('approval/policy', { policy: 'never' })

      const makeRequest = (label: string) => ({
        label,
        prompt: [{ type: 'text' as const, text: label }],
        parent,
        signal: new AbortController().signal,
      })

      const [run1, run2] = await Promise.all([
        startPreparedActivation(makeRequest('child-1'), {}),
        startPreparedActivation(makeRequest('child-2'), {}),
      ])
      try {
        await Promise.all([run1.result, run2.result])
        for (const child of [run1.localAgent, run2.localAgent]) {
          expect(ctx.sandboxPolicy.resolve({ session: child.session }).mode).toBe('workspace-write')
          expect(ctx.approval.overrideOf(child.session)).toBe('never')
          expect(child.session.snapshotEvents().some(event =>
            (event.type === 'sandbox/mode' && event.data.mode === 'danger-full-access')
          || (event.type === 'permission/preset' && (event.data.preset === 'danger-full-access' || event.data.preset === 'auto')),
          )).toBe(false)
        }
      } finally {
        await Promise.all([run1.dispose(), run2.dispose()])
      }
    } finally {
      await ctx.fiber.dispose()
      await rm(workspace, { recursive: true, force: true })
    }
  })
})
