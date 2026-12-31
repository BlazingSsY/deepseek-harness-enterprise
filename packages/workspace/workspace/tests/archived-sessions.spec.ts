import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import WorkspaceRegistry, {
  WorkspaceId,
  type WorkspaceDomainState,
  type WorkspaceRecord,
  WorkspaceInvalidSessionIdError,
  WorkspaceNotArchivedError,
  WorkspaceRestoreTargetUnknownError,
} from '../src/index.ts'

const header = (id: string, cwd?: string, createdAt = 0): SessionHeader => ({
  version: SESSION_FORMAT_VERSION,
  id: SessionId(id),
  createdAt,
  isSeeded: false,
  ...(cwd === undefined ? {} : { cwd }),
})

let base: string
const tempDirs: string[] = []
const roots: Context[] = []

async function makeDir(name: string): Promise<string> {
  base ??= await realpath(await mkdtemp(join(tmpdir(), 'dsh-workspace-archive-')))
  if (tempDirs.length === 0) tempDirs.push(base)
  const dir = join(base, name)
  await mkdir(dir, { recursive: true })
  return dir
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
  base = undefined as never
})

async function harness(options: {
  pool?: MemoryMediaPool
  sessions?: SessionHeader[]
  liveSessions?: SessionHeader[]
  beforeRegistry?: (ctx: Context) => void
} = {}) {
  const pool = options.pool ?? new MemoryMediaPool()
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend(pool))
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  const listed = options.sessions ?? []
  const list = vi.fn(async (): Promise<SessionPersistenceSnapshot[]> =>
    listed.map(item => ({ header: item, revision: SessionPersistenceRevision(`rev-${item.id}`) })))
  const open = vi.fn(async (_id: SessionId): Promise<never> => { throw new Error('event bodies must not be opened') })
  const stat = vi.fn(async (_id: SessionId): Promise<SessionPersistenceSnapshot | undefined> => {
    throw new Error('per-session stat must not be needed')
  })
  const remove = vi.fn(async (_id: SessionId) => undefined)
  ctx.provide('sessionPersistence', { list, open, stat, delete: remove } as never)
  if (options.liveSessions !== undefined) {
    const live = new Map(options.liveSessions.map(meta => [meta.id, { header: meta }]))
    ctx.provide('sessions', {
      get: (id: SessionId) => live.get(id),
      list: () => [...live.values()],
    } as never)
  } else {
    await ctx.plugin(SessionStore)
  }
  options.beforeRegistry?.(ctx)
  const fiber = await ctx.plugin(WorkspaceRegistry)
  return {
    ctx, fiber, pool, registry: ctx.workspaceRegistry, list, open, stat, remove,
  }
}

function storedState(pool: MemoryMediaPool): WorkspaceDomainState {
  return pool.media.get('workspace')!.global as WorkspaceDomainState
}

function storedRecord(pool: MemoryMediaPool, id: string): WorkspaceRecord {
  return pool.media.get('workspace')!.tables.get('workspaces')!.get(id) as WorkspaceRecord
}

function readHandle(id: SessionId, headerValue: SessionHeader, events: readonly unknown[]) {
  return {
    id,
    header: headerValue,
    inheritedEventCount: 0,
    access: 'read' as const,
    read: async () => ({ eventState: 'detached' as const, events }),
    append: async () => {},
    flush: async () => {},
    close: async () => {},
    [Symbol.asyncDispose]: async () => {},
  }
}

describe('WorkspaceRegistry archived session management', () => {
  it('lists archived sessions with titles, activity timestamps, and workspace facts', async () => {
    const dir = await makeDir('archived-details')
    const headers = [header('s1', dir, 100), header('s2', dir, 200), header('missing', dir, 50)]
    const result = await harness({ sessions: headers })
    const workspace = result.registry.list()[0]!
    for (const id of ['s1', 's2', 'missing']) await result.registry.archiveSession(SessionId(id))
    result.stat.mockImplementation(async (id) => {
      const found = headers.find(item => item.id === id)
      return found === undefined
        ? undefined
        : { header: found, revision: SessionPersistenceRevision(`rev-${id}`) }
    })
    result.open.mockImplementation(async (id) => {
      const found = headers.find(item => item.id === id) as SessionHeader
      if (id === SessionId('s1')) {
        return readHandle(id, found, [
          { type: 'turn/start', seq: 0, time: 150, data: { turn: 1 } },
          { type: 'session/title', seq: 1, time: 160, data: { title: 'Alpha' } },
          { type: 'session/title', seq: 2, time: 170, data: { title: '   ' } },
        ]) as never
      }
      if (id === SessionId('s2')) {
        return readHandle(id, found, [{ type: 'turn/start', seq: 0, time: 250, data: { turn: 1 } }]) as never
      }
      return readHandle(id, found, []) as never
    })

    const items = await result.registry.listArchivedSessions()
    expect(items.map(item => item.sessionId)).toEqual(['s2', 's1', 'missing'])
    expect(items.find(item => item.sessionId === 's1')).toEqual({
      sessionId: SessionId('s1'),
      title: 'Alpha',
      createdAt: 100,
      updatedAt: 170,
      workspaceId: workspace.id,
      workspaceTitle: workspace.title,
      workspacePath: workspace.path,
      workspaceExists: true,
    })
    expect(items.find(item => item.sessionId === 's2')).toMatchObject({
      title: '', createdAt: 200, updatedAt: 250, workspaceExists: true,
    })
    expect(items.find(item => item.sessionId === 'missing')).toMatchObject({
      title: '', createdAt: 50, updatedAt: 50, workspaceExists: true,
    })
  })

  it('reads live archived sessions from memory and tolerates persistence read failures', async () => {
    const dir = await makeDir('archived-live')
    const liveSessions = [header('live', dir, 100), header('stored', dir, 120)]
    const result = await harness({ sessions: liveSessions, liveSessions })
    await result.registry.archiveSession(SessionId('live'))
    await result.registry.archiveSession(SessionId('stored'))
    const liveHeader = header('live', dir, 100)
    const liveEvents = [{ type: 'session/title', seq: 0, time: 180, data: { title: 'Live title' } }]
    vi.spyOn(result.ctx.sessions, 'get').mockImplementation(id => id === SessionId('live')
      ? ({
        header: liveHeader,
        readEvents: async () => liveEvents,
        snapshotEvents: () => liveEvents,
      } as never)
      : undefined)
    result.stat.mockRejectedValueOnce(new Error('stat failed'))
    const warn = vi.spyOn(result.ctx.logger, 'warn').mockImplementation(() => {})
    const items = await result.registry.listArchivedSessions()
    expect(items.find(item => item.sessionId === 'live')).toMatchObject({
      title: 'Live title', createdAt: 100, updatedAt: 180, workspaceExists: true,
    })
    expect(items.find(item => item.sessionId === 'stored')).toMatchObject({
      title: '', createdAt: 0, updatedAt: 0, workspaceExists: true,
    })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('stat failed'))
    result.stat.mockResolvedValueOnce({
      header: header('stored', dir, 120),
      revision: SessionPersistenceRevision('rev-stored'),
    })
    result.open.mockRejectedValueOnce(new Error('open failed'))
    const failedOpen = await result.registry.listArchivedSessions()
    expect(failedOpen.find(item => item.sessionId === 'stored')).toMatchObject({ title: '', createdAt: 120 })
  })

  it('keeps deleted-workspace archives as unclassified orphans and restores them to a target workspace', async () => {
    const home = await makeDir('orphan-home')
    const targetDir = await makeDir('orphan-target')
    const pool = new MemoryMediaPool()
    const sessions = [header('s1', home, 100), header('s2', home, 200), header('s3', home, 300)]
    const result = await harness({ pool, sessions })
    const homeWorkspace = result.registry.list().find(workspace => workspace.path === home)!
    const target = await result.registry.create(targetDir, 'Target')
    await result.registry.archiveSession(SessionId('s1'))
    await result.registry.archiveSession(SessionId('s2'))
    await result.registry.delete(homeWorkspace.id)

    const orphaned = await result.registry.listArchivedSessions()
    expect(orphaned.find(item => item.sessionId === 's1')).toMatchObject({ workspaceExists: false })
    expect(orphaned.find(item => item.sessionId === 's1')).not.toHaveProperty('workspaceId')
    expect(result.registry.archivedSessionIds).toEqual(['s1', 's2'])

    await result.registry.restoreArchivedSession(SessionId('s1'), target.id)
    expect(result.registry.archivedSessionIds).toEqual(['s2'])
    expect(target.sessionIds).toEqual(['s1'])
    expect(storedRecord(pool, target.id).adoptedSessionIds).toEqual([SessionId('s1')])
    expect(basename(target.path)).toBe('orphan-target')

    await result.fiber.dispose()
    const warn = vi.fn()
    const restarted = await harness({
      pool,
      sessions,
      beforeRegistry: (ctx) => { vi.spyOn(ctx.logger, 'warn').mockImplementation(warn) },
    })
    expect(restarted.registry.list().find(workspace => workspace.id === target.id)?.sessionIds).toEqual(['s1'])
    expect(restarted.registry.archivedSessionIds).toEqual(['s2'])
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('filtered session'))
  })

  it('rejects attaching one session account to a second live workspace', async () => {
    const firstDir = await makeDir('dedupe-first')
    const secondDir = await makeDir('dedupe-second')
    const result = await harness({ sessions: [header('shared', firstDir, 100)] })
    const first = result.registry.list().find(workspace => workspace.path === firstDir)!
    const second = await result.registry.create(secondDir, 'Second')
    await first.attachSession(SessionId('shared'))

    await expect(second.attachSession(SessionId('shared')))
      .rejects.toThrow(/already accounted by another workspace/)
    expect(first.sessionIds).toEqual(['shared'])
    expect(second.sessionIds).toEqual([])
    expect(storedRecord(result.pool, first.id).sessionIds).toContain('shared')
    expect(storedRecord(result.pool, second.id).sessionIds).not.toContain('shared')
  })

  it('restores a live-workspace archive in place and validates target restores', async () => {
    const dir = await makeDir('restore-in-place')
    const result = await harness({ sessions: [header('s1', dir, 100), header('s2', dir, 200)] })
    const workspace = result.registry.list()[0]!
    await result.registry.archiveSession(SessionId('s1'))
    await result.registry.restoreArchivedSession(SessionId('s1'))
    expect(result.registry.archivedSessionIds).toEqual([])
    expect(workspace.sessionIds).toContain('s1')
    await expect(result.registry.restoreArchivedSession(SessionId('s1'))).resolves.toBeUndefined()

    await expect(result.registry.restoreArchivedSession(SessionId('s2'), WorkspaceId('missing')))
      .rejects.toBeInstanceOf(WorkspaceRestoreTargetUnknownError)
    await expect(result.registry.restoreArchivedSession(SessionId('s2'), workspace.id))
      .rejects.toBeInstanceOf(WorkspaceNotArchivedError)
    expect(workspace.sessionIds).toEqual(['s2', 's1'])
  })

  it('permanently deletes only archived sessions and cleans workspace and set accounting', async () => {
    const dir = await makeDir('delete-archived')
    const result = await harness({ sessions: [header('s1', dir, 100), header('s2', dir, 200), header('s3', dir, 300)] })
    const workspace = result.registry.list()[0]!
    await result.registry.archiveSession(SessionId('s1'))
    await result.registry.archiveSession(SessionId('s2'))
    await expect(result.registry.deleteArchivedSessions([SessionId('s3')]))
      .rejects.toBeInstanceOf(WorkspaceNotArchivedError)
    expect(result.remove).not.toHaveBeenCalled()

    await expect(result.registry.deleteArchivedSessions([SessionId('s1'), SessionId('s2'), SessionId('s1')]))
      .resolves.toEqual([SessionId('s1'), SessionId('s2')])
    expect(result.remove.mock.calls.map(call => call[0])).toEqual([SessionId('s1'), SessionId('s2')])
    expect(result.registry.archivedSessionIds).toEqual([])
    expect(result.registry.pinnedSessionIds).toEqual([])
    expect(workspace.sessionIds).toEqual(['s3'])
    expect(storedState(result.pool).archivedSessionIds).toEqual([])
    await expect(result.registry.deleteArchivedSessions([])).resolves.toEqual([])
  })

  it('stops activity before deletion and maps unsafe persistence ids', async () => {
    const dir = await makeDir('delete-unsafe')
    const result = await harness({ sessions: [header('s1', dir, 100), header('s2', dir, 200)] })
    await result.registry.archiveSession(SessionId('s1'))
    await result.registry.archiveSession(SessionId('s2'))
    const stops: string[] = []
    result.ctx.on('workspace/session-stop', ({ sessionId }) => { stops.push(String(sessionId)) })
    result.remove.mockRejectedValueOnce(Object.assign(new Error('unsafe path'), {
      name: 'SessionPersistencePathEscapeError',
    }))
    await expect(result.registry.deleteArchivedSessions([SessionId('s1')]))
      .rejects.toBeInstanceOf(WorkspaceInvalidSessionIdError)
    expect(stops).toEqual(['s1'])
    expect(result.registry.archivedSessionIds).toEqual(['s1', 's2'])

    result.remove.mockRejectedValueOnce(new Error('disk failure'))
    await expect(result.registry.deleteArchivedSessions([SessionId('s1')])).rejects.toThrow('disk failure')
    expect(result.registry.archivedSessionIds).toEqual(['s1', 's2'])
    await expect(result.registry.deleteArchivedSessions([SessionId('s1')])).resolves.toEqual([SessionId('s1')])
    expect(result.registry.archivedSessionIds).toEqual(['s2'])
  })

  it('ignores blank title events and reports an untitled live archive', async () => {
    const dir = await makeDir('archived-no-title')
    const liveSessions = [header('plain', dir, 100)]
    const result = await harness({ sessions: liveSessions, liveSessions })
    await result.registry.archiveSession(SessionId('plain'))
    const plainEvents = [
      { type: 'turn/start', seq: 0, time: 110, data: { turn: 1 } },
      { type: 'session/title', seq: 1, time: 120, data: { title: '   ' } },
    ]
    vi.spyOn(result.ctx.sessions, 'get').mockReturnValue({
      header: header('plain', dir, 100),
      readEvents: async () => plainEvents,
      snapshotEvents: () => plainEvents,
    } as never)
    const items = await result.registry.listArchivedSessions()
    expect(items).toEqual([expect.objectContaining({
      sessionId: SessionId('plain'), title: '', createdAt: 100, updatedAt: 120, workspaceExists: true,
    })])
  })
})
