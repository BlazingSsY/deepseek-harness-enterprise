/** Hosted web compositions have no shell executor; permission presets must still activate through Cordis Loader. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Loader, { type ModuleLoaderV2 } from '../../../../vendor/loader/src/index.ts'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

const modules = new Map<string, unknown>([
  ['@deepseek-ai/dsh-session', { default: SessionStore }],
  ['@deepseek-ai/dsh-session-data', { default: MemorySessionDataService }],
  ['@deepseek-ai/dsh-session-projection', { default: SessionProjectionRegistry }],
  ['@deepseek-ai/dsh-agent', { default: AgentRegistry }],
  ['@deepseek-ai/dsh-sandbox-policy', { default: SandboxPolicyService }],
  ['@deepseek-ai/dsh-user-approval', { default: ApprovalService }],
  ['@deepseek-ai/dsh-permission-presets', { default: PermissionPresetService }],
])

describe('permission presets in the hosted composition', () => {
  it('activates without a shell provider, exposes only read-only and workspace-write, and rejects danger-full-access', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-permission-hosted-'))
    const previousFence = process.env['DSH_WORKSPACE_ROOT']
    process.env['DSH_WORKSPACE_ROOT'] = join(root, 'workspace')
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      if (previousFence === undefined) delete process.env['DSH_WORKSPACE_ROOT']
      else process.env['DSH_WORKSPACE_ROOT'] = previousFence
      await rm(root, { recursive: true, force: true })
    })

    await ctx.plugin(Loader)
    const internal: ModuleLoaderV2 = {
      version: 'v2',
      loadCache: new Map(),
      import: async (specifier: string) => {
        const module = modules.get(specifier)
        if (module === undefined) throw new Error(`unexpected Loader import: ${specifier}`)
        return module
      },
      register(): never { throw new Error('unexpected module hook registration') },
      getOrCreateModuleJob(): never { throw new Error('unexpected module job creation') },
      resolveSync(): never { throw new Error('unexpected synchronous module resolution') },
      load(): never { throw new Error('unexpected module load') },
    }
    ctx.loader.internal = internal
    await ctx.loader.create({ name: '@deepseek-ai/dsh-session-data' })
    await ctx.loader.create({ name: '@deepseek-ai/dsh-session' })
    await ctx.loader.create({ name: '@deepseek-ai/dsh-session-projection' })
    await ctx.loader.create({ name: '@deepseek-ai/dsh-agent' })
    await ctx.loader.create({ name: '@deepseek-ai/dsh-sandbox-policy', config: {
      mode: 'workspace-write',
      allowedModes: ['read-only', 'workspace-write', 'danger-full-access'],
      workspaceRoot: join(root, 'workspace'),
    } })
    await ctx.loader.create({ name: '@deepseek-ai/dsh-user-approval', config: { policy: 'ask', allowRuntimeNever: true } })
    await ctx.loader.create({ name: '@deepseek-ai/dsh-permission-presets', config: {
      presets: {
        'read-only': { sandbox: 'read-only', approval: 'ask' },
        'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
        'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
      },
    } })
    await ctx.loader.await()
    await vi.waitFor(() => {
      const entry = [...ctx.loader.entries()].find(item => item.options.name === '@deepseek-ai/dsh-permission-presets')
      expect(entry?.fiber?.state).toBe(FiberState.ACTIVE)
    })

    expect(ctx.get('shell')).toBeUndefined()
    expect(ctx.get('permissionPresets')).toBeInstanceOf(PermissionPresetService)
    expect(ctx.permissionPresets.catalog().options.map(option => option.value))
      .toEqual(['read-only', 'workspace-write'])
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('hosted-permission-session') })
    expect(() => { ctx.permissionPresets.set(session, 'danger-full-access') }).toThrow(/unknown preset "danger-full-access"/)
    expect(ctx.permissionPresets.current(session)).toBe('workspace-write')
  })
})
