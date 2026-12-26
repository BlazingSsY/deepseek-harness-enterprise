/** Hosted workspace-root containment for Session create paths. */

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent, AgentFactory } from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it } from 'vitest'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import { installSessionReadTestServices } from './test-remote.ts'

const contexts: Context[] = []
const tempDirs: string[] = []
const originalWorkspaceRoot = process.env['DSH_WORKSPACE_ROOT']

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (originalWorkspaceRoot === undefined) delete process.env['DSH_WORKSPACE_ROOT']
  else process.env['DSH_WORKSPACE_ROOT'] = originalWorkspaceRoot
})

function isTestAgent(value: object): value is Agent {
  return 'id' in value && 'session' in value && 'status' in value && 'ctx' in value
}

async function harness() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-session-controller-fence-')))
  tempDirs.push(base)
  const workspaceRoot = join(base, 'workspace')
  mkdirSync(workspaceRoot)
  const outside = join(base, 'outside')
  process.env['DSH_WORKSPACE_ROOT'] = workspaceRoot

  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await installSessionReadTestServices(ctx)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
    saveSelection: () => Promise.resolve(),
  } as never)
  ctx.provide('workspaceRegistry', {
    get: () => undefined,
    list: () => [],
    archivedSessionIds: [],
  } as never)
  const factory: AgentFactory = {
    async createAgent(_ownerCtx, create) {
      const session = await createUnpublishedSession(ctx, {
        id: create.sessionId,
        ...(create.meta === undefined ? {} : { meta: create.meta }),
      })
      const agentCandidate: object = { id: session.id, session, status: 'idle', ctx }
      if (!isTestAgent(agentCandidate)) throw new TypeError('hosted-fence mock agent is incomplete')
      const agent = agentCandidate
      const detach = ctx.effect(() => ctx.sessions.enter(session))
      try {
        ctx.sessions.announce(session)
        const commit = await create.setup?.(ctx, agent)
        commit?.commit()
        const unregister = await ctx.agents.register(agent)
        return { agent, dispose: async () => { await unregister(); await detach() } }
      } catch (error) {
        await detach()
        throw error
      }
    },
    async resume() {
      throw new Error('resume is not used in hosted-fence tests')
    },
    async createFromData() {
      throw new Error('createFromData is not used in hosted-fence tests')
    },
  }
  ctx.agents.setFactory(factory)
  const agents = new ApiSessionAgentController(ctx)
  const controller = new SessionCommandController(ctx, agents, workspaceRoot)
  return { controller, agents, ctx, workspaceRoot, outside }
}

const linkDirectory = (target: string, path: string): void => {
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')
}

describe('Session create hosted fence', () => {
  it('rejects external paths and traversal before mkdir while allowing the hosted subtree', async () => {
    const { controller, workspaceRoot, outside } = await harness()
    const escaped = join(outside, 'escape')

    await expect(controller.create({ cwd: escaped })).rejects.toMatchObject({
      code: 'workspace/invalid-path',
      details: { path: escaped },
    })
    expect(existsSync(escaped)).toBe(false)

    const traversal = `${workspaceRoot}${sep}..${sep}outside${sep}traversal`
    await expect(controller.create({ cwd: traversal })).rejects.toMatchObject({
      code: 'workspace/invalid-path',
      details: { path: traversal },
    })
    expect(existsSync(outside)).toBe(false)

    const inside = join(workspaceRoot, 'project')
    const created = await controller.create({ cwd: inside })
    expect(created.sessionId).toBeTruthy()
    expect(existsSync(inside)).toBe(true)
  })

  it('enforces the same fence inside Agent creation before creating the directory', async () => {
    const { agents, outside } = await harness()
    const escaped = join(outside, 'direct')

    await expect(agents.createSession({ cwd: escaped, reusable: () => true })).rejects.toMatchObject({
      code: 'workspace/invalid-path',
      details: { path: escaped },
    })
    expect(existsSync(escaped)).toBe(false)
  })

  it('rejects symlink and dangling-symlink traversal escapes before mkdir and uses canonical inside paths', async () => {
    const { controller, agents, ctx, workspaceRoot } = await harness()
    const base = dirname(workspaceRoot)

    const outsideTarget = join(base, 'outside-target')
    mkdirSync(outsideTarget)
    linkDirectory(outsideTarget, join(workspaceRoot, 'link-out'))
    const symlinkEscape = `${workspaceRoot}${sep}link-out${sep}..${sep}escaped-via-link`
    const symlinkEscapedDir = join(base, 'escaped-via-link')
    await expect(controller.create({ cwd: symlinkEscape })).rejects.toMatchObject({
      code: 'workspace/invalid-path',
      details: { path: symlinkEscape },
    })
    await expect(agents.createSession({ cwd: symlinkEscape, reusable: () => true })).rejects.toMatchObject({
      code: 'workspace/invalid-path',
      details: { path: symlinkEscape },
    })
    expect(existsSync(symlinkEscapedDir)).toBe(false)

    const danglingTarget = join(base, 'missing-target')
    linkDirectory(danglingTarget, join(workspaceRoot, 'link-dangling'))
    const danglingEscape = `${workspaceRoot}${sep}link-dangling${sep}..${sep}escaped-via-dangling`
    const danglingEscapedDir = join(base, 'escaped-via-dangling')
    await expect(controller.create({ cwd: danglingEscape })).rejects.toMatchObject({
      code: 'workspace/invalid-path',
      details: { path: danglingEscape },
    })
    await expect(agents.createSession({ cwd: danglingEscape, reusable: () => true })).rejects.toMatchObject({
      code: 'workspace/invalid-path',
      details: { path: danglingEscape },
    })
    expect(existsSync(danglingEscapedDir)).toBe(false)

    mkdirSync(join(workspaceRoot, 'real-inside'))
    linkDirectory(join(workspaceRoot, 'real-inside'), join(workspaceRoot, 'link-in'))
    const insideLink = `${workspaceRoot}${sep}link-in${sep}..${sep}inside-via-link`
    const canonicalInside = join(workspaceRoot, 'inside-via-link')
    const created = await controller.create({ cwd: insideLink })
    expect(existsSync(canonicalInside)).toBe(true)
    const session = ctx.sessions.get(SessionId(created.sessionId))
    expect(session?.header.cwd).toBe(canonicalInside)
  })
})
