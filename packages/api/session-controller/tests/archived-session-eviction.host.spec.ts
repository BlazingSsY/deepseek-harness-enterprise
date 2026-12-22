/**
 * Archived-session permanent deletion evicts resident Agents and Sessions and
 * broadcasts `api-session/removed` for both hot and cold deletions.
 */
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { createSessionTestRemote, type TestSessionRemote } from './test-remote.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const sid = (id: string): SessionId => id as SessionId

interface Harness {
  ctx: Context
  remote: TestSessionRemote
  workspaceDir: string
}

async function harness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-archive-evict-'))
  roots.push(root)
  const workspaceDir = await realpath(root)
  const persistenceRoot = join(root, 'sessions')
  await mkdir(persistenceRoot)
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: persistenceRoot })
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const domain = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', domain)
  ctx.provide('storageDomain', domain)
  await ctx.plugin(WorkspaceRegistry)
  const remote = await createSessionTestRemote(ctx, {
    defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
    cwd: workspaceDir,
  })
  await mountAgentLoopTestHarness(ctx)
  return { ctx, remote, workspaceDir }
}

describe('Archived-session eviction', () => {
  it('disposes hot archived Agents and subagent descendants and emits removed once per session', async () => {
    const { ctx, remote, workspaceDir } = await harness()
    const workspace = await ctx.workspaceRegistry.create(workspaceDir, 'Evict')
    const rootId = sid('hot-archived-root')
    const rootHandle = await ctx.agents.create({
      sessionId: rootId,
      meta: { cwd: workspaceDir },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const childId = sid('hot-archived-child')
    const childHandle = await ctx.agents.create({
      sessionId: childId,
      meta: { cwd: workspaceDir, parentSession: rootId, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const staleAgent = rootHandle.agent
    const staleSession = rootHandle.agent.session
    await workspace.attachSession(rootId)
    await ctx.workspaceRegistry.archiveSession(rootId)

    const removed: SessionId[] = []
    ctx.on('api-session/removed', (sessionId) => { removed.push(sessionId) })
    await ctx.workspaceRegistry.deleteArchivedSessions([rootId])

    expect(removed.sort()).toEqual([rootId, childId].sort())
    expect(ctx.agents.get(rootId)).toBeUndefined()
    expect(ctx.agents.get(childId)).toBeUndefined()
    expect(ctx.sessions.get(rootId)).toBeUndefined()
    expect(ctx.sessions.get(childId)).toBeUndefined()
    expect(ctx.agents.list().some(agent => agent.id === rootId || agent.id === childId)).toBe(false)
    expect(ctx.sessions.list().some(session => session.id === rootId || session.id === childId)).toBe(false)
    // A stale caller cannot drive a model step, and the Remote cannot resolve the deleted identity.
    expect(() => {
      staleAgent.followup({ role: 'user', content: [{ type: 'text', text: 'after delete' }] } as never)
    }).toThrow(/cannot append outside a SessionStore/)
    expect(staleSession.snapshotEvents().some(event => event.type === 'turn/start')).toBe(false)
    const prompt = await remote.prompt({
      sessionId: rootId,
      requestId: 'after-delete' as never,
      mode: 'queue',
      content: [{ type: 'text', text: 'after delete' }],
    })
    expect(prompt).toMatchObject({ ok: false, error: { code: 'session/not-found' } })
    await Promise.allSettled([rootHandle.dispose(), childHandle.dispose()])
  })

  it('emits api-session/removed for a cold archived session never loaded in memory', async () => {
    const { ctx, workspaceDir } = await harness()
    const workspace = await ctx.workspaceRegistry.create(workspaceDir, 'Cold')
    const coldId = sid('cold-archived')
    const prepared = ctx.sessions.prepare(coldId, { meta: { cwd: workspaceDir } })
    const handle = await ctx.sessionPersistence.create(prepared.header)
    await handle.append([{
      type: 'session/title',
      seq: SessionSeq(0),
      time: 1,
      data: { title: 'Cold', messageSeqs: [], source: { kind: 'fallback' } },
    }] as SessionEvent[])
    await handle.close()
    await workspace.attachSession(coldId)
    await ctx.workspaceRegistry.archiveSession(coldId)
    expect(ctx.sessions.get(coldId)).toBeUndefined()
    expect(ctx.agents.get(coldId)).toBeUndefined()

    const removed: SessionId[] = []
    ctx.on('api-session/removed', (sessionId) => { removed.push(sessionId) })
    await ctx.workspaceRegistry.deleteArchivedSessions([coldId])

    expect(removed).toEqual([coldId])
    expect(await ctx.sessionPersistence.stat(coldId)).toBeUndefined()
    expect(ctx.sessions.get(coldId)).toBeUndefined()
    expect(ctx.agents.get(coldId)).toBeUndefined()
  })
})
