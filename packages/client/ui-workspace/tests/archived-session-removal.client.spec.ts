/** Deleted archived Session rows disappear before they can become Ungrouped zombies. */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { ClientSessions } from '@deepseek-ai/dsh-api-session-controller/src/client/sessions/service.ts'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { deriveGroups, UNGROUPED_KEY } from '../src/client/tree.ts'

const sid = (id: string): SessionId => id as SessionId
const wid = (id: string): WorkspaceId => id as WorkspaceId

describe('archived session removal', () => {
  it('removes the ClientSessions row so groupByWorkspace never renders the deleted Session in Ungrouped', async () => {
    const ctx = new Context()
    try {
      const sessions = new ClientSessions(ctx, {} as never)
      const deleted = sid('deleted-archive')
      sessions.handleSessionAdded({
        agentAvailable: true,
        sessionId: deleted,
        updatedAt: 1,
        running: false,
        blank: false,
        cwd: '/projects/alpha',
      })
      await Promise.resolve()
      expect(sessions.list.getSnapshot().ids).toContain(deleted)

      // Workspace membership and the archive set have already dropped the id;
      // until the removal event lands, the row would be an ungrouped stray.
      const workspace: WorkspaceView = {
        workspaceId: wid('alpha'),
        path: '/projects/alpha',
        title: 'Alpha',
        sessionIds: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }
      const rowState = { pinnedSessionIds: [], archivedSessionIds: [], archivedFilter: 'default' as const }
      const view = { expandedGroups: [UNGROUPED_KEY] }
      const before = deriveGroups(sessions.list.getSnapshot(), [workspace], rowState, new Map(), view)
      expect(before.map(group => group.key)).toEqual(['alpha', UNGROUPED_KEY])
      expect(before[1]?.sessions.map(session => session.id)).toEqual([deleted])

      sessions.handleSessionRemoved(deleted)
      await Promise.resolve()
      const list = sessions.list.getSnapshot()
      expect(list.ids).not.toContain(deleted)
      expect(list.byId[deleted]).toBeUndefined()
      const after = deriveGroups(
        list,
        [workspace],
        rowState,
        new Map(),
        view,
      )
      expect(after.map(group => group.key)).toEqual(['alpha'])
      expect(after[0]?.sessions).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
