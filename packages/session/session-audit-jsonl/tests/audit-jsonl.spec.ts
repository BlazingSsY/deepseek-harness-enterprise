/**
 * Local JSONL security audit log specification tests covering sessions-T6 through sessions-T15.
 *
 * @module @deepseek-ai/dsh-session-audit-jsonl/tests
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context, LoggerLevel } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type { EnterpriseProfile, EnterpriseUserId } from '@deepseek-ai/dsh-identity-enterprise'
import { createAssistantMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { PluginOperationId } from '@deepseek-ai/dsh-plugin-manager/types'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings/types'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { defineTool, ToolRuntime } from '@deepseek-ai/dsh-tools'
import { ApprovalRequestId } from '@deepseek-ai/dsh-user-approval/types'
import type {} from '@deepseek-ai/dsh-authorization'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-app-boot'
import * as auditPlugin from '../src/index.ts'
import { Config, redactCommandCredentials, SessionAuditJsonlService, type AuditRecord } from '../src/index.ts'

const tempDirs: string[] = []
const contexts: Context[] = []
const originalDshHome = process.env.DSH_HOME

afterEach(async () => {
  if (originalDshHome === undefined) {
    delete process.env.DSH_HOME
  } else {
    process.env.DSH_HOME = originalDshHome
  }
  while (contexts.length > 0) {
    const ctx = contexts.pop()!
    await ctx.fiber.dispose()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    if (process.platform !== 'win32') {
      await chmod(dir, 0o700).catch(() => undefined)
    }
    await rm(dir, { recursive: true, force: true })
  }
})

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-audit-jsonl-'))
  tempDirs.push(dir)
  return dir
}

async function readAuditLines(filePath: string): Promise<AuditRecord[]> {
  const raw = await readFile(filePath, 'utf8')
  return raw
    .split(/\r?\n/u)
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line) as AuditRecord)
}

function makeProfile(username: string): EnterpriseProfile {
  return {
    userId: brandString<EnterpriseUserId>(`usr_${username}`),
    username,
    displayName: username.toUpperCase(),
    employeeNo: username,
    company: 'DeepSeek',
    department: 'Engineering',
  }
}

function makeToolAgent(ctx: Context, session: Session): Agent {
  const reject = (name: string): never => {
    throw new Error(`makeToolAgent.${name} is not implemented`)
  }
  return {
    id: session.id,
    options: {},
    session,
    model: {
      current: () => undefined,
      select: () => { reject('model.select') },
    },
    inbox: {
      nextTurn: [],
      nextStep: [],
      clear: () => { reject('inbox.clear') },
      append: () => { reject('inbox.append') },
      prepend: () => { reject('inbox.prepend') },
      replace: () => reject('inbox.replace'),
      remove: () => reject('inbox.remove'),
      splice: () => reject('inbox.splice'),
    },
    status: 'idle',
    ctx,
    cancel: () => {},
    whenIdle: () => Promise.resolve(),
    runMaintenance: () => reject('runMaintenance'),
    send: () => { reject('send') },
    followup: () => { reject('followup') },
    steer: () => { reject('steer') },
    inject: () => { reject('inject') },
  }
}

function registerTestTools(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'bash',
    description: 'bash command runner',
    parameters: { command: { type: 'string', required: true } },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      if (args.command.includes('__FAIL__')) {
        throw new Error('command failed')
      }
      return 'ok'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'pwsh',
    description: 'pwsh command runner',
    parameters: { command: { type: 'string', required: true } },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute() {
      return 'ok'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'write',
    description: 'write file',
    parameters: {
      file_path: { type: 'string', required: true },
      content: { type: 'string', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      presentationMeta: args => ({ operation: 'create', path: args.file_path }),
    },
    async execute(args) {
      return { path: args.file_path }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'edit',
    description: 'edit file',
    parameters: {
      file_path: { type: 'string', required: true },
      old_string: { type: 'string', required: true },
      new_string: { type: 'string', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      return { path: args.file_path }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'apply_patch',
    description: 'apply unified patch',
    parameters: { input: { type: 'string', required: true } },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          affectedPaths: { type: 'array', required: true, items: { type: 'string' } },
          operations: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true },
                path: { type: 'string', required: true },
                status: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      if (args.input.includes('__FAIL__')) {
        throw new Error('patch failed')
      }
      return {
        affectedPaths: ['src/alpha.ts', 'src/beta.ts'],
        operations: [
          { kind: 'update', path: 'src/alpha.ts', status: 'applied' },
          { kind: 'add', path: 'src/beta.ts', status: 'applied' },
        ],
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'str_replace_editor',
    description: 'editor tool',
    parameters: {
      command: { type: 'string', required: true },
      path: { type: 'string', required: true },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      return args.path
    },
  }))

  ctx.tools.register(defineTool({
    name: 'read',
    description: 'read file',
    parameters: { file_path: { type: 'string', required: true } },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      return `contents of ${args.file_path}`
    },
  }))
}

let nextSessionSeq = 0
async function createTestSession(ctx: Context, id?: SessionId): Promise<Session> {
  return createLiveSession(ctx, { id: id ?? SessionId(`audit-sess-${++nextSessionSeq}`) })
}

async function createBaseHost(): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  registerTestTools(ctx)
  return ctx
}

describe('session-audit-jsonl', () => {
  it('T6: records all seven sanitized audit kinds and excludes conversation body by default', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'audit.jsonl')
    const ctx = await createBaseHost()

    // Create a session with an existing request/header BEFORE mounting the plugin
    // so sparse request/header seeding via session.requestHeader() is verified too.
    const existingSession = await createTestSession(ctx)
    existingSession.append('request/header', {
      header: { config: { provider: 'deepseek', model: 'deepseek-reasoner' } },
      reason: 'initial',
    })

    await ctx.plugin(SessionAuditJsonlService, { includeConversationBody: false, filePath })

    // 1. auth events
    ctx.emit('enterprise-identity/signed-in', makeProfile('alice'))
    ctx.emit('authorization/settled', credentialKey('llm-pi-ai', 'openai-codex'), 'authorized')
    ctx.emit('enterprise-identity/signed-out', 'user', 'alice')

    // 2. model_call (normal + interrupted + sparse route + failed turn/end without assistant/message)
    existingSession.append('turn/start', { turn: 1 })
    existingSession.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'top secret prompt' }], source: { kind: 'user' } }),
      { surfaceOp: 'append' },
    )
    existingSession.append('step/start', { turn: 1, step: 1 })
    existingSession.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'top secret reply' }],
          source: { provider: 'deepseek', model: 'deepseek-reasoner' },
        }),
        stream: [],
        usage: { inputTokens: 12, outputTokens: 34, totalTokens: 46 },
        interrupted: true,
      },
      { surfaceOp: 'append' },
    )
    existingSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    existingSession.append('turn/start', { turn: 2 })
    existingSession.append('turn/end', {
      turn: 2,
      reason: { kind: 'error', error: { message: 'upstream rate limit', code: 'rate_limit' } },
    })

    // 3. shell_command (bash + pwsh) and 4. file_write (write, edit, apply_patch, str_replace_editor)
    await ctx.tools.execute({
      agent: makeToolAgent(ctx, existingSession),
      signal: new AbortController().signal,
      calls: [
        { type: 'tool-call', id: ToolCallId('c-bash'), name: 'bash', arguments: JSON.stringify({ command: 'echo hello' }) },
        { type: 'tool-call', id: ToolCallId('c-pwsh'), name: 'pwsh', arguments: JSON.stringify({ command: 'Get-ChildItem' }) },
        {
          type: 'tool-call',
          id: ToolCallId('c-write'),
          name: 'write',
          arguments: JSON.stringify({ file_path: '/repo/a.txt', content: 'SECRET_FILE_BODY' }),
        },
        {
          type: 'tool-call',
          id: ToolCallId('c-edit'),
          name: 'edit',
          arguments: JSON.stringify({ file_path: '/repo/b.txt', old_string: 'OLD_SECRET', new_string: 'NEW_SECRET' }),
        },
        {
          type: 'tool-call',
          id: ToolCallId('c-patch-ok'),
          name: 'apply_patch',
          arguments: JSON.stringify({ input: '*** Begin Patch\n*** End Patch' }),
        },
        {
          type: 'tool-call',
          id: ToolCallId('c-patch-err'),
          name: 'apply_patch',
          arguments: JSON.stringify({ input: '*** Begin Patch\n*** Update File: src/failed.ts\n__FAIL__' }),
        },
        {
          type: 'tool-call',
          id: ToolCallId('c-str-create'),
          name: 'str_replace_editor',
          arguments: JSON.stringify({ command: 'create', path: '/repo/c.ts' }),
        },
        {
          type: 'tool-call',
          id: ToolCallId('c-str-replace'),
          name: 'str_replace_editor',
          arguments: JSON.stringify({ command: 'str_replace', path: '/repo/d.ts' }),
        },
        {
          type: 'tool-call',
          id: ToolCallId('c-str-insert'),
          name: 'str_replace_editor',
          arguments: JSON.stringify({ command: 'insert', path: '/repo/e.ts' }),
        },
        {
          type: 'tool-call',
          id: ToolCallId('c-str-view'),
          name: 'str_replace_editor',
          arguments: JSON.stringify({ command: 'view', path: '/repo/ignored-view.ts' }),
        },
        {
          type: 'tool-call',
          id: ToolCallId('c-read'),
          name: 'read',
          arguments: JSON.stringify({ file_path: '/repo/ignored-read.ts' }),
        },
      ],
    })

    // Emit fs/observed directly to verify file_write never subscribes to fs/observed
    ctx.emit(
      'fs/observed',
      { targetKey: FsTargetKey('ignored-fs'), displayPath: '/repo/ignored-fs.ts' },
      { kind: 'present', version: FsVersion('v1') },
      { agent: { id: existingSession.id } },
    )

    // 5. approval asked + decided
    const approvalId = ApprovalRequestId('apr-1')
    existingSession.append('approval/asked', { id: approvalId, toolName: 'bash', callId: ToolCallId('c-bash') })
    existingSession.append('approval/decided', { id: approvalId, outcome: 'allowed-once' })

    // 6. plugin_change (ignores started, logs settled)
    const opId = brandString<PluginOperationId>('op-1')
    ctx.emit('plugin-manager/operation', {
      id: opId,
      time: new Date().toISOString(),
      reason: 'install',
      target: '@deepseek-ai/demo-plugin',
      stage: 'install',
      phase: 'started',
    })
    ctx.emit('plugin-manager/operation', {
      id: opId,
      time: new Date().toISOString(),
      reason: 'install',
      target: '@deepseek-ai/demo-plugin',
      stage: 'enable',
      enabled: true,
      version: '1.2.3',
      phase: 'settled',
      application: 'applied',
      changed: true,
    })

    // 7. policy_change
    existingSession.append('permission/preset', { preset: 'workspace-write' })
    ctx.emit('settings/document-updated', brandString<SettingsNamespace>('llm-deepseek'), 3)
    ctx.emit('app-boot/config-reload')

    await ctx.sessionAuditJsonl.drain()

    const rawText = await readFile(filePath, 'utf8')
    expect(rawText).not.toContain('top secret prompt')
    expect(rawText).not.toContain('top secret reply')
    expect(rawText).not.toContain('SECRET_FILE_BODY')
    expect(rawText).not.toContain('OLD_SECRET')
    expect(rawText).not.toContain('NEW_SECRET')
    expect(rawText).not.toContain('ignored-view.ts')
    expect(rawText).not.toContain('ignored-read.ts')
    expect(rawText).not.toContain('ignored-fs.ts')

    const records = await readAuditLines(filePath)
    const authRecords = records.filter(r => r.kind === 'auth')
    expect(authRecords.map(r => r.detail)).toEqual([
      { action: 'signed_in', username: 'alice' },
      { action: 'settled', provider: 'llm-pi-ai', credentialRef: 'openai-codex', outcome: 'authorized' },
      { action: 'signed_out', reason: 'user', previousUsername: 'alice' },
    ])

    const modelRecords = records.filter(r => r.kind === 'model_call')
    expect(modelRecords.map(r => r.detail)).toEqual([
      {
        sessionId: existingSession.id,
        turn: 1,
        step: 1,
        provider: 'deepseek',
        model: 'deepseek-reasoner',
        usage: { inputTokens: 12, outputTokens: 34, totalTokens: 46 },
        interrupted: true,
      },
      {
        sessionId: existingSession.id,
        turn: 2,
        provider: 'deepseek',
        model: 'deepseek-reasoner',
        isError: true,
        errorCode: 'rate_limit',
      },
    ])

    const shellRecords = records.filter(r => r.kind === 'shell_command')
    expect(shellRecords.map(r => r.detail)).toEqual([
      { sessionId: existingSession.id, callId: 'c-bash', toolName: 'bash', command: 'echo hello', isError: false },
      { sessionId: existingSession.id, callId: 'c-pwsh', toolName: 'pwsh', command: 'Get-ChildItem', isError: false },
    ])

    const fileWriteRecords = records.filter(r => r.kind === 'file_write')
    expect(fileWriteRecords.map(r => r.detail)).toEqual([
      { sessionId: existingSession.id, callId: 'c-write', operation: 'write', path: '/repo/a.txt', isError: false },
      { sessionId: existingSession.id, callId: 'c-edit', operation: 'edit', path: '/repo/b.txt', isError: false },
      { sessionId: existingSession.id, callId: 'c-patch-ok', operation: 'patch', path: 'src/alpha.ts', isError: false },
      { sessionId: existingSession.id, callId: 'c-patch-ok', operation: 'patch', path: 'src/beta.ts', isError: false },
      { sessionId: existingSession.id, callId: 'c-patch-err', operation: 'patch', path: 'src/failed.ts', isError: true },
      { sessionId: existingSession.id, callId: 'c-str-create', operation: 'write', path: '/repo/c.ts', isError: false },
      { sessionId: existingSession.id, callId: 'c-str-replace', operation: 'edit', path: '/repo/d.ts', isError: false },
      { sessionId: existingSession.id, callId: 'c-str-insert', operation: 'edit', path: '/repo/e.ts', isError: false },
    ])

    const approvalRecords = records.filter(r => r.kind === 'approval')
    expect(approvalRecords.map(r => r.detail)).toEqual([
      { sessionId: existingSession.id, approvalId: 'apr-1', toolName: 'bash', callId: 'c-bash', outcome: 'asked' },
      { sessionId: existingSession.id, approvalId: 'apr-1', toolName: 'bash', callId: 'c-bash', outcome: 'allowed-once' },
    ])

    const pluginRecords = records.filter(r => r.kind === 'plugin_change')
    expect(pluginRecords.map(r => r.detail)).toEqual([
      {
        reason: 'install',
        target: '@deepseek-ai/demo-plugin',
        enabled: true,
        version: '1.2.3',
        changed: true,
      },
    ])

    const policyRecords = records.filter(r => r.kind === 'policy_change')
    expect(policyRecords.map(r => r.detail)).toEqual([
      { source: 'permission/preset', sessionId: existingSession.id, preset: 'workspace-write' },
      { source: 'settings/document-updated', ns: 'llm-deepseek', revision: 3 },
      { source: 'app-boot/config-reload' },
    ])

    for (const record of records) {
      expect(Date.parse(record.ts)).not.toBeNaN()
      expect(record.ts.endsWith('Z')).toBe(true)
    }
  })

  it('T7: tracks current enterprise username, signed-out previousUsername, and null when unauthenticated', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'audit.jsonl')
    const ctx = await createBaseHost()

    let currentProfile: EnterpriseProfile | undefined
    ctx.provide('enterpriseIdentity', {
      get profile() { return currentProfile },
    } as never)

    await ctx.plugin(SessionAuditJsonlService, { includeConversationBody: false, filePath })

    // Unauthenticated -> username: null
    ctx.emit('app-boot/config-reload')

    // Sign in -> alice
    currentProfile = makeProfile('alice')
    ctx.emit('enterprise-identity/signed-in', currentProfile)
    ctx.emit('settings/document-updated', brandString<SettingsNamespace>('general'), 1)

    // Sign out clears profile before emitting signed-out with previousUsername
    currentProfile = undefined
    ctx.emit('enterprise-identity/signed-out', 'expired', 'alice')

    // Post sign-out -> username: null
    ctx.emit('app-boot/config-reload')

    await ctx.sessionAuditJsonl.drain()
    const records = await readAuditLines(filePath)
    expect(records.map(r => ({ kind: r.kind, username: r.username }))).toEqual([
      { kind: 'policy_change', username: null },
      { kind: 'auth', username: 'alice' },
      { kind: 'policy_change', username: 'alice' },
      { kind: 'auth', username: 'alice' },
      { kind: 'policy_change', username: null },
    ])
  })

  it('T8: isolates write failures, logs audit.write.failed without secrets, tracks droppedCount, and recovers cleanly', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'audit.jsonl')
    // Occupy the target path with a directory so appendFile fails reliably with EISDIR across OSes.
    await mkdir(filePath, { recursive: true })

    const ctx = await createBaseHost()
    const warnings: Array<unknown[]> = []
    const infos: Array<unknown[]> = []
    ctx.logger.exporter({
      levels: { default: LoggerLevel.INFO },
      export(message) {
        if (message.type === 'warn') warnings.push(message.args)
        if (message.type === 'info') infos.push(message.args)
      },
    })

    await ctx.plugin(SessionAuditJsonlService, { includeConversationBody: true, filePath })

    const session = await createTestSession(ctx)
    session.append('request/header', { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } }, reason: 'initial' })
    session.append('turn/start', { turn: 1 })
    session.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'SENSITIVE_USER_PROMPT' }], source: { kind: 'user' } }),
      { surfaceOp: 'append' },
    )
    session.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'SENSITIVE_ASSISTANT_REPLY' }],
          source: { provider: 'deepseek', model: 'deepseek-chat' },
        }),
        stream: [],
      },
      { surfaceOp: 'append' },
    )
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    await ctx.tools.execute({
      agent: makeToolAgent(ctx, session),
      signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: ToolCallId('c-fail'), name: 'bash', arguments: JSON.stringify({ command: 'echo SUPER_SECRET_CMD' }) }],
    })

    await ctx.sessionAuditJsonl.drain()
    expect(ctx.sessionAuditJsonl.droppedCount).toBe(2)
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toEqual([
      'audit.write.failed',
      expect.objectContaining({ filePath, kind: 'model_call', errorCode: expect.any(String) as string }),
    ])
    const serializedWarnings = JSON.stringify(warnings)
    expect(serializedWarnings).not.toContain('SENSITIVE_USER_PROMPT')
    expect(serializedWarnings).not.toContain('SENSITIVE_ASSISTANT_REPLY')
    expect(serializedWarnings).not.toContain('SUPER_SECRET_CMD')

    // Restore writable target and confirm recovery log reports droppedCount = 2
    await rm(filePath, { recursive: true, force: true })
    ctx.emit('app-boot/config-reload')
    await ctx.sessionAuditJsonl.drain()

    expect(infos).toContainEqual([
      'audit.write.recovered',
      { filePath, droppedCount: 2 },
    ])
    const records = await readAuditLines(filePath)
    expect(records).toHaveLength(1)
    expect(records[0]?.kind).toBe('policy_change')

    // Additional POSIX-only read-only directory verification
    if (process.platform !== 'win32') {
      const roDir = join(dir, 'readonly-dir')
      const roFile = join(roDir, 'audit.jsonl')
      await mkdir(roDir, { mode: 0o700 })
      await chmod(roDir, 0o500)

      const roCtx = new Context()
      contexts.push(roCtx)
      const roWarnings: Array<unknown[]> = []
      const roInfos: Array<unknown[]> = []
      roCtx.logger.exporter({
        levels: { default: LoggerLevel.INFO },
        export(message) {
          if (message.type === 'warn') roWarnings.push(message.args)
          if (message.type === 'info') roInfos.push(message.args)
        },
      })
      await roCtx.plugin(SessionAuditJsonlService, { includeConversationBody: false, filePath: roFile })
      roCtx.emit('app-boot/config-reload')
      await roCtx.sessionAuditJsonl.drain()

      expect(roCtx.sessionAuditJsonl.droppedCount).toBe(1)
      expect(roWarnings[0]?.[0]).toBe('audit.write.failed')

      await chmod(roDir, 0o700)
      roCtx.emit('app-boot/config-reload')
      await roCtx.sessionAuditJsonl.drain()
      expect(roInfos).toContainEqual(['audit.write.recovered', { filePath: roFile, droppedCount: 1 }])
    }
  })

  it('T9: does not duplicate subscriptions across plugin unload and remount', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'audit.jsonl')
    const ctx = await createBaseHost()
    await ctx.plugin(Loader)
    vi.spyOn(ctx.loader, 'import').mockImplementation(async (name: string) => {
      if (name === '@deepseek-ai/dsh-session-audit-jsonl') return auditPlugin
      throw new Error(`unexpected module: ${name}`)
    })

    const entry = ctx.loader.resolve(await ctx.loader.create({
      name: '@deepseek-ai/dsh-session-audit-jsonl',
      config: { includeConversationBody: false, filePath },
    }))
    await ctx.loader.await()

    await entry.update({ config: { includeConversationBody: false, filePath } })
    await entry.update({ disabled: true })
    await entry.update({ disabled: false, config: { includeConversationBody: false, filePath } })
    await ctx.loader.await()

    ctx.emit('app-boot/config-reload')
    await ctx.sessionAuditJsonl.drain()

    const records = await readAuditLines(filePath)
    expect(records).toHaveLength(1)
    expect(records[0]?.detail).toEqual({ source: 'app-boot/config-reload' })
  })

  it('T10: serializes concurrent writes from multiple sessions without interleaving lines', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'audit.jsonl')
    const ctx = await createBaseHost()
    await ctx.plugin(SessionAuditJsonlService, { includeConversationBody: false, filePath })

    const s1 = await createTestSession(ctx, SessionId('sess-a'))
    const s2 = await createTestSession(ctx, SessionId('sess-b'))
    s1.append('request/header', { header: { config: { provider: 'deepseek', model: 'm1' } }, reason: 'initial' })
    s2.append('request/header', { header: { config: { provider: 'openai', model: 'm2' } }, reason: 'initial' })

    const perSessionCount = 20
    await Promise.all([
      Promise.resolve().then(() => {
        for (let i = 1; i <= perSessionCount; i += 1) {
          s1.append('turn/start', { turn: i })
          s1.append('assistant/message', {
            turn: i,
            step: 1,
            message: createAssistantMessage({ content: [{ type: 'text', text: `r1-${i}` }], source: { provider: 'deepseek', model: 'm1' } }),
            stream: [],
          }, { surfaceOp: 'append' })
          s1.append('turn/end', { turn: i, reason: { kind: 'completed' } })
        }
      }),
      Promise.resolve().then(() => {
        for (let i = 1; i <= perSessionCount; i += 1) {
          s2.append('turn/start', { turn: i })
          s2.append('assistant/message', {
            turn: i,
            step: 1,
            message: createAssistantMessage({ content: [{ type: 'text', text: `r2-${i}` }], source: { provider: 'openai', model: 'm2' } }),
            stream: [],
          }, { surfaceOp: 'append' })
          s2.append('turn/end', { turn: i, reason: { kind: 'completed' } })
        }
      }),
    ])

    await ctx.sessionAuditJsonl.drain()
    const records = await readAuditLines(filePath)
    expect(records).toHaveLength(perSessionCount * 2)
    expect(records.filter(r => r.kind === 'model_call' && 'sessionId' in r.detail && r.detail.sessionId === 'sess-a')).toHaveLength(perSessionCount)
    expect(records.filter(r => r.kind === 'model_call' && 'sessionId' in r.detail && r.detail.sessionId === 'sess-b')).toHaveLength(perSessionCount)
  })

  it('T11: redacts Bearer, flags, env vars, URL userinfo, sk- keys, and JWTs from shell_command', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'audit.jsonl')
    const ctx = await createBaseHost()
    await ctx.plugin(SessionAuditJsonlService, { includeConversationBody: false, filePath })

    const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.sigABCDEF12345'
    const rawCommands = [
      'curl -H "Authorization: Bearer tok_live_bearer_secret" https://api.example.com',
      'python app.py --password=pw_secret_1 --token tok_space_2 --api-key="ak_quoted_3"',
      'PASSWORD=env_pw_4 TOKEN=env_tok_5 KEY=env_key_6 OPENAI_API_KEY=sk-live-secret-9999999 node index.js',
      'git clone https://alice:git_pass_7@git.example.com/org/repo.git',
      `echo ${fakeJwt} && echo sk-proj-9876543210abcdef`,
    ]

    for (const [index, command] of rawCommands.entries()) {
      await ctx.tools.execute({
        signal: new AbortController().signal,
        calls: [{
          type: 'tool-call',
          id: ToolCallId(`cmd-${index}`),
          name: index % 2 === 0 ? 'bash' : 'pwsh',
          arguments: JSON.stringify({ command }),
        }],
      })
    }

    await ctx.sessionAuditJsonl.drain()
    const rawFile = await readFile(filePath, 'utf8')
    const leakedSecrets = [
      'tok_live_bearer_secret',
      'pw_secret_1',
      'tok_space_2',
      'ak_quoted_3',
      'env_pw_4',
      'env_tok_5',
      'env_key_6',
      'sk-live-secret-9999999',
      'git_pass_7',
      fakeJwt,
      'sk-proj-9876543210abcdef',
    ]
    for (const secret of leakedSecrets) {
      expect(rawFile).not.toContain(secret)
    }
    expect(redactCommandCredentials('PASSWORD=abc ls')).toBe('PASSWORD=*** ls')
    expect(redactCommandCredentials('https://bob:pass123@example.com')).toBe('https://bob:***@example.com')
  })

  it('T14: redacts PowerShell assignments, single-dash secrets, curl user credentials, and HTTP headers', () => {
    expect(redactCommandCredentials('$env:API_KEY = "secret"')).toBe('$env:API_KEY=***')
    expect(redactCommandCredentials("$env:SECRET_TOKEN='abc'")).toBe('$env:SECRET_TOKEN=***')
    expect(redactCommandCredentials('API_KEY = "secret"')).toBe('API_KEY=***')
    expect(redactCommandCredentials('-Token secret')).toBe('-Token ***')
    expect(redactCommandCredentials('-password "p"')).toBe('-password ***')
    expect(redactCommandCredentials("-ApiKey 'k'")).toBe('-ApiKey ***')
    expect(redactCommandCredentials('-Secret s')).toBe('-Secret ***')
    expect(redactCommandCredentials('-ClientSecret s')).toBe('-ClientSecret ***')
    expect(redactCommandCredentials('curl -u user:pass123 https://api.example.com')).toBe('curl -u *** https://api.example.com')
    expect(redactCommandCredentials('curl --user user:pass123 https://api.example.com')).toBe('curl --user *** https://api.example.com')
    expect(redactCommandCredentials('curl --user=user:pass123 https://api.example.com')).toBe('curl --user=*** https://api.example.com')
    expect(redactCommandCredentials('curl -u "admin:p@ss!" https://api.example.com')).toBe('curl -u *** https://api.example.com')
    expect(redactCommandCredentials("curl --user='u:p' https://api.example.com")).toBe('curl --user=*** https://api.example.com')
    expect(redactCommandCredentials('curl -H "X-API-Key: secret" https://api.example.com')).toBe('curl -H "X-API-Key: ***" https://api.example.com')
    expect(redactCommandCredentials('curl -H "X-Auth-Token: secret" https://api.example.com')).toBe('curl -H "X-Auth-Token: ***" https://api.example.com')
    expect(redactCommandCredentials('curl -H "Cookie: session=abc; token=xyz" https://api.example.com')).toBe('curl -H "Cookie: ***" https://api.example.com')
    expect(redactCommandCredentials('curl -H "Set-Cookie: a=1; Path=/" https://api.example.com')).toBe('curl -H "Set-Cookie: ***" https://api.example.com')
  })

  it('T12: resolves default audit path under dshHomePath and tightens directory/file permissions on POSIX', async () => {
    const dir = await createTempDir()
    process.env.DSH_HOME = dir
    const expectedPath = join(dir, 'audit', 'audit.jsonl')
    const auditDir = dirname(expectedPath)

    if (process.platform !== 'win32') {
      await mkdir(auditDir, { recursive: true, mode: 0o755 })
      await chmod(auditDir, 0o755)
      await writeFile(expectedPath, '', { mode: 0o644 })
      await chmod(expectedPath, 0o644)
    }

    const ctx = await createBaseHost()
    await ctx.plugin(SessionAuditJsonlService, { includeConversationBody: false })
    expect(ctx.sessionAuditJsonl.filePath).toBe(expectedPath)

    ctx.emit('app-boot/config-reload')
    await ctx.sessionAuditJsonl.drain()

    const records = await readAuditLines(expectedPath)
    expect(records).toHaveLength(1)

    if (process.platform !== 'win32') {
      const dirStat = await stat(auditDir)
      const fileStat = await stat(expectedPath)
      expect(dirStat.mode & 0o777).toBe(0o700)
      expect(fileStat.mode & 0o777).toBe(0o600)
    }
  })

  it('T13: rejects non-boolean includeConversationBody values instead of silently coercing them', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'audit.jsonl')

    // @ts-expect-error -- Untyped configuration files may pass a non-boolean string.
    expect(() => Config({ includeConversationBody: 'yes', filePath })).toThrow()
    // @ts-expect-error -- Untyped configuration files may pass a numeric value.
    expect(() => Config({ includeConversationBody: 1, filePath })).toThrow()
    expect(Config({ filePath })).toEqual({ includeConversationBody: false, filePath })
    expect(Config({})).toEqual({ includeConversationBody: false })

    const ctx = await createBaseHost()
    await ctx.plugin(Loader)
    const loaderErrors: Array<unknown[]> = []
    ctx.logger.exporter({
      levels: { default: LoggerLevel.ERROR },
      export(message) {
        if (message.type === 'error') loaderErrors.push(message.args)
      },
    })
    vi.spyOn(ctx.loader, 'import').mockImplementation(async (name: string) => {
      if (name === '@deepseek-ai/dsh-session-audit-jsonl') return auditPlugin
      throw new Error(`unexpected module: ${name}`)
    })

    await ctx.loader.create({
      name: '@deepseek-ai/dsh-session-audit-jsonl',
      config: { includeConversationBody: 'yes', filePath },
    })
    await ctx.loader.await()

    expect(ctx.get('sessionAuditJsonl')).toBeUndefined()
    expect(loaderErrors.length).toBeGreaterThan(0)
  })

  it('T14: logs only source.kind === user prompts when enabled and toggles cleanly off -> on -> off', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'audit.jsonl')
    const ctx = await createBaseHost()
    await ctx.plugin(Loader)
    vi.spyOn(ctx.loader, 'import').mockImplementation(async (name: string) => {
      if (name === '@deepseek-ai/dsh-session-audit-jsonl') return auditPlugin
      throw new Error(`unexpected module: ${name}`)
    })

    const entry = ctx.loader.resolve(await ctx.loader.create({
      name: '@deepseek-ai/dsh-session-audit-jsonl',
      config: { includeConversationBody: false, filePath },
    }))
    await ctx.loader.await()

    const session = await createTestSession(ctx)
    session.append('request/header', { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } }, reason: 'initial' })

    // Turn 1: off
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 't1 prompt' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 't1 reply' }], source: { provider: 'deepseek', model: 'deepseek-chat' } }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Turn 2: on (system-prompt injected message must NOT overwrite/masquerade as prompt)
    await entry.update({ config: { includeConversationBody: true, filePath } })
    await ctx.loader.await()

    session.append('turn/start', { turn: 2 })
    session.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'real user prompt' }], source: { kind: 'user' } }),
      { surfaceOp: 'append' },
    )
    session.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'injected synthetic text' }], source: { kind: 'system-prompt' } }),
      { surfaceOp: 'append' },
    )
    session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 't2 reply' }], source: { provider: 'deepseek', model: 'deepseek-chat' } }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // Turn 3: non-user-only turn with no user message must have no prompt
    session.append('turn/start', { turn: 3 })
    session.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'synthetic only' }], source: { kind: 'system-prompt' } }),
      { surfaceOp: 'append' },
    )
    session.append('assistant/message', {
      turn: 3,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 't3 reply' }], source: { provider: 'deepseek', model: 'deepseek-chat' } }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })

    // Turn 4: toggled back to false -> no body again
    await entry.update({ config: { includeConversationBody: false, filePath } })
    await ctx.loader.await()

    session.append('turn/start', { turn: 4 })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 't4 secret' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 4,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 't4 secret reply' }], source: { provider: 'deepseek', model: 'deepseek-chat' } }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 4, reason: { kind: 'completed' } })

    await ctx.sessionAuditJsonl.drain()
    const modelRecords = (await readAuditLines(filePath)).filter(r => r.kind === 'model_call')
    expect(modelRecords.map(r => r.detail)).toEqual([
      { sessionId: session.id, turn: 1, step: 1, provider: 'deepseek', model: 'deepseek-chat' },
      { sessionId: session.id, turn: 2, step: 1, provider: 'deepseek', model: 'deepseek-chat', prompt: 'real user prompt', response: 't2 reply' },
      { sessionId: session.id, turn: 3, step: 1, provider: 'deepseek', model: 'deepseek-chat', response: 't3 reply' },
      { sessionId: session.id, turn: 4, step: 1, provider: 'deepseek', model: 'deepseek-chat' },
    ])
  })

  it('T15: completes in-flight turn without body, reloads concurrently, and captures next turn body with seeded route', async () => {
    const dir = await createTempDir()
    const filePath = join(dir, 'audit.jsonl')
    const ctx = await createBaseHost()
    await ctx.plugin(Loader)
    vi.spyOn(ctx.loader, 'import').mockImplementation(async (name: string) => {
      if (name === '@deepseek-ai/dsh-session-audit-jsonl') return auditPlugin
      throw new Error(`unexpected module: ${name}`)
    })

    const entry = ctx.loader.resolve(await ctx.loader.create({
      name: '@deepseek-ai/dsh-session-audit-jsonl',
      config: { includeConversationBody: false, filePath },
    }))
    await ctx.loader.await()

    const session = await createTestSession(ctx)
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'turn1 hidden prompt' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    session.append('request/header', { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } }, reason: 'initial' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'turn1 hidden reply' }], source: { provider: 'deepseek', model: 'deepseek-chat' } }),
      stream: [],
      usage: { inputTokens: 5, outputTokens: 8 },
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Trigger hot reload immediately while Turn 1 write is still flushing.
    const reloadPromise = entry.update({ config: { includeConversationBody: true, filePath } })
    await reloadPromise
    await ctx.loader.await()

    // Turn 2 proceeds on the same session without emitting a second request/header.
    session.append('turn/start', { turn: 2 })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'turn2 visible prompt' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'turn2 visible reply' }], source: { provider: 'deepseek', model: 'deepseek-chat' } }),
      stream: [],
      usage: { inputTokens: 9, outputTokens: 11 },
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    await ctx.sessionAuditJsonl.drain()

    const rawText = await readFile(filePath, 'utf8')
    expect(rawText).not.toContain('turn1 hidden prompt')
    expect(rawText).not.toContain('turn1 hidden reply')

    const records = await readAuditLines(filePath)
    expect(records).toHaveLength(2)
    expect(records.map(r => r.detail)).toEqual([
      {
        sessionId: session.id,
        turn: 1,
        step: 1,
        provider: 'deepseek',
        model: 'deepseek-chat',
        usage: { inputTokens: 5, outputTokens: 8 },
      },
      {
        sessionId: session.id,
        turn: 2,
        step: 1,
        provider: 'deepseek',
        model: 'deepseek-chat',
        usage: { inputTokens: 9, outputTokens: 11 },
        prompt: 'turn2 visible prompt',
        response: 'turn2 visible reply',
      },
    ])
  })
})
