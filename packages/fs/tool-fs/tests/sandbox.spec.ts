import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { FileSystem, FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type {
  FsDeleteOutcome,
  FsDirEntry,
  FsEditOutcome,
  FsEditRequest,
  FsInfo,
  FsMoveOutcome,
  FsPathInfo,
  FsTarget,
  FsWriteIntent,
  FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ApprovalService, { type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import * as ToolFs from '../src/index.ts'

type FsMoveRequest = Parameters<FileSystem['moveFile']>[2]
type FsPatchHunk = Parameters<FileSystem['patchText']>[1][number]
type FsPatchOutcome = Awaited<ReturnType<FileSystem['patchText']>>

const workspaceRoot = mkdtempSync(join(tmpdir(), 'dsh-tool-fs-sandbox-'))

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true })
})

class ConfiningFakeFs extends FileSystem {
  files = new Map<string, string>()
  stamped: (SandboxExecutionPolicy | undefined)[] = []
  rejectWith: FsError | undefined

  override get sandboxMode(): SandboxMode {
    return 'workspace-write'
  }

  private throwIfArmed(): void {
    if (this.rejectWith !== undefined) throw this.rejectWith
  }

  override async resolve(path: string): Promise<FsTarget> {
    return { targetKey: FsTargetKey(`key:${path}`), displayPath: join(workspaceRoot, path) }
  }

  override processPath(target: FsTarget): string {
    return target.displayPath
  }

  override fileUrl(target: FsTarget): string {
    return `file://${target.targetKey}`
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    return child.targetKey === parent.targetKey || String(child.targetKey).startsWith(`${parent.targetKey}/`)
  }

  override async stat(target: FsTarget): Promise<FsInfo | undefined> {
    this.throwIfArmed()
    const content = this.files.get(target.targetKey)
    if (content === undefined) return undefined
    return { version: FsVersion('v1'), type: 'file', size: content.length }
  }

  override async lstat(path: string): Promise<FsPathInfo | undefined> {
    const content = this.files.get(`key:${path}`)
    if (content === undefined) return undefined
    return { version: FsVersion('v1'), type: 'file', size: content.length }
  }

  override async readText(target: FsTarget): Promise<string> {
    return this.files.get(target.targetKey) ?? ''
  }

  override async streamText(target: FsTarget): Promise<AsyncIterable<string>> {
    const content = this.files.get(target.targetKey) ?? ''
    return (async function* () { yield content })()
  }

  override async readBytes(target: FsTarget): Promise<Uint8Array> {
    return new TextEncoder().encode(this.files.get(target.targetKey) ?? '')
  }

  override async readByteRange(target: FsTarget, range: { offset: number; length: number }): Promise<Uint8Array> {
    return new TextEncoder().encode(this.files.get(target.targetKey) ?? '').subarray(range.offset, range.offset + range.length)
  }

  override async listDir(): Promise<FsDirEntry[]> {
    return []
  }

  override async writeText(
    target: FsTarget,
    content: string,
    _expected?: FsWriteIntent,
    _signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    this.throwIfArmed()
    this.stamped.push(sandboxPolicy)
    const before = this.files.get(target.targetKey) ?? null
    this.files.set(target.targetKey, content)
    return { operation: before !== null ? 'update' : 'create', version: FsVersion('v2'), before, after: content }
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    _expected?: { version: FsVersion },
    _signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    this.throwIfArmed()
    this.stamped.push(sandboxPolicy)
    const content = this.files.get(target.targetKey) ?? ''
    const after = content.split(edit.oldString).join(edit.newString)
    this.files.set(target.targetKey, after)
    return { version: FsVersion('v3'), before: content, after }
  }

  override async patchText(
    _target: FsTarget,
    _hunks: readonly FsPatchHunk[],
    _expected?: { version: FsVersion },
    _signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsPatchOutcome> {
    this.stamped.push(sandboxPolicy)
    throw new FsError('patch unsupported in fake fs', 'FS_IO_ERROR')
  }

  override async deleteFile(): Promise<FsDeleteOutcome> {
    throw new FsError('delete unsupported in fake fs', 'FS_IO_ERROR')
  }

  override async moveFile(
    _source: FsTarget,
    _destination: FsTarget,
    _request: FsMoveRequest,
  ): Promise<FsMoveOutcome> {
    throw new FsError('move unsupported in fake fs', 'FS_IO_ERROR')
  }

  override watch(): never {
    throw new Error('watch unsupported in fake fs')
  }
}

async function setupRestricted(allowedModes: SandboxMode[]) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: false })
  provideWorkingDirectoryFixture(ctx, workspaceRoot)
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', allowedModes, workspaceRoot })
  await ctx.plugin(ConfiningFakeFs)
  await ctx.plugin(ApprovalService, { policy: 'ask', allowRuntimeNever: false })
  await ctx.plugin(ToolFs, { applyPatch: true })
  const { agent } = await ctx.agents.create({
    sessionId: SessionId(`fs-restricted-${Math.random()}`),
    meta: { cwd: workspaceRoot },
  })
  agent.session.append('turn/start', { turn: 1 })
  return { ctx, fs: ctx.fs as ConfiningFakeFs, agent }
}

function textOf(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

let callSeq = 0
function callFs(ctx: Context, name: string, args: unknown, agent?: Awaited<ReturnType<typeof setupRestricted>>['agent']) {
  return executeToolFixture(ctx, {
    callId: ToolCallId(`fs-sandbox-${++callSeq}`),
    name,
    arguments: args,
    signal: new AbortController().signal,
    ...agent === undefined ? {} : { agent },
  })
}

describe('tool-fs allowedModes escalation gate (T18)', () => {
  it('omits danger-full-access from write/edit/apply_patch schemas and rejects forced escalation without prompting (T18)', async () => {
    const { ctx, fs, agent } = await setupRestricted(['read-only', 'workspace-write'])
    fs.files.set('key:a.txt', 'hello')
    const asked = vi.fn(() => Promise.resolve<ApprovalOutcome>('allowed-once'))
    ctx.on('approval/request', asked)

    for (const toolName of ['write', 'edit', 'apply_patch'] as const) {
      const schema = ctx.tools.getAll().map(tool => projectToolSchema(tool, false)).find(item => item.name === toolName)
      expect(schema).toBeDefined()
      const props = schema!.parameters.properties as Record<string, { enum?: string[]; description?: string }>
      expect(props['sandbox_permissions']?.enum).toEqual(['workspace-write'])
      expect(props['sandbox_permissions']?.description).toContain('workspace-write')
      expect(props['sandbox_permissions']?.description).not.toContain('danger-full-access')
    }

    const writeResult = await callFs(ctx, 'write', {
      file_path: 'a.txt',
      content: 'changed',
      sandbox_permissions: 'danger-full-access',
      justification: 'Write outside workspace',
    }, agent)
    const editResult = await callFs(ctx, 'edit', {
      file_path: 'a.txt',
      old_string: 'hello',
      new_string: 'changed',
      sandbox_permissions: 'danger-full-access',
      justification: 'Edit outside workspace',
    }, agent)
    const patchResult = await callFs(ctx, 'apply_patch', {
      input: '*** Begin Patch\n*** Add File: b.txt\n+hi\n*** End Patch',
      sandbox_permissions: 'danger-full-access',
      justification: 'Patch outside workspace',
    }, agent)

    for (const res of [writeResult, editResult, patchResult]) {
      expect(res.isError).toBe(true)
      expect(textOf(res)).not.toMatch(/switch.*danger-full-access/i)
    }
    expect(asked).not.toHaveBeenCalled()
    expect(fs.stamped).toEqual([])
    expect(fs.files.get('key:a.txt')).toBe('hello')
    expect(fs.files.has('key:b.txt')).toBe(false)
  })

  it('rejects danger-full-access at FsSandboxController#resolvePolicy when systemPolicy restricts after load while still allowing read-only -> workspace-write', async () => {
    const { ctx, fs, agent } = await setupRestricted(['read-only', 'workspace-write', 'danger-full-access'])
    fs.files.set('key:a.txt', 'hello')
    ctx.provide('systemPolicy', { allowedPermissionPresets: ['read-only', 'workspace-write'] })

    const asked = vi.fn(() => Promise.resolve<ApprovalOutcome>('allowed-once'))
    ctx.on('approval/request', asked)
    const warnings: string[] = []
    const warnSpy = vi.spyOn(ctx.logger, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    })

    try {
      const deniedWrite = await callFs(ctx, 'write', {
        file_path: 'a.txt',
        content: 'blocked',
        sandbox_permissions: 'danger-full-access',
        justification: 'Need full access',
      }, agent)
      const deniedEdit = await callFs(ctx, 'edit', {
        file_path: 'a.txt',
        old_string: 'hello',
        new_string: 'blocked',
        sandbox_permissions: 'danger-full-access',
        justification: 'Need full access',
      }, agent)
      expect(deniedWrite.isError).toBe(true)
      expect(deniedEdit.isError).toBe(true)
      expect(textOf(deniedWrite)).toContain('disallowed in this composition')
      expect(textOf(deniedEdit)).toContain('disallowed in this composition')
      expect(asked).not.toHaveBeenCalled()
      expect(fs.stamped).toEqual([])
      expect(warnings.filter(msg => msg.includes('permission.preset.rejected') && msg.includes('source=escalation'))).toHaveLength(2)

      setSandboxMode(agent.session, 'read-only')
      const granted = await callFs(ctx, 'write', {
        file_path: 'a.txt',
        content: 'approved',
        sandbox_permissions: 'workspace-write',
        justification: 'Need workspace write',
      }, agent)
      expect(granted.isError).toBe(false)
      expect(asked).toHaveBeenCalledTimes(1)
      expect(fs.stamped.map(policy => policy?.mode)).toEqual(['workspace-write'])
      expect(fs.files.get('key:a.txt')).toBe('approved')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('omits escalation schema fields when only read-only is permitted and omits denial hints when no wider mode is allowed', async () => {
    const readOnlyComposition = await setupRestricted(['read-only'])
    for (const toolName of ['write', 'edit', 'apply_patch'] as const) {
      const schema = readOnlyComposition.ctx.tools.getAll()
        .map(tool => projectToolSchema(tool, false))
        .find(item => item.name === toolName)!
      const props = schema.parameters.properties as Record<string, unknown>
      expect(props['sandbox_permissions']).toBeUndefined()
      expect(props['justification']).toBeUndefined()
    }

    const restricted = await setupRestricted(['read-only', 'workspace-write'])
    restricted.fs.rejectWith = new FsError('denied', 'FS_SANDBOX_DENIED')
    const deniedInWorkspace = await callFs(restricted.ctx, 'write', {
      file_path: 'a.txt',
      content: 'denied',
    }, restricted.agent)
    expect(deniedInWorkspace.isError).toBe(true)
    expect(textOf(deniedInWorkspace)).toContain('[sandbox: file access denied under workspace-write mode]')
    expect(textOf(deniedInWorkspace)).not.toContain('escalation available')

    setSandboxMode(restricted.agent.session, 'read-only')
    const deniedInReadOnly = await callFs(restricted.ctx, 'write', {
      file_path: 'a.txt',
      content: 'denied',
    }, restricted.agent)
    expect(deniedInReadOnly.isError).toBe(true)
    expect(textOf(deniedInReadOnly)).toContain('[sandbox: file access denied under read-only mode]')
    expect(textOf(deniedInReadOnly)).toContain('escalation available')
  })
})
