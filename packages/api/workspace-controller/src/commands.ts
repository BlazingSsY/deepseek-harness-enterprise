/** Workspace command implementation and stable Remote failure mapping. */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { canonicalizePathForFence, isPathUnder } from '@deepseek-ai/dsh-sandbox'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import {
  WorkspaceActiveSessionError,
  WorkspaceActiveSessionsError,
  WorkspaceArchivedSessionPinError,
  WorkspaceInvalidSessionIdError,
  WorkspaceMoveInvalidError,
  WorkspaceNotArchivedError,
  WorkspaceOrderInvalidError,
  WorkspaceRestoreTargetUnknownError,
  WorkspaceUnknownSessionError,
} from '@deepseek-ai/dsh-workspace'
import { errorMessage } from '@deepseek-ai/dsh-error'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { workspaceView } from './feed.ts'
import type {
  ArchivedSessionView,
  WorkspaceArchiveSessionRequest,
  WorkspaceArchiveValue,
  WorkspaceArchiveAllSessionsRequest,
  WorkspaceArchiveAllSessionsValue,
  WorkspaceArchivedSessionsValue,
  WorkspaceCreateRequest,
  WorkspaceCreateValue,
  WorkspaceDeleteArchivedSessionsRequest,
  WorkspaceDeleteArchivedSessionsValue,
  WorkspaceDeleteRequest,
  WorkspaceDeleteValue,
  WorkspaceInsertBeforeRequest,
  WorkspaceInsertSessionBeforeRequest,
  WorkspaceOrderValue,
  WorkspacePinSessionRequest,
  WorkspacePinValue,
  WorkspaceRenameRequest,
  WorkspaceUnarchiveSessionRequest,
  WorkspaceUnpinSessionRequest,
  WorkspaceValue,
} from './types.ts'

/** Implements Workspace mutations against the authoritative registry. */
export class WorkspaceCommands {
  private operationTail = Promise.resolve()

  /**
   * @param ctx - Host context containing the Workspace registry.
   * @param workspaceRoot - Optional containment root; defaults to `process.env.DSH_WORKSPACE_ROOT` when set.
   */
  constructor(private readonly ctx: Context, private readonly workspaceRoot?: string) {}

  private activeWorkspaceRoot(): string | undefined {
    const raw = this.workspaceRoot ?? process.env['DSH_WORKSPACE_ROOT']
    const trimmed = raw?.trim()
    return trimmed ? trimmed : undefined
  }

  /**
   * Create or resolve one Workspace over an existing directory.
   * @param request - directory path to register.
   * @returns the Workspace and whether this call created it.
   */
  create(request: WorkspaceCreateRequest): Promise<WorkspaceCreateValue> {
    return this.enqueue(async () => {
      try {
        let targetPath = request.path
        const fenceRoot = this.activeWorkspaceRoot()
        if (fenceRoot !== undefined) {
          const [canonicalRoot, canonicalTarget] = await Promise.all([
            canonicalizePathForFence(fenceRoot),
            canonicalizePathForFence(request.path),
          ])
          if (!await isPathUnder(canonicalTarget, canonicalRoot)) {
            throw new RemoteError(
              'workspace/invalid-path',
              `cannot create a Workspace at "${request.path}": path is outside the allowed workspace root`,
              { path: request.path },
            )
          }
          targetPath = canonicalTarget
        }
        const existing = await this.ctx.workspaceRegistry.resolveByPath(targetPath)
        if (existing !== undefined) {
          return { workspace: workspaceView(existing), created: false }
        }
        const workspace = await this.ctx.workspaceRegistry.create(targetPath)
        return { workspace: workspaceView(workspace), created: true }
      } catch (error) {
        if (remoteErrorOf(error) !== undefined) throw error
        throw new RemoteError(
          'workspace/invalid-path',
          `cannot create a Workspace at "${request.path}": ${errorMessage(error)}`,
          { path: request.path },
          { cause: error },
        )
      }
    })
  }

  /**
   * Rename one Workspace after serializing title ownership checks.
   * @param request - Workspace identity and proposed title.
   * @returns the updated Workspace projection.
   */
  rename(request: WorkspaceRenameRequest): Promise<WorkspaceValue> {
    const title = request.title.trim()
    if (title === '') {
      return Promise.reject(new RemoteError('gateway/bad-request', 'Workspace rename requires a non-blank title', {}))
    }
    return this.enqueue(async () => {
      const workspace = this.requireWorkspace(request.workspaceId)
      if (title !== workspace.title) {
        if (this.ctx.workspaceRegistry.list().some(candidate =>
          candidate.id !== workspace.id && candidate.title === title)) {
          throw new RemoteError(
            'workspace/name-conflict',
            `Workspace name '${title}' is already in use`,
            { name: title },
          )
        }
        await workspace.setTitle(title)
      }
      return { workspace: workspaceView(workspace) }
    })
  }

  /**
   * Delete one Workspace registration without deleting its directory or Sessions.
   * @param request - Workspace identity to remove.
   * @returns deletion confirmation.
   */
  delete(request: WorkspaceDeleteRequest): Promise<WorkspaceDeleteValue> {
    return this.enqueue(async () => {
      if (!await this.ctx.workspaceRegistry.delete(brandString<WorkspaceId>(request.workspaceId))) {
        throw workspaceNotFound(request.workspaceId)
      }
      return { deleted: true }
    })
  }

  /**
   * Move one Workspace within the durable registry order.
   * @param request - moved Workspace and optional anchor.
   * @returns the complete resulting Workspace order.
   */
  async insertBefore(request: WorkspaceInsertBeforeRequest): Promise<WorkspaceOrderValue> {
    try {
      const workspaceIds = await this.ctx.workspaceRegistry.insertBefore(
        brandString<WorkspaceId>(request.workspaceId),
        request.beforeWorkspaceId === undefined
          ? undefined
          : brandString<WorkspaceId>(request.beforeWorkspaceId),
      )
      return { workspaceIds: [...workspaceIds] }
    } catch (error) {
      if (!(error instanceof WorkspaceOrderInvalidError)) throw error
      throw workspaceNotFound(error.workspaceId)
    }
  }

  /**
   * Move one accounted Session within a Workspace's manual order.
   * @param request - Workspace, Session, and optional anchor identities.
   * @returns the updated Workspace projection.
   */
  async insertSessionBefore(request: WorkspaceInsertSessionBeforeRequest): Promise<WorkspaceValue> {
    const workspace = this.requireWorkspace(request.workspaceId)
    try {
      await workspace.insertSessionBefore(request.sessionId, request.beforeSessionId)
    } catch (error) {
      if (!(error instanceof WorkspaceMoveInvalidError)) throw error
      throw new RemoteError(
        'workspace/move-invalid',
        error.message,
        {
          workspaceId: request.workspaceId,
          sessionId: request.sessionId,
          ...request.beforeSessionId === undefined
            ? {}
            : { beforeSessionId: request.beforeSessionId },
        },
        { cause: error },
      )
    }
    return { workspace: workspaceView(workspace) }
  }

  /**
   * Add one known Session to the registry-global archive set. Without
   * `stopActivity` a Session with running work is refused as
   * `workspace/session-active` with the activity the registry's providers
   * reported; with it, the providers stop that work first.
   * @param request - Session identity to archive and whether to stop its work.
   * @returns the complete resulting archive set.
   */
  async archiveSession(request: WorkspaceArchiveSessionRequest): Promise<WorkspaceArchiveValue> {
    try {
      await this.ctx.workspaceRegistry.archiveSession(
        request.sessionId,
        request.stopActivity === true ? { stopActivity: true } : {},
      )
    } catch (error) {
      if (error instanceof WorkspaceUnknownSessionError) {
        throw new RemoteError('session/not-found', error.message, { sessionId: request.sessionId }, { cause: error })
      }
      if (error instanceof WorkspaceActiveSessionError) {
        throw new RemoteError(
          'workspace/session-active',
          error.message,
          { sessionId: request.sessionId, activity: error.activity },
          { cause: error },
        )
      }
      throw error
    }
    return { archivedSessionIds: [...this.ctx.workspaceRegistry.archivedSessionIds] }
  }

  /**
   * Archive every unarchived Session one Workspace accounts. When any of them
   * has running work the call is refused as `workspace/sessions-active`
   * without a write, naming every active Session.
   * @param request - Workspace identity.
   * @returns the complete resulting archive set and the Sessions this call archived.
   */
  async archiveAllSessions(
    request: WorkspaceArchiveAllSessionsRequest,
  ): Promise<WorkspaceArchiveAllSessionsValue> {
    let archived: readonly SessionId[] | undefined
    try {
      archived = await this.ctx.workspaceRegistry.archiveAllSessions(
        brandString<WorkspaceId>(request.workspaceId),
      )
    } catch (error) {
      if (!(error instanceof WorkspaceActiveSessionsError)) throw error
      throw new RemoteError(
        'workspace/sessions-active',
        error.message,
        { workspaceId: request.workspaceId, sessions: error.sessions },
        { cause: error },
      )
    }
    if (archived === undefined) throw workspaceNotFound(request.workspaceId)
    return {
      archivedSessionIds: [...this.ctx.workspaceRegistry.archivedSessionIds],
      newlyArchivedSessionIds: [...archived],
    }
  }

  /**
   * List every archived Session with its title, last activity, and owning live
   * Workspace facts. Archived Sessions whose original Workspace was deleted
   * report `workspaceExists: false` for unclassified grouping.
   * @returns complete archived Session list.
   */
  async listArchivedSessions(): Promise<WorkspaceArchivedSessionsValue> {
    const items: ArchivedSessionView[] = (await this.ctx.workspaceRegistry.listArchivedSessions()).map(item => ({
      sessionId: item.sessionId,
      title: item.title,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      ...(item.workspaceId === undefined ? {} : { workspaceId: item.workspaceId }),
      ...(item.workspaceTitle === undefined ? {} : { workspaceTitle: item.workspaceTitle }),
      ...(item.workspacePath === undefined ? {} : { workspacePath: item.workspacePath }),
      workspaceExists: item.workspaceExists,
    }))
    return { items }
  }

  /**
   * Drop one Session from the registry-global archive set, optionally moving
   * it into a live target Workspace (orphaned archives use this path).
   * An id that is not archived is not an error without a target: the call is
   * idempotent, so a lost race with another surface resolves as a no-op.
   * @param request - Session identity to unarchive and optional target Workspace.
   * @returns the complete resulting archive set.
   */
  async unarchiveSession(request: WorkspaceUnarchiveSessionRequest): Promise<WorkspaceArchiveValue> {
    try {
      if (request.targetWorkspaceId === undefined) {
        await this.ctx.workspaceRegistry.unarchiveSession(request.sessionId)
      } else {
        await this.ctx.workspaceRegistry.restoreArchivedSession(
          request.sessionId,
          brandString<WorkspaceId>(request.targetWorkspaceId),
        )
      }
    } catch (error) {
      if (error instanceof WorkspaceRestoreTargetUnknownError) throw workspaceNotFound(error.workspaceId)
      if (error instanceof WorkspaceNotArchivedError) {
        throw new RemoteError(
          'workspace/session-not-archived',
          error.message,
          { sessionId: error.sessionId },
          { cause: error },
        )
      }
      throw error
    }
    return { archivedSessionIds: [...this.ctx.workspaceRegistry.archivedSessionIds] }
  }

  /**
   * Permanently delete archived Sessions from indexes and physical storage.
   * Only archived ids are accepted; active Sessions are rejected with
   * `workspace/session-not-archived`.
   * @param request - Archived Session identities to delete permanently.
   * @returns deleted ids and the complete resulting archive set.
   */
  async deleteArchivedSessions(
    request: WorkspaceDeleteArchivedSessionsRequest,
  ): Promise<WorkspaceDeleteArchivedSessionsValue> {
    return await this.enqueue(async () => {
      try {
        const deletedSessionIds = await this.ctx.workspaceRegistry.deleteArchivedSessions(request.sessionIds)
        return {
          deletedSessionIds: [...deletedSessionIds],
          archivedSessionIds: [...this.ctx.workspaceRegistry.archivedSessionIds],
        }
      } catch (error) {
        if (error instanceof WorkspaceNotArchivedError) {
          throw new RemoteError(
            'workspace/session-not-archived',
            error.message,
            { sessionId: error.sessionId },
            { cause: error },
          )
        }
        if (error instanceof WorkspaceInvalidSessionIdError) {
          throw new RemoteError(
            'workspace/invalid-session-id',
            error.message,
            { sessionId: error.sessionId },
            { cause: error },
          )
        }
        throw error
      }
    })
  }

  /**
   * Add one known unarchived Session to the registry-global pin set.
   * @param request - Session identity to pin.
   * @returns the complete resulting pin set, most recently pinned first.
   */
  async pinSession(request: WorkspacePinSessionRequest): Promise<WorkspacePinValue> {
    try {
      await this.ctx.workspaceRegistry.pinSession(request.sessionId)
    } catch (error) {
      if (error instanceof WorkspaceUnknownSessionError) {
        throw new RemoteError('session/not-found', error.message, { sessionId: request.sessionId }, { cause: error })
      }
      if (error instanceof WorkspaceArchivedSessionPinError) {
        throw new RemoteError('gateway/bad-request', error.message, {}, { cause: error })
      }
      throw error
    }
    return { pinnedSessionIds: [...this.ctx.workspaceRegistry.pinnedSessionIds] }
  }

  /**
   * Drop one Session from the registry-global pin set. An id that is not
   * pinned is not an error: the call is idempotent, so a lost race with
   * another surface resolves as a no-op.
   * @param request - Session identity to unpin.
   * @returns the complete resulting pin set, most recently pinned first.
   */
  async unpinSession(request: WorkspaceUnpinSessionRequest): Promise<WorkspacePinValue> {
    await this.ctx.workspaceRegistry.unpinSession(request.sessionId)
    return { pinnedSessionIds: [...this.ctx.workspaceRegistry.pinnedSessionIds] }
  }

  private requireWorkspace(workspaceId: WorkspaceId): Workspace {
    const workspace = this.ctx.workspaceRegistry.get(brandString<WorkspaceId>(workspaceId))
    if (workspace === undefined) throw workspaceNotFound(workspaceId)
    return workspace
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationTail.then(operation)
    this.operationTail = result.then(() => undefined, () => undefined)
    return result
  }
}

function workspaceNotFound(workspaceId: WorkspaceId): RemoteError<'workspace/not-found'> {
  return new RemoteError(
    'workspace/not-found',
    `Workspace "${workspaceId}" not found`,
    { workspaceId },
  )
}
