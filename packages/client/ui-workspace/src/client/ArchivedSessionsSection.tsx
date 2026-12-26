/**
 * Settings section listing archived Sessions grouped by owning Workspace.
 * Pure presentation: data and callbacks arrive through the registration
 * inject face, while local state owns selection, dialogs, and in-flight UX.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  Button, Checkbox, IconArchiveOutlineRegular, Modal, relativeTime,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  ArchivedSessionView, WorkspaceId, WorkspaceView,
} from '@deepseek-ai/dsh-api-workspace-controller/client'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ArchivedSessionsProps } from './contract/slots.ts'
import css from './ArchivedSessionsSection.module.css'

interface ArchivedGroup {
  readonly key: string
  readonly title: string
  readonly path?: string
  readonly workspaceId?: WorkspaceId
  readonly workspaceExists: boolean
  readonly items: readonly ArchivedSessionView[]
}

function errorText(reason: unknown, t: ArchivedSessionsProps['t']): string {
  const rpc = typeof reason === 'object' && reason !== null && 'rpcError' in reason
    ? (reason as { rpcError?: { code?: unknown; message?: unknown } }).rpcError
    : undefined
  if (typeof rpc?.code === 'string') {
    switch (rpc.code) {
      case 'workspace/session-not-archived':
        return t('archived.error.notArchived')
      case 'workspace/not-found':
        return t('archived.error.notFound')
      case 'workspace/invalid-session-id':
        return t('archived.error.invalidSessionId')
      default:
        return typeof rpc.message === 'string' && rpc.message !== ''
          ? `${rpc.code}: ${rpc.message}`
          : rpc.code
    }
  }
  return reason instanceof Error ? reason.message : String(reason)
}

function displayTitle(item: ArchivedSessionView, t: ArchivedSessionsProps['t']): string {
  return item.title.trim() === '' ? t('session.untitled') : item.title
}

function updatedLabel(
  updatedAt: number,
  now: number,
  t: ArchivedSessionsProps['t'],
): string {
  const { unit, n } = relativeTime(updatedAt, now)
  return unit === 'now'
    ? t('time.now')
    : t('time.ago', { t: t(`time.${unit}`, { n }) })
}

function buildGroups(
  items: readonly ArchivedSessionView[],
  workspaces: readonly WorkspaceView[],
  defaultWorkspaceName: string,
  unclassifiedLabel: string,
): ArchivedGroup[] {
  const liveIndex = new Map<WorkspaceId, number>()
  workspaces.forEach((workspace, index) => { liveIndex.set(workspace.workspaceId, index) })
  const byKey = new Map<string, {
    key: string
    title: string
    path?: string
    workspaceId: WorkspaceId
    workspaceExists: boolean
    items: ArchivedSessionView[]
  }>()
  const unclassified: ArchivedSessionView[] = []
  for (const item of items) {
    if (!item.workspaceExists || item.workspaceId === undefined) {
      unclassified.push(item)
      continue
    }
    const workspaceId = item.workspaceId
    const key = `workspace:${workspaceId}`
    let group = byKey.get(key)
    if (group === undefined) {
      const workspace = workspaces.find(candidate => candidate.workspaceId === workspaceId)
      const path = workspace?.path ?? item.workspacePath
      group = {
        key,
        title: workspace === undefined
          ? (item.workspaceTitle ?? workspaceId)
          : workspaceDisplayTitle(workspace.title, defaultWorkspaceName),
        ...(path === undefined ? {} : { path }),
        workspaceId,
        workspaceExists: true,
        items: [],
      }
      byKey.set(key, group)
    }
    group.items.push(item)
  }
  const live = [...byKey.values()].sort((left, right) => {
    const leftRank = liveIndex.get(left.workspaceId) ?? Number.MAX_SAFE_INTEGER
    const rightRank = liveIndex.get(right.workspaceId) ?? Number.MAX_SAFE_INTEGER
    return leftRank - rightRank || left.title.localeCompare(right.title)
  })
  return unclassified.length === 0
    ? live
    : [...live, { key: 'unclassified', title: unclassifiedLabel, workspaceExists: false, items: unclassified }]
}

interface ArchivedGroupHeaderProps {
  readonly group: ArchivedGroup
  readonly groupIds: readonly SessionId[]
  readonly checked: boolean
  readonly onToggleGroup: (ids: readonly SessionId[], checked: boolean) => void
  readonly t: ArchivedSessionsProps['t']
}

function ArchivedGroupHeader({ group, groupIds, checked, onToggleGroup, t }: ArchivedGroupHeaderProps) {
  const handleChange = useCallback((nextChecked: boolean): void => {
    onToggleGroup(groupIds, nextChecked)
  }, [groupIds, onToggleGroup])
  return (
    <div className={css.groupHeader}>
      <Checkbox
        checked={checked}
        onChange={handleChange}
        label={group.title}
        className={css.groupCheckbox}
      />
      {group.path !== undefined && group.path !== '' && (
        <span className={css.groupPath} title={group.path}>{group.path}</span>
      )}
      <span className={css.groupCount}>
        {t(group.items.length === 1 ? 'sessions.count.one' : 'sessions.count.other', { n: group.items.length })}
      </span>
    </div>
  )
}

interface ArchivedSessionRowProps {
  readonly item: ArchivedSessionView
  readonly checked: boolean
  readonly busy: boolean
  readonly now: number
  readonly onToggleOne: (sessionId: SessionId, checked: boolean) => void
  readonly onRequestRestore: (item: ArchivedSessionView) => void
  readonly onRequestDelete: (sessionIds: readonly SessionId[]) => void
  readonly t: ArchivedSessionsProps['t']
}

function ArchivedSessionRow({
  item, checked, busy, now, onToggleOne, onRequestRestore, onRequestDelete, t,
}: ArchivedSessionRowProps) {
  const title = displayTitle(item, t)
  const handleToggle = useCallback((nextChecked: boolean): void => {
    onToggleOne(item.sessionId, nextChecked)
  }, [item.sessionId, onToggleOne])
  const handleRestore = useCallback((): void => {
    onRequestRestore(item)
  }, [item, onRequestRestore])
  const handleDelete = useCallback((): void => {
    onRequestDelete([item.sessionId])
  }, [item.sessionId, onRequestDelete])
  return (
    <li className={css.row}>
      <Checkbox
        checked={checked}
        onChange={handleToggle}
        label={title}
        className={css.rowTitle}
      />
      <span className={css.time}>{updatedLabel(item.updatedAt, now, t)}</span>
      <div className={css.rowActions}>
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={handleRestore}
        >
          {t('archived.restore')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          className={css.dangerAction}
          disabled={busy}
          onClick={handleDelete}
        >
          {t('archived.delete')}
        </Button>
      </div>
    </li>
  )
}

/**
 * Render the archived-sessions management panel.
 * @param props - settings owner share, locale seat, and archived-session callbacks.
 * @returns grouped archived sessions, restore flows, and permanent deletion confirmation.
 */
export function ArchivedSessionsSection({
  listArchivedSessions, restoreArchivedSession, deleteArchivedSessions,
  useWorkspaces, useSessions, t,
}: ArchivedSessionsProps) {
  const workspaceSnapshot = useWorkspaces(state => state)
  const sessionSnapshot = useSessions(state => state)
  const archivedKey = workspaceSnapshot.archivedSessionIds.join('\u0001')
  const [state, setState] = useState<{
    status: 'loading' | 'ready' | 'error'
    items: readonly ArchivedSessionView[]
    error: string
  }>({ status: 'loading', items: [], error: '' })
  const [selected, setSelected] = useState<ReadonlySet<SessionId>>(() => new Set())
  const [pendingDelete, setPendingDelete] = useState<readonly SessionId[] | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [restoringId, setRestoringId] = useState<SessionId | null>(null)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [targetRequest, setTargetRequest] = useState<{ sessionId: SessionId; title: string } | null>(null)
  const [targetWorkspaceId, setTargetWorkspaceId] = useState<WorkspaceId | undefined>(undefined)
  const requestGeneration = useRef(0)

  const refresh = useCallback(async () => {
    const generation = ++requestGeneration.current
    setState({ status: 'loading', items: [], error: '' })
    try {
      const items = await listArchivedSessions()
      if (generation !== requestGeneration.current) return
      setState({ status: 'ready', items, error: '' })
      setSelected((previous) => {
        const present = new Set(items.map(item => item.sessionId))
        const next = new Set([...previous].filter(id => present.has(id)))
        return next.size === previous.size ? previous : next
      })
    } catch (reason: unknown) {
      if (generation !== requestGeneration.current) return
      setState({ status: 'error', items: [], error: errorText(reason, t) })
    }
  }, [listArchivedSessions, t])

  useEffect(() => {
    void refresh()
  }, [refresh, archivedKey])

  useEffect(() => () => { requestGeneration.current += 1 }, [])

  const defaultWorkspaceName = t('workspace.defaultName')
  const groups = useMemo(
    () => buildGroups(state.items, workspaceSnapshot.items, defaultWorkspaceName, t('archived.group.unclassified')),
    [state.items, workspaceSnapshot.items, defaultWorkspaceName, t],
  )
  const allIds = useMemo(() => state.items.map(item => item.sessionId), [state.items])
  const allSelected = allIds.length > 0 && allIds.every(id => selected.has(id))
  const now = Date.now()
  const busy = deleting || restoringId !== null
  const activeWorkspaceId = (() => {
    const main = Object.values(sessionSnapshot.byId)
      .find(summary => (summary.retainedBy.mainView ?? 0) > 0)
    if (main?.cwd === undefined) return undefined
    return workspaceSnapshot.items.find(workspace => workspace.path === main.cwd)?.workspaceId
  })()

  const toggleOne = useCallback((sessionId: SessionId, checked: boolean): void => {
    setSelected((previous) => {
      const next = new Set(previous)
      if (checked) next.add(sessionId)
      else next.delete(sessionId)
      return next
    })
  }, [])
  const toggleGroup = useCallback((ids: readonly SessionId[], checked: boolean): void => {
    setSelected((previous) => {
      const next = new Set(previous)
      for (const id of ids) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }, [])
  const toggleAll = useCallback((checked: boolean): void => {
    setSelected(checked ? new Set(allIds) : new Set())
  }, [allIds])

  const performRestore = useCallback(async (sessionId: SessionId, targetWorkspaceIdValue?: WorkspaceId): Promise<void> => {
    setRestoringId(sessionId)
    setRestoreError(null)
    setStatusMessage(null)
    try {
      await restoreArchivedSession(sessionId, targetWorkspaceIdValue)
      setState(previous => ({
        ...previous,
        items: previous.items.filter(item => item.sessionId !== sessionId),
      }))
      setSelected((previous) => {
        if (!previous.has(sessionId)) return previous
        const next = new Set(previous)
        next.delete(sessionId)
        return next
      })
      setStatusMessage(t('archived.restored'))
      setTargetRequest(null)
    } catch (reason: unknown) {
      setRestoreError(t('archived.restoreFailed', { message: errorText(reason, t) }))
    } finally {
      setRestoringId(null)
    }
  }, [restoreArchivedSession, t])

  const requestRestore = useCallback((item: ArchivedSessionView): void => {
    /* v8 ignore next -- row and modal actions disable while a restore or delete is in flight. */
    if (busy) return
    setStatusMessage(null)
    setRestoreError(null)
    if (item.workspaceExists) {
      void performRestore(item.sessionId)
      return
    }
    const liveWorkspaces = workspaceSnapshot.items
    if (liveWorkspaces.length === 0) {
      setRestoreError(t('archived.noWorkspaces'))
      return
    }
    if (liveWorkspaces.length === 1) {
      void performRestore(item.sessionId, liveWorkspaces[0]?.workspaceId)
      return
    }
    setTargetWorkspaceId(activeWorkspaceId ?? liveWorkspaces[0]?.workspaceId)
    setTargetRequest({ sessionId: item.sessionId, title: displayTitle(item, t) })
  }, [activeWorkspaceId, busy, performRestore, t, workspaceSnapshot.items])

  const requestDelete = useCallback((sessionIds: readonly SessionId[]): void => {
    /* v8 ignore next -- deletion buttons disable while busy and batch deletion requires a selection. */
    if (busy || sessionIds.length === 0) return
    setStatusMessage(null)
    setRestoreError(null)
    setDeleteError(null)
    setPendingDelete(sessionIds)
  }, [busy])

  const closeDelete = useCallback((): void => {
    if (deleting) return
    setPendingDelete(null)
    setDeleteError(null)
  }, [deleting])

  const confirmDelete = useCallback(async (): Promise<void> => {
    /* v8 ignore next -- the confirmation button exists only inside an open non-deleting dialog. */
    if (pendingDelete === null || deleting) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await deleteArchivedSessions(pendingDelete)
      const deleted = new Set(pendingDelete)
      setState(previous => ({
        ...previous,
        items: previous.items.filter(item => !deleted.has(item.sessionId)),
      }))
      setSelected((previous) => {
        const next = new Set([...previous].filter(id => !deleted.has(id)))
        return next.size === previous.size ? previous : next
      })
      setPendingDelete(null)
      setStatusMessage(t('archived.deleted'))
    } catch (reason: unknown) {
      setDeleteError(t('archived.deleteFailed', { message: errorText(reason, t) }))
    } finally {
      setDeleting(false)
    }
  }, [deleteArchivedSessions, deleting, pendingDelete, t])

  const closeTarget = useCallback((): void => {
    if (restoringId !== null) return
    setTargetRequest(null)
    setRestoreError(null)
  }, [restoringId])

  const handleBatchDelete = useCallback((): void => {
    requestDelete([...selected])
  }, [requestDelete, selected])

  const handleRefresh = useCallback((): void => {
    void refresh()
  }, [refresh])

  const handleConfirmRestore = useCallback((): void => {
    /* v8 ignore next -- the confirm button is disabled until a target workspace is selected. */
    if (targetRequest === null || targetWorkspaceId === undefined) return
    void performRestore(targetRequest.sessionId, targetWorkspaceId)
  }, [performRestore, targetRequest, targetWorkspaceId])

  const handleConfirmDelete = useCallback((): void => {
    void confirmDelete()
  }, [confirmDelete])

  const deleteDescription = (() => {
    if (pendingDelete === null) return undefined
    const [singleId] = pendingDelete
    if (pendingDelete.length === 1 && singleId !== undefined) {
      const item = state.items.find(candidate => candidate.sessionId === singleId)
      return t('archived.deleteConfirm.desc.one', {
        title: item === undefined ? singleId : displayTitle(item, t),
      })
    }
    return t('archived.deleteConfirm.desc.other', { n: pendingDelete.length })
  })()

  return (
    <div className={css.section}>
      {state.status === 'ready' && state.items.length > 0 && (
        <div className={css.toolbar}>
          <Checkbox
            checked={allSelected}
            onChange={toggleAll}
            label={t('archived.selectAll')}
            className={css.toolbarCheckbox}
          />
          {selected.size > 0 && (
            <span className={css.selectedCount} role="status">
              {t('archived.selected', { n: selected.size })}
            </span>
          )}
          <Button
            variant="outline"
            size="sm"
            className={clsx(css.dangerAction, css.batchDelete)}
            disabled={busy || selected.size === 0}
            onClick={handleBatchDelete}
          >
            {t('archived.deleteSelected')}
          </Button>
        </div>
      )}
      {statusMessage !== null && <div className={css.notice} role="status">{statusMessage}</div>}
      {restoreError !== null && targetRequest === null && (
        <div className={css.alert} role="alert">{restoreError}</div>
      )}
      {state.status === 'loading' && (
        <div className={css.status} role="status">{t('archived.loading')}</div>
      )}
      {state.status === 'error' && (
        <div className={css.failure} role="alert">
          <span>{t('archived.loadFailed', { message: state.error })}</span>
          <Button variant="outline" size="sm" onClick={handleRefresh}>{t('archived.retry')}</Button>
        </div>
      )}
      {state.status === 'ready' && state.items.length === 0 && (
        <div className={css.empty}>
          <IconArchiveOutlineRegular size={24} />
          <p>{t('archived.empty')}</p>
        </div>
      )}
      {state.status === 'ready' && groups.map((group) => {
        const groupIds = group.items.map(item => item.sessionId)
        const groupSelected = groupIds.length > 0 && groupIds.every(id => selected.has(id))
        return (
          <section key={group.key} className={css.group} aria-label={group.title}>
            <ArchivedGroupHeader
              group={group}
              groupIds={groupIds}
              checked={groupSelected}
              onToggleGroup={toggleGroup}
              t={t}
            />
            <ul className={css.list}>
              {group.items.map(item => (
                <ArchivedSessionRow
                  key={item.sessionId}
                  item={item}
                  checked={selected.has(item.sessionId)}
                  busy={busy}
                  now={now}
                  onToggleOne={toggleOne}
                  onRequestRestore={requestRestore}
                  onRequestDelete={requestDelete}
                  t={t}
                />
              ))}
            </ul>
          </section>
        )
      })}
      <Modal
        open={targetRequest !== null}
        onClose={closeTarget}
        closeLabel={t('close')}
        title={t('archived.restoreTarget.title')}
        description={t('archived.restoreTarget.desc')}
        footer={(
          <>
            <Button variant="outline" disabled={restoringId !== null} onClick={closeTarget}>
              {t('cancel')}
            </Button>
            <Button
              variant="primary"
              disabled={restoringId !== null || targetWorkspaceId === undefined}
              onClick={handleConfirmRestore}
            >
              {t('archived.restore')}
            </Button>
          </>
        )}
      >
        <label className={css.field}>
          <span>{t('archived.restoreTarget.label')}</span>
          <select
            className={css.select}
            value={targetWorkspaceId ?? ''}
            disabled={restoringId !== null}
            data-modal-autofocus
            onChange={(event) => { setTargetWorkspaceId(event.target.value as WorkspaceId) }}
          >
            {workspaceSnapshot.items.map(workspace => (
              <option key={workspace.workspaceId} value={workspace.workspaceId}>
                {workspaceDisplayTitle(workspace.title, defaultWorkspaceName)}
              </option>
            ))}
          </select>
        </label>
        {restoreError !== null && <div className={css.alert} role="alert">{restoreError}</div>}
      </Modal>
      <Modal
        open={pendingDelete !== null}
        onClose={closeDelete}
        closeLabel={t('close')}
        title={t('archived.deleteConfirm.title')}
        {...(deleteDescription === undefined ? {} : { description: deleteDescription })}
        footer={(
          <>
            <Button variant="outline" disabled={deleting} onClick={closeDelete}>{t('cancel')}</Button>
            <Button
              variant="outline"
              className={css.dangerAction}
              disabled={deleting}
              onClick={handleConfirmDelete}
            >
              {t('archived.deleteConfirm.action')}
            </Button>
          </>
        )}
      >
        {deleting && <div className={css.status} role="status">{t('archived.deleteConfirm.pending')}</div>}
        {deleteError !== null && <div className={css.alert} role="alert">{deleteError}</div>}
      </Modal>
    </div>
  )
}
