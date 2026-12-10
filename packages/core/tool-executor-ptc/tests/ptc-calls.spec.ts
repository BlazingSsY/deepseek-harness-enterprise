import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import LlmRuntime, { ToolCallId } from '@deepseek-ai/dsh-llm'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import type { PtcRunRequest, PtcRunResult, PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import Sessions, { SessionId } from '@deepseek-ai/dsh-session'
import SandboxPolicy, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import { ShellExecutor } from '@deepseek-ai/dsh-shell'
import type { ShellExecRequest, ShellExecSpec, ShellExecution } from '@deepseek-ai/dsh-shell'
import * as BashEnvPlugin from '@deepseek-ai/dsh-shell-env'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import ToolRuntime, { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import ApprovalService, { type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { expect, it, onTestFinished, vi } from 'vitest'
import { PtcExecutor } from '../src/index.ts'
import { PtcCalls } from '../src/ptc-calls.ts'

async function setup() {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(Sessions)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
  const session = ctx.sessions.create(SessionId('ptc-calls'))
  const calls = new PtcCalls(ctx)
  const mode = () => ctx.sandboxPolicy.resolve({ session }).mode
  const signal = new AbortController().signal
  return { ctx, session, calls, mode, signal }
}

it('commits policy immediately, cancels existing calls, and waits for their complete cleanup before reading the latest mode', async () => {
  const { ctx, session, calls, mode, signal } = await setup()
  const cleanup = Promise.withResolvers<undefined>()
  let oldSignal: AbortSignal | undefined
  const first = calls.run(session.id, signal, mode, async (current) => { oldSignal = current; await cleanup.promise })
  const next = vi.fn(async () => mode())
  try {
    session.append('turn/start', { turn: 1 })
    setSandboxMode(ctx.sessions.create(SessionId('another')), 'read-only')
    setSandboxMode(session, 'workspace-write')
    expect(oldSignal?.aborted).toBe(false)
    setSandboxMode(session, 'read-only')
    expect(mode()).toBe('read-only')
    expect(oldSignal?.aborted).toBe(true)
    const second = calls.run(session.id, signal, mode, next)
    expect(next).not.toHaveBeenCalled()
    setSandboxMode(session, 'danger-full-access')
    cleanup.resolve(undefined)
    await first
    expect(await second).toBe('danger-full-access')
  } finally { cleanup.resolve(undefined); await first }
})

it('releases failed calls and allows same-policy calls to overlap', async () => {
  const { session, calls, mode, signal } = await setup()
  const cleanup = Promise.withResolvers<undefined>()
  const first = calls.run(session.id, signal, mode, () => cleanup.promise)
  try {
    await expect(calls.run(session.id, signal, mode, async () => { throw new Error('failed call') })).rejects.toThrow('failed call')
    expect(await calls.run(session.id, signal, mode, async () => 'next')).toBe('next')
  } finally { cleanup.resolve(undefined); await first }
})

it('honors cancellation while waiting for a canceled predecessor', async () => {
  const { session, calls, mode, signal } = await setup()
  const cleanup = Promise.withResolvers<undefined>()
  const first = calls.run(session.id, signal, mode, () => cleanup.promise)
  setSandboxMode(session, 'read-only')
  const controller = new AbortController()
  const next = vi.fn(async () => 'unexpected')
  const second = calls.run(session.id, controller.signal, mode, next)
  const rejected = expect(second).rejects.toThrow('caller canceled')
  controller.abort(new Error('caller canceled'))
  cleanup.resolve(undefined)
  await first
  await rejected
  expect(next).not.toHaveBeenCalled()
})

it('unloads the executor only after calls stop and refuses late admission', async () => {
  const { ctx, session, calls, mode, signal } = await setup()
  const cleanup = Promise.withResolvers<undefined>()
  const stopped = Promise.withResolvers<undefined>()
  const first = calls.run(session.id, signal, mode, async (current) => {
    current.addEventListener('abort', () => { stopped.resolve(undefined) }, { once: true })
    await cleanup.promise
  })
  const disposed = ctx.fiber.dispose()
  try {
    await stopped.promise
    const next = calls.run(session.id, signal, mode, async () => 'unexpected')
    const rejected = expect(next).rejects.toThrow('PTC tool executor disposed')
    cleanup.resolve(undefined)
    await first
    await rejected
    await disposed
    await expect(calls.run(session.id, signal, mode, async () => 'unexpected')).rejects.toThrow('PTC tool executor disposed')
  } finally { cleanup.resolve(undefined); await first; await disposed }
})

it('rejects two concurrent bash escalations to danger-full-access inside PTC without running unconfined (T20)', async () => {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  provideWorkingDirectoryFixture(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(Sessions)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(AgentRegistry)
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(SandboxPolicy, {
    mode: 'workspace-write',
    allowedModes: ['read-only', 'workspace-write'],
    workspaceRoot: process.cwd(),
  })
  await ctx.plugin(ApprovalService, { policy: 'ask', allowRuntimeNever: false })
  await ctx.plugin(BashEnvPlugin)

  const executedCommands: string[] = []
  class RestrictedShell extends ShellExecutor {
    override get sandboxMode() {
      return 'workspace-write' as const
    }
    resolve(request: ShellExecRequest): ShellExecSpec {
      return {
        command: request.command,
        workdir: request.workdir ?? process.cwd(),
        timeoutMs: request.timeoutMs ?? 1000,
        onExpiry: request.onExpiry ?? 'kill',
        stdoutMaxBytes: request.stdoutMaxBytes ?? 64_000,
        sandboxPolicy: request.sandboxPolicy,
      }
    }
    async execute(spec: ShellExecSpec): Promise<ShellExecution> {
      executedCommands.push(spec.command)
      throw new Error('disallowed escalation must never execute shell command')
    }
  }
  await ctx.plugin(RestrictedShell)
  await ctx.plugin(ToolBash)

  class ConcurrentPtcRuntime extends PtcRuntime {
    readonly language = 'typescript'
    readonly isolation = 'fake'
    resolve(request: PtcRunRequest): PtcRunSpec {
      return { ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: request.timeoutMs ?? 120_000 }
    }
    async run(request: PtcRunSpec): Promise<PtcRunResult> {
      const bash = request.bindings[0]!.functions.bash!
      const outcomes = await Promise.allSettled([
        bash({ command: 'touch ~/a', description: 'First escalated bash call', sandbox_permissions: 'danger-full-access', justification: 'Need full access 1' }),
        bash({ command: 'touch ~/b', description: 'Second escalated bash call', sandbox_permissions: 'danger-full-access', justification: 'Need full access 2' }),
      ])
      return {
        logs: outcomes.map(outcome => outcome.status === 'rejected' ? String(outcome.reason) : 'unexpected-success'),
        value: outcomes.every(outcome => outcome.status === 'rejected'),
      }
    }
  }
  await ctx.plugin(ConcurrentPtcRuntime)
  const executor = new PtcExecutor(ctx, { maxParallelSubCalls: 4 })
  ctx.tools.setExecutor(executor)

  const asked = vi.fn(() => Promise.resolve<ApprovalOutcome>('allowed-once'))
  ctx.on('approval/request', asked)
  const { agent } = await ctx.agents.create({ sessionId: SessionId('ptc-concurrent-escalation') })
  agent.session.append('turn/start', { turn: 1 })

  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: ToolCallId('ptc-concurrent-bash'),
      name: RUN_CODE_NAME,
      arguments: JSON.stringify({
        code: 'await Promise.all([tools.bash(...), tools.bash(...)])',
        description: 'Run two concurrent escalated bash calls',
      }),
    }],
    agent,
    signal: new AbortController().signal,
  })

  const result = batch.results[0]!.result
  expect(result.isError).toBe(false)
  expect(result.value).toMatchObject({ result: true })
  expect(asked).not.toHaveBeenCalled()
  expect(executedCommands).toEqual([])
})
