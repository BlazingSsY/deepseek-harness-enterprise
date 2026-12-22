/** Hosted-root containment and escalation regression tests for the filesystem tools. */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import SandboxPolicyService, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import ApprovalService, { type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as ToolFs from '../src/index.ts'

const linkDirectory = (target: string, path: string): Promise<void> =>
  process.platform === 'win32' ? symlink(target, path, 'junction') : symlink(target, path, 'dir')

let base: string
let workspace: string
let sibling: string
let previousFence: string | undefined
let callSeq = 0

function textOf(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

async function setupHosted(mode: 'read-only' | 'workspace-write' | 'danger-full-access' = 'workspace-write') {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: false })
  provideWorkingDirectoryFixture(ctx, workspace)
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(SandboxPolicyService, {
    mode,
    allowedModes: ['read-only', 'workspace-write', 'danger-full-access'],
    workspaceRoot: workspace,
  })
  await ctx.plugin(SandboxedFileSystem, { cwd: workspace })
  await ctx.plugin(ApprovalService, { policy: 'ask', allowRuntimeNever: false })
  await ctx.plugin(ToolFs, { applyPatch: true })
  const { agent } = await ctx.agents.create({
    sessionId: SessionId(`fs-hosted-${Math.random()}`),
    meta: { cwd: workspace },
  })
  agent.session.append('turn/start', { turn: 1 })
  return { ctx, agent }
}

function callFs(ctx: Context, name: string, args: unknown, agent: unknown) {
  return executeToolFixture(ctx, {
    callId: ToolCallId(`fs-hosted-${++callSeq}`),
    name,
    arguments: args,
    signal: new AbortController().signal,
    agent: agent as never,
  })
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'dsh-tool-fs-hosted-'))
  workspace = join(base, 'users', 'u1', 'workspace')
  sibling = join(base, 'users', 'u2', 'workspace')
  await mkdir(workspace, { recursive: true })
  await mkdir(sibling, { recursive: true })
  await writeFile(join(sibling, 'secret.txt'), 'tenant-2')
  previousFence = process.env['DSH_WORKSPACE_ROOT']
  process.env['DSH_WORKSPACE_ROOT'] = workspace
})

afterEach(async () => {
  if (previousFence === undefined) delete process.env['DSH_WORKSPACE_ROOT']
  else process.env['DSH_WORKSPACE_ROOT'] = previousFence
  await rm(base, { recursive: true, force: true })
})

describe('tool-fs hosted workspace fence', () => {
  it('clamps the hosted mode ceiling to workspace-write and denies every outside read/write under danger default', async () => {
    const { ctx, agent } = await setupHosted('danger-full-access')
    expect(ctx.sandboxPolicy.allowedModes()).toEqual(['read-only', 'workspace-write'])
    expect(ctx.sandboxPolicy.resolve({ session: agent.session }).mode).toBe('workspace-write')

    await linkDirectory(sibling, join(workspace, 'escape'))
    for (const path of [
      join(sibling, 'secret.txt'),
      join('..', '..', 'u2', 'workspace', 'secret.txt'),
      join('escape', 'secret.txt'),
    ]) {
      const read = await callFs(ctx, 'read', { file_path: path }, agent)
      expect(read.isError).toBe(true)
      expect(textOf(read)).toContain('outside hosted workspace root')
      const write = await callFs(ctx, 'write', { file_path: path, content: 'pwn' }, agent)
      expect(write.isError).toBe(true)
      expect(await readFile(join(sibling, 'secret.txt'), 'utf8')).toBe('tenant-2')
    }

    const inside = await callFs(ctx, 'write', { file_path: 'inside.txt', content: 'ok' }, agent)
    expect(inside.isError).toBe(false)
    expect(await readFile(join(workspace, 'inside.txt'), 'utf8')).toBe('ok')
    expect(existsSync(join(workspace, 'escape', 'secret.txt'))).toBe(true)
  })

  it.runIf(process.platform !== 'win32')('rejects hosted escalation through a dangling symlink before prompting', async () => {
    const { ctx, agent } = await setupHosted('read-only')
    setSandboxMode(agent.session, 'read-only')
    const asked = vi.fn(() => Promise.resolve<ApprovalOutcome>('allowed-once'))
    ctx.on('approval/request', asked)
    const outsideFile = join(sibling, 'not-created.txt')
    await symlink(outsideFile, join(workspace, 'dangling.txt'))

    const result = await callFs(ctx, 'write', {
      file_path: 'dangling.txt',
      content: 'pwn',
      sandbox_permissions: 'workspace-write',
      justification: 'Need write through dangling link',
    }, agent)
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('outside hosted workspace root')
    expect(asked).not.toHaveBeenCalled()
    expect(existsSync(outsideFile)).toBe(false)
  })

  it('never prompts for or grants an escalation targeting a path outside the hosted root', async () => {
    const { ctx, agent } = await setupHosted('read-only')
    setSandboxMode(agent.session, 'read-only')
    const asked = vi.fn(() => Promise.resolve<ApprovalOutcome>('allowed-once'))
    ctx.on('approval/request', asked)
    await linkDirectory(sibling, join(workspace, 'escape'))

    for (const path of [
      join(sibling, 'secret.txt'),
      join('..', '..', 'u2', 'workspace', 'secret.txt'),
      join('escape', 'secret.txt'),
    ]) {
      const result = await callFs(ctx, 'write', {
        file_path: path,
        content: 'pwn',
        sandbox_permissions: 'workspace-write',
        justification: 'Need outside write',
      }, agent)
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('outside hosted workspace root')
    }
    const patchResult = await callFs(ctx, 'apply_patch', {
      input: `*** Begin Patch
*** Add File: ${join(sibling, 'patched.txt')}
+outside
*** End Patch`,
      sandbox_permissions: 'workspace-write',
      justification: 'Need outside patch',
    }, agent)
    expect(patchResult.isError).toBe(true)
    expect(textOf(patchResult)).toContain('outside hosted workspace root')
    expect(asked).not.toHaveBeenCalled()
    expect(await readFile(join(sibling, 'secret.txt'), 'utf8')).toBe('tenant-2')

    const inside = await callFs(ctx, 'write', {
      file_path: 'inside.txt',
      content: 'escalated-inside',
      sandbox_permissions: 'workspace-write',
      justification: 'Need workspace write',
    }, agent)
    expect(inside.isError).toBe(false)
    expect(asked).toHaveBeenCalledTimes(1)
    expect(await readFile(join(workspace, 'inside.txt'), 'utf8')).toBe('escalated-inside')
  })
})
