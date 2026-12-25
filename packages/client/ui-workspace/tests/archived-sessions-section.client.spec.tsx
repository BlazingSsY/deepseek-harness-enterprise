// @vitest-environment jsdom
import { contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { allowAllAccess, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type {
  ArchivedSessionView, WorkspaceId, WorkspaceSnapshot, WorkspaceView,
} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { ArchivedSessionsProps } from '../src/client/contract/slots.ts'
import { ArchivedSessionsSection } from '../src/client/ArchivedSessionsSection.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

const sid = (id: string) => id as SessionId
const wid = (id: string) => id as WorkspaceId
const t = makeTranslate(zh, commonZh)
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })
const noStatus: SessionStatusSnapshot = new Map()
const emptySessions: SessionListState = { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }

function hook<T>(snapshot: T) {
  return function select<S>(selector: (state: T) => S): S { return selector(snapshot) }
}

function workspace(id: string, path = `/projects/${id}`, title = id): WorkspaceView {
  return {
    workspaceId: wid(id), path, title, sessionIds: [],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function workspaceState(
  items: readonly WorkspaceView[],
  archivedSessionIds: readonly SessionId[] = [],
): WorkspaceSnapshot {
  return { items, archivedSessionIds, pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }
}

function sessionState(main: { cwd?: string } | undefined, blank = false): SessionListState {
  if (main === undefined) return emptySessions
  const summary: SessionSummary = {
    id: sid('main'), displayTitle: 'Main', running: false, blank, updatedAt: 1,
    retainedBy: { mainView: 1 }, ...(main.cwd === undefined ? {} : { cwd: main.cwd }),
  }
  return { ids: [summary.id], byId: { [summary.id]: summary }, phase: 'ready', projectionsBySession: {} }
}

function archived(id: string, overrides: Partial<ArchivedSessionView> = {}): ArchivedSessionView {
  return {
    sessionId: sid(id), title: id, createdAt: 1, updatedAt: Date.now() - 5 * 60_000,
    workspaceExists: false, ...overrides,
  }
}

function mount(overrides: Partial<ArchivedSessionsProps> = {}) {
  const props: ArchivedSessionsProps = {
    close: vi.fn(),
    listArchivedSessions: vi.fn(async () => [] as readonly ArchivedSessionView[]),
    restoreArchivedSession: vi.fn(async () => {}),
    deleteArchivedSessions: vi.fn(async () => {}),
    useWorkspaces: hook(workspaceState([])),
    useSessions: hook(emptySessions),
    useSessionStatus: hook(noStatus),
    useSessionRetainInfo: () => undefined,
    usePanelInfo,
    useContextMenu: contextMenuHook(),
    useResource,
    ...responsiveHooks(),
    ...themeHooks(),
    ...allowAllAccess,
    t,
    ...overrides,
  }
  const view = render(<ArchivedSessionsSection {...props} />)
  return { view, props }
}

describe('ArchivedSessionsSection', () => {
  it('shows loading, then groups live workspaces before unclassified sessions and renders titles and times', async () => {
    const pending = Promise.withResolvers<readonly ArchivedSessionView[]>()
    const list = vi.fn(() => pending.promise)
    const items: ArchivedSessionView[] = [
      archived('alpha-one', {
        title: 'Alpha one', workspaceExists: true, workspaceId: wid('a'), workspaceTitle: 'Workspace A', workspacePath: '/a',
        updatedAt: Date.now(),
      }),
      archived('blank-title', {
        title: '  ', workspaceExists: true, workspaceId: wid('a'), workspaceTitle: 'Workspace A', workspacePath: '/a',
      }),
      archived('legacy', {
        title: 'Legacy', workspaceExists: true, workspaceId: wid('legacy'), workspaceTitle: 'Old name', workspacePath: '/old',
      }),
      archived('legacy-two', {
        title: 'Legacy two', workspaceExists: true, workspaceId: wid('legacy-two'),
      }),
      archived('orphan', { title: 'Orphan', workspaceExists: true }),
      archived('unclassified', { title: 'Loose', workspaceExists: false }),
    ]
    const { view } = mount({
      listArchivedSessions: list,
      useWorkspaces: hook(workspaceState([
        workspace('a', '/a', 'Workspace A'),
        workspace('b', '/b', 'Workspace B'),
      ], [sid('alpha-one'), sid('blank-title'), sid('legacy'), sid('legacy-two'), sid('orphan'), sid('unclassified')])),
    })
    expect(screen.getByText('正在加载已归档会话…')).toBeTruthy()
    pending.resolve(items)
    await screen.findByText('Alpha one')
    expect(list).toHaveBeenCalledOnce()
    const groups = screen.getAllByRole('region')
    expect(groups.map(group => group.getAttribute('aria-label')).sort()).toEqual([
      'Old name', 'Workspace A', 'legacy-two', '未分类',
    ].sort())
    const groupA = screen.getByRole('region', { name: 'Workspace A' })
    const oldGroup = screen.getByRole('region', { name: 'Old name' })
    const legacyGroup = screen.getByRole('region', { name: 'legacy-two' })
    const unclassifiedGroup = screen.getByRole('region', { name: '未分类' })
    expect(within(groupA).getByText('/a')).toBeTruthy()
    expect(within(groupA).getByText('2 个会话')).toBeTruthy()
    expect(within(groupA).getByText('未命名')).toBeTruthy()
    expect(within(oldGroup).getByText('/old')).toBeTruthy()
    expect(within(oldGroup).getByText('1 个会话')).toBeTruthy()
    expect(within(legacyGroup).queryByText(/^\/projects/)).toBeNull()
    expect(within(unclassifiedGroup).getByText('Loose')).toBeTruthy()
    expect(screen.getAllByText('刚刚')).toHaveLength(1)
    expect(screen.getAllByText(/前$/).length).toBeGreaterThan(0)
    // Select all toggles every checkbox and enables batch deletion.
    const selectAll = screen.getByRole<HTMLInputElement>('checkbox', { name: '全选' })
    fireEvent.click(selectAll)
    expect(selectAll.checked).toBe(true)
    expect(screen.getByText('已选择 6 个会话')).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '批量彻底删除' }).disabled).toBe(false)
    fireEvent.click(selectAll)
    expect(screen.queryByText(/已选择/)).toBeNull()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '批量彻底删除' }).disabled).toBe(true)
    // Group checkbox toggles its own items.
    const groupAll = within(groupA).getByRole<HTMLInputElement>('checkbox', { name: 'Workspace A' })
    fireEvent.click(groupAll)
    fireEvent.click(groupAll)
    expect(groupAll.checked).toBe(false)
    expect(screen.queryByText(/已选择/)).toBeNull()
    // Individual checkbox toggles one item.
    const itemCheckbox = screen.getByRole('checkbox', { name: 'Alpha one' })
    fireEvent.click(itemCheckbox)
    expect(screen.getByText('已选择 1 个会话')).toBeTruthy()
    fireEvent.click(itemCheckbox)
    expect(screen.queryByText(/已选择/)).toBeNull()
    view.unmount()
  })

  it('renders the empty state, surfaces load failures, retries, and ignores stale replies', async () => {
    const first = Promise.withResolvers<readonly ArchivedSessionView[]>()
    const second = Promise.withResolvers<readonly ArchivedSessionView[]>()
    let call = 0
    const list = vi.fn(() => (++call === 1 ? first.promise : second.promise))
    const { view, props } = mount({ listArchivedSessions: list })
    // A later archived-key refresh supersedes the first in-flight request.
    view.rerender(<ArchivedSessionsSection {...props}
      listArchivedSessions={list}
      useWorkspaces={hook(workspaceState([], [sid('one')]))}
    />)
    second.reject(new Error('offline'))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('offline') })
    first.resolve([archived('stale')])
    await Promise.resolve()
    expect(screen.queryByText('stale')).toBeNull()

    const retry = Promise.withResolvers<readonly ArchivedSessionView[]>()
    list.mockImplementationOnce(() => retry.promise)
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    retry.reject('plain failure')
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('plain failure') })

    list.mockResolvedValueOnce([])
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await screen.findByText('暂无已归档会话')
  })

  it('maps RemoteError operation codes to localized failure messages', async () => {
    const cases: Array<[{ code: string; message?: string }, string]> = [
      [{ code: 'workspace/session-not-archived', message: 'gone' }, '该会话已不再处于归档状态'],
      [{ code: 'workspace/not-found', message: 'gone' }, '目标工作区或会话已不存在'],
      [{ code: 'workspace/invalid-session-id', message: 'gone' }, '会话标识无效'],
      [{ code: 'gateway/internal', message: 'wire down' }, 'gateway/internal: wire down'],
      [{ code: 'gateway/internal' }, 'gateway/internal'],
    ]
    for (const [rpcError, expected] of cases) {
      const { view } = mount({
        listArchivedSessions: async () => {
          throw Object.assign(new Error('wire failed'), { rpcError })
        },
      })
      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toContain(expected)
      view.unmount()
    }
  })

  it('ignores a late rejection after unmount', async () => {
    const pending = Promise.withResolvers<readonly ArchivedSessionView[]>()
    const { view } = mount({ listArchivedSessions: () => pending.promise })
    view.unmount()
    pending.reject(new Error('late failure'))
    await Promise.resolve()
  })

  it('prunes selection across refreshes and keeps an unchanged selection snapshot', async () => {
    const items = [archived('one'), archived('two')]
    const list = vi.fn(async () => items)
    const { view, props } = mount({
      listArchivedSessions: list,
      useWorkspaces: hook(workspaceState([], [sid('one'), sid('two')])),
    })
    await screen.findByText('one')
    fireEvent.click(screen.getByRole('checkbox', { name: 'one' }))
    expect(screen.getByText('已选择 1 个会话')).toBeTruthy()
    // A refresh that keeps the selected id preserves the same Set size/snapshot.
    view.rerender(<ArchivedSessionsSection {...props}
      listArchivedSessions={list}
      useWorkspaces={hook(workspaceState([], [sid('one'), sid('two'), sid('extra')]))}
    />)
    await waitFor(() => { expect(list).toHaveBeenCalledTimes(2) })
    expect(screen.getByText('已选择 1 个会话')).toBeTruthy()
    // A refresh that drops the selected id removes it from the selection.
    list.mockResolvedValueOnce([archived('two')])
    view.rerender(<ArchivedSessionsSection {...props}
      listArchivedSessions={list}
      useWorkspaces={hook(workspaceState([], [sid('one'), sid('two'), sid('extra'), sid('extra-two')]))}
    />)
    await waitFor(() => { expect(screen.queryByText('one')).toBeNull() })
    expect(screen.queryByText(/已选择/)).toBeNull()
  })

  it('restores live-workspace archives directly, updates selection, and reports failures', async () => {
    const restore = vi.fn(async () => {})
    const list = vi.fn(async () => [
      archived('one', { workspaceExists: true, workspaceId: wid('a') }),
      archived('two', { workspaceExists: true, workspaceId: wid('a') }),
      archived('three', { workspaceExists: true, workspaceId: wid('a') }),
    ])
    mount({
      listArchivedSessions: list,
      restoreArchivedSession: restore,
      useWorkspaces: hook(workspaceState([workspace('a')], [sid('one'), sid('two')])),
    })
    await screen.findByText('one')
    // Restore an unselected item: selection snapshot stays intact.
    const buttons = screen.getAllByRole('button', { name: '恢复' })
    fireEvent.click(buttons[0]!)
    await waitFor(() => { expect(screen.queryByText('one')).toBeNull() })
    expect(restore).toHaveBeenLastCalledWith(sid('one'), undefined)
    expect(screen.getByRole('status').textContent).toBe('会话已恢复')

    // Restore a selected item: its selected state is pruned.
    fireEvent.click(screen.getByRole('checkbox', { name: 'two' }))
    expect(screen.getByText('已选择 1 个会话')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: '恢复' })[0]!)
    await waitFor(() => { expect(screen.queryByText('two')).toBeNull() })
    expect(screen.queryByText(/已选择/)).toBeNull()

    restore.mockRejectedValueOnce(new Error('restore failed'))
    fireEvent.click(screen.getByRole('button', { name: '恢复' }))
    expect((await screen.findByRole('alert')).textContent).toContain('restore failed')
    expect(screen.getByText('three')).toBeTruthy()
  })

  it('handles unclassified restores with zero, one, or multiple live workspaces', async () => {
    const restore = vi.fn(async () => {})
    const item = archived('orphan', { workspaceExists: false })
    const { view, props } = mount({ listArchivedSessions: async () => [item], restoreArchivedSession: restore })
    await screen.findByText('orphan')
    fireEvent.click(screen.getByRole('button', { name: '恢复' }))
    expect((await screen.findByRole('alert')).textContent).toContain('当前没有可用工作区')
    expect(restore).not.toHaveBeenCalled()

    view.rerender(<ArchivedSessionsSection {...props}
      listArchivedSessions={async () => [item]}
      restoreArchivedSession={restore}
      useWorkspaces={hook(workspaceState([workspace('only')], [sid('orphan')]))}
    />)
    await screen.findByText('orphan')
    fireEvent.click(screen.getByRole('button', { name: '恢复' }))
    await waitFor(() => { expect(screen.queryByText('orphan')).toBeNull() })
    expect(restore).toHaveBeenLastCalledWith(sid('orphan'), wid('only'))

    const restoreGate = Promise.withResolvers<undefined>()
    const failingRestore = vi.fn().mockReturnValueOnce(restoreGate.promise).mockResolvedValueOnce(undefined)
    const multiItem = archived('orphan-two', { workspaceExists: false })
    view.rerender(<ArchivedSessionsSection {...props}
      listArchivedSessions={async () => [multiItem]}
      restoreArchivedSession={failingRestore}
      useWorkspaces={hook(workspaceState([workspace('first'), workspace('second', '/second')], [sid('orphan-two')]))}
      useSessions={hook(sessionState({ cwd: '/second' }))}
    />)
    await screen.findByText('orphan-two')
    // The active main Session picks the second workspace by cwd.
    fireEvent.click(screen.getByRole('button', { name: '恢复' }))
    const dialog = await screen.findByRole('dialog', { name: '选择目标工作区' })
    const select = within(dialog).getByRole('combobox') as HTMLSelectElement
    expect(select.value).toBe('second')
    fireEvent.change(select, { target: { value: 'first' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '恢复' }))
    // Closing via the mask is ignored while the restore is still in flight.
    const targetMask = dialog.previousElementSibling as HTMLElement
    fireEvent.click(targetMask)
    expect(screen.getByRole('dialog')).toBeTruthy()
    restoreGate.reject(new Error('target refused'))
    expect(await within(dialog).findByRole('alert')).toBeTruthy()
    expect(failingRestore).toHaveBeenLastCalledWith(sid('orphan-two'), wid('first'))
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()

    // Without a matching main Session the first live workspace is preselected.
    const noMainSessions: SessionListState = {
      ids: [sid('other')],
      byId: {
        [sid('other')]: {
          id: sid('other'), displayTitle: 'Other', running: false, blank: false, updatedAt: 1, retainedBy: {},
        },
      },
      phase: 'ready', projectionsBySession: {},
    }
    view.rerender(<ArchivedSessionsSection {...props}
      listArchivedSessions={async () => [archived('orphan-three')]}
      restoreArchivedSession={failingRestore}
      useWorkspaces={hook(workspaceState([workspace('first'), workspace('second')], [sid('orphan-three')]))}
      useSessions={hook(noMainSessions)}
    />)
    await screen.findByText('orphan-three')
    fireEvent.click(screen.getByRole('button', { name: '恢复' }))
    const secondDialog = await screen.findByRole('dialog', { name: '选择目标工作区' })
    expect(within(secondDialog).getByRole<HTMLSelectElement>('combobox').value).toBe('first')
    fireEvent.click(within(secondDialog).getByRole('button', { name: '取消' }))
  })

  it('confirms single permanent deletion with pending state and surfaces failures', async () => {
    const remove = vi.fn()
    const gate = Promise.withResolvers<undefined>()
    remove.mockReturnValueOnce(gate.promise).mockRejectedValueOnce(new Error('delete denied'))
    const { view } = mount({
      listArchivedSessions: async () => [
        archived('one', { workspaceExists: true, workspaceId: wid('a') }),
        archived('keep', { workspaceExists: true, workspaceId: wid('a') }),
        archived('orphan', { workspaceExists: false }),
      ],
      deleteArchivedSessions: remove,
      useWorkspaces: hook(workspaceState([workspace('a')], [sid('one'), sid('keep'), sid('orphan')])),
    })
    await screen.findByText('one')
    fireEvent.click(screen.getByRole('checkbox', { name: 'keep' }))
    const deleteButtons = screen.getAllByRole('button', { name: '彻底删除' })
    fireEvent.click(deleteButtons[0]!)
    const dialog = await screen.findByRole('dialog', { name: '彻底删除已归档会话？' })
    expect(dialog.textContent).toContain('one')
    fireEvent.click(within(dialog).getByRole('button', { name: '彻底删除' }))
    expect(within(dialog).getByText('正在彻底删除…')).toBeTruthy()
    const mask = dialog.previousElementSibling as HTMLElement
    fireEvent.click(mask)
    expect(screen.getByRole('dialog')).toBeTruthy()
    gate.resolve(undefined)
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    expect(remove).toHaveBeenCalledWith([sid('one')])
    expect(screen.queryByText('one')).toBeNull()
    // The unrelated selected row stays selected after deleting another row.
    expect(screen.getByText('已选择 1 个会话')).toBeTruthy()
    expect(screen.getByText('已彻底删除')).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: 'keep' }))
    expect(screen.queryByText(/已选择/)).toBeNull()

    // A failed delete keeps the dialog open with the error and leaves the row.
    const remainingDeleteButtons = screen.getAllByRole('button', { name: '彻底删除' })
    fireEvent.click(remainingDeleteButtons[remainingDeleteButtons.length - 1]!)
    const failedDialog = await screen.findByRole('dialog', { name: '彻底删除已归档会话？' })
    fireEvent.click(within(failedDialog).getByRole('button', { name: '彻底删除' }))
    expect((await within(failedDialog).findByRole('alert')).textContent).toContain('delete denied')
    expect(screen.getByText('orphan')).toBeTruthy()
    fireEvent.click(within(failedDialog).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    view.unmount()
  })

  it('shows the session id when a pending deletion item leaves the refreshed list', async () => {
    const list = vi.fn(async () => [archived('vanished')])
    const { view, props } = mount({
      listArchivedSessions: list,
      useWorkspaces: hook(workspaceState([], [sid('vanished')])),
    })
    await screen.findByText('vanished')
    fireEvent.click(screen.getByRole('button', { name: '彻底删除' }))
    const dialog = await screen.findByRole('dialog', { name: '彻底删除已归档会话？' })
    expect(dialog.textContent).toContain('vanished')
    list.mockResolvedValueOnce([])
    view.rerender(<ArchivedSessionsSection {...props}
      listArchivedSessions={list}
      useWorkspaces={hook(workspaceState([], [sid('vanished'), sid('vanished-two')]))}
    />)
    await waitFor(() => { expect(list).toHaveBeenCalledTimes(2) })
    expect(screen.getByRole('dialog', { name: '彻底删除已归档会话？' }).textContent).toContain('vanished')
  })

  it('batch-deletes selected sessions after confirmation and clears selection', async () => {
    const remove = vi.fn(async () => {})
    mount({
      listArchivedSessions: async () => [
        archived('one', { workspaceExists: true, workspaceId: wid('a') }),
        archived('two', { workspaceExists: true, workspaceId: wid('a') }),
        archived('orphan'),
      ],
      deleteArchivedSessions: remove,
      useWorkspaces: hook(workspaceState([workspace('a')], [sid('one'), sid('two'), sid('orphan')])),
    })
    await screen.findByText('one')
    fireEvent.click(screen.getByRole('checkbox', { name: 'one' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'two' }))
    expect(screen.getByText('已选择 2 个会话')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '批量彻底删除' }))
    const dialog = await screen.findByRole('dialog', { name: '彻底删除已归档会话？' })
    expect(dialog.textContent).toContain('2')
    fireEvent.click(within(dialog).getByRole('button', { name: '彻底删除' }))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    expect(remove).toHaveBeenCalledWith([sid('one'), sid('two')])
    expect(screen.queryByText('one')).toBeNull()
    expect(screen.queryByText('two')).toBeNull()
    expect(screen.getByText('orphan')).toBeTruthy()
    expect(screen.queryByText(/已选择/)).toBeNull()
  })
})
