// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  allowAllAccess,
  bindSnapshotSelector,
  contextMenuHook,
  makeTranslate,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  PermissionCatalog, PermissionSelection,
} from '@deepseek-ai/dsh-permission-presets/client'
import {
  PermissionSelect, type PermissionSelectProps,
} from '../src/client/PermissionSelect.tsx'
import type { PermissionCatalogState } from '../src/client/catalog.ts'
import { accessZh } from '../src/client/locales.ts'

afterEach(cleanup)

const CATALOG: PermissionCatalog = {
  defaultPreset: 'read-only', defaultOptions: [{ value: 'read-only', name: 'read-only' }, { value: 'workspace-write', name: 'workspace-write' }, { value: 'danger-full-access', name: 'danger-full-access' }],
  options: [
    { value: 'read-only', name: 'read-only' },
    { value: 'workspace-write', name: 'workspace-write' },
    { value: 'danger-full-access', name: 'danger-full-access' },
    {
      value: 'auto',
      name: 'Auto review',
      description: 'Host English Auto description',
    },
  ],
}

const t: PermissionSelectProps['t'] = makeTranslate(accessZh)

const SESSION = 's-permission' as PermissionSelectProps['sessionId']
const unused = (): never => {
  throw new Error('This isolated component does not consume framework hooks')
}
const baseStandard: Omit<GlobalStandardProps & SessionStandardProps, 'useProjection'> = {
  sessionId: SESSION,
  useSession: unused,
  useConversation: unused,
  useInput: unused,
  useChat: unused,
  useTrajectory: unused,
  usePanelInfo: unused,
  useSessions: unused,
  useSessionStatus: unused,
  useSessionRetainInfo: unused,
  useResource: unused,
  useWorkspaces: unused,
  ...allowAllAccess,
  useContextMenu: contextMenuHook(),
  inputActions: {
    insertQuote: () => false,
    captureInsertion: unused,
    insertText: unused,
    setDraft: unused,
    persistDraft: unused,
    addAttachments: unused,
    removeAttachment: unused,
    pruneAttachments: unused,
    submit: unused,
  },
}

function setup(options: {
  selection?: PermissionSelection | undefined
  catalog?: PermissionCatalog | null
  locked?: boolean
  select?: (preset: string) => Promise<boolean>
  refreshCatalog?: () => Promise<void>
} = {}) {
  const selection = createSnapshotStore<{ value: PermissionSelection | undefined }>({
    value: 'selection' in options ? options.selection : { currentValue: 'workspace-write' },
  })
  const catalog = createSnapshotStore<PermissionCatalogState>({
    value: options.catalog === undefined ? CATALOG : options.catalog,
  })
  const useProjection = ((
    _key: string,
    selector?: (value: unknown) => unknown,
  ) => bindSnapshotSelector(selection)(
    state => (selector ?? (value => value))(state.value),
  )) as PermissionSelectProps['useProjection']
  const select = vi.fn(options.select ?? (() => Promise.resolve(true)))
  const props: PermissionSelectProps = {
    ...baseStandard,
    locked: options.locked ?? false,
    useProjection,
    usePermissionCatalog: bindSnapshotSelector(catalog),
    select,
    ...(options.refreshCatalog === undefined ? {} : { refreshCatalog: options.refreshCatalog }),
    t,
  }
  const view = render(<PermissionSelect {...props} />)
  return { catalog, props, select, selection, view }
}

function trigger(): HTMLButtonElement {
  return screen.getByRole('button', { name: /^访问模式/ }) as HTMLButtonElement
}

describe('PermissionSelect', () => {
  it('renders only when both the Session selection and process catalog exist', () => {
    const missingSelection = setup({ selection: undefined })
    expect(missingSelection.view.container.innerHTML).toBe('')
    cleanup()
    const missingCatalog = setup({ catalog: null })
    expect(missingCatalog.view.container.innerHTML).toBe('')
  })

  it('renders process options and submits an ordinary choice optimistically', async () => {
    const submitted = Promise.withResolvers<boolean>()
    const { select } = setup({
      selection: { currentValue: 'read-only' },
      select: () => submitted.promise,
    })
    expect(trigger().textContent).toBe('仅可查看')
    expect([...trigger().querySelectorAll('svg')]
      .every(icon => icon.closest('[aria-hidden="true"]') !== null)).toBe(true)

    fireEvent.click(trigger())
    expect(screen.getAllByRole('menuitem').map(item => item.textContent))
      .toEqual(['仅可查看', '工作区内修改', '完全权限', '自动审查EXP'])
    fireEvent.click(screen.getByRole('menuitem', { name: '工作区内修改' }))

    expect(select).toHaveBeenCalledExactlyOnceWith('workspace-write')
    expect(trigger().textContent).toBe('工作区内修改')
    expect(trigger().disabled).toBe(true)
    submitted.resolve(true)
    await act(async () => { await submitted.promise })
    expect(trigger().disabled).toBe(false)
  })

  it('preserves host labels and ignores the already-current row', () => {
    const catalog: PermissionCatalog = {
      defaultPreset: 'read-only', defaultOptions: [{ value: 'read-only', name: 'read-only' }, { value: 'workspace-write', name: 'workspace-write' }, { value: 'danger-full-access', name: 'danger-full-access' }],
      options: [
        { value: 'workspace-write', name: 'Project Files' },
        { value: 'danger-full-access', name: 'Operator Mode' },
        { value: 'custom-mode', name: 'custom-mode' },
        { value: '__proto__', name: '__proto__' },
      ],
    }
    const { select } = setup({ catalog })
    expect(trigger().textContent).toBe('Project Files')
    fireEvent.click(trigger())
    expect(screen.getAllByRole('menuitem').map(item => item.textContent))
      .toEqual(['Project Files', 'Operator Mode', 'Custom Mode', '__proto__'])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Project Files' }))
    expect(select).not.toHaveBeenCalled()
  })

  it('closes an open menu on an outside pointer', () => {
    setup()
    fireEvent.click(trigger())
    expect(screen.getAllByRole('menuitem')).toHaveLength(4)
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menuitem')).toBeNull()
  })

  it('requires and resets explicit acknowledgement for Full access', async () => {
    const { select } = setup()
    const open = () => {
      fireEvent.click(trigger())
      fireEvent.click(screen.getByRole('menuitem', { name: '完全权限' }))
    }
    open()
    const enable = screen.getByRole<HTMLButtonElement>('button', { name: '启用完全权限' })
    expect(enable.disabled).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: '我已了解风险，并愿意继续' }))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(select).not.toHaveBeenCalled()

    open()
    expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(false)
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '启用完全权限' }))
    expect(select).toHaveBeenCalledExactlyOnceWith('danger-full-access')
    await act(async () => {})
  })

  it('marks Auto experimental and uses the current-session risk copy', async () => {
    const { select, selection } = setup()
    fireEvent.click(trigger())
    const autoOption = screen.getByRole('menuitem', { name: '自动审查 EXP' })
    const autoGlyph = autoOption.querySelector('svg[aria-hidden="true"]')
    expect(autoGlyph).not.toBeNull()
    expect(autoGlyph!.innerHTML)
      .not.toBe(screen.getByRole('menuitem', { name: '完全权限' }).querySelector('svg')!.innerHTML)
    fireEvent.click(autoOption)

    const dialog = screen.getByRole('dialog', { name: '确认启用自动审查（实验）？' })
    expect(dialog.textContent).toContain('不使用沙箱')
    expect(dialog.textContent).toContain('误放行或误拒绝')
    fireEvent.click(screen.getByRole('checkbox', { name: '我已了解这些风险，并愿意继续' }))
    fireEvent.click(screen.getByRole('button', { name: '启用自动审查' }))
    expect(select).toHaveBeenCalledExactlyOnceWith('auto')
    act(() => { selection.set({ value: { currentValue: 'auto' } }) })
    await act(async () => {})

    expect(trigger().getAttribute('aria-label')).toBe('访问模式，当前：自动审查')
    expect(trigger().textContent).toBe('自动审查')
    expect(trigger().querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(2)
    expect(trigger().getAttribute('title')).toBe('无沙箱运行；每次原生工具调用和 PTC 内层调用前由同一模型进行实验性审查。')
  })

  it('revokes open UI when locked or either source disappears', () => {
    const locked = setup()
    fireEvent.click(trigger())
    fireEvent.click(screen.getByRole('menuitem', { name: '完全权限' }))
    locked.view.rerender(<PermissionSelect {...locked.props} locked />)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(trigger().disabled).toBe(true)

    cleanup()
    const vanished = setup()
    fireEvent.click(trigger())
    act(() => { vanished.catalog.set({ value: null }) })
    expect(vanished.view.container.innerHTML).toBe('')

    cleanup()
    const missingSelection = setup()
    fireEvent.click(trigger())
    act(() => { missingSelection.selection.set({ value: undefined }) })
    expect(missingSelection.view.container.innerHTML).toBe('')
  })

  it('revokes Auto confirmation and its optimistic label when the catalog withdraws it', async () => {
    const submitted = Promise.withResolvers<boolean>()
    const { catalog, select, selection } = setup({ select: () => submitted.promise })
    const withoutAuto = { ...CATALOG, options: CATALOG.options.filter(option => option.value !== 'auto') }
    const chooseAuto = () => {
      fireEvent.click(trigger())
      fireEvent.click(screen.getByRole('menuitem', { name: '自动审查 EXP' }))
    }
    try {
      chooseAuto()
      fireEvent.click(screen.getByRole('checkbox'))
      act(() => { catalog.set({ value: withoutAuto }) })
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(select).not.toHaveBeenCalled()
      expect(trigger().disabled).toBe(false)

      act(() => { catalog.set({ value: CATALOG }) })
      expect(screen.queryByRole('dialog')).toBeNull()
      chooseAuto()
      expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(false)
      fireEvent.click(screen.getByRole('checkbox'))
      fireEvent.click(screen.getByRole('button', { name: '启用自动审查' }))
      expect(select).toHaveBeenCalledExactlyOnceWith('auto')
      expect(trigger().textContent).toBe('自动审查')

      act(() => {
        selection.set({ value: { currentValue: 'danger-full-access' } })
        catalog.set({ value: withoutAuto })
      })
      expect(trigger().textContent).toBe('完全权限')
      expect(trigger().disabled).toBe(true)
    } finally {
      submitted.resolve(false)
      await act(async () => { await submitted.promise })
    }
    expect(trigger().disabled).toBe(false)
  })

  it('falls back to an unknown current value and clears a rejected optimistic choice', async () => {
    const select = vi.fn(() => Promise.reject(new Error('rejected')))
    const { selection } = setup({ selection: { currentValue: 'custom' }, select })
    expect(trigger().textContent).toBe('Custom')
    expect(trigger().querySelectorAll('svg')).toHaveLength(1)

    fireEvent.click(trigger())
    fireEvent.click(screen.getByRole('menuitem', { name: '工作区内修改' }))
    expect(trigger().textContent).toBe('工作区内修改')
    await act(async () => {})
    expect(trigger().textContent).toBe('Custom')
    act(() => { selection.set({ value: { currentValue: 'workspace-write' } }) })
    expect(trigger().textContent).toBe('工作区内修改')
  })

  it('settles on the selected release preset when a concurrent danger-full-access switch is rejected (T15)', async () => {
    const releaseCatalog: PermissionCatalog = {
      defaultPreset: 'workspace-write',
      defaultOptions: [
        { value: 'read-only', name: 'read-only' },
        { value: 'workspace-write', name: 'workspace-write' },
      ],
      options: [
        { value: 'read-only', name: 'read-only' },
        { value: 'workspace-write', name: 'workspace-write' },
      ],
    }
    const gate = Promise.withResolvers<void>()
    const selectDone = Promise.withResolvers<void>()
    let currentPreset = 'workspace-write'
    let selectionStore: ReturnType<typeof createSnapshotStore<{ value: PermissionSelection | undefined }>> | undefined
    const dispatchSwitch = async (preset: string): Promise<{ ok: boolean; error?: string }> => {
      if (!releaseCatalog.options.some(option => option.value === preset)) {
        return { ok: false, error: `unknown preset "${preset}"` }
      }
      currentPreset = preset
      selectionStore?.set({ value: { currentValue: preset } })
      return { ok: true }
    }
    const { selection } = setup({
      catalog: releaseCatalog,
      selection: { currentValue: currentPreset },
      select: async (preset) => {
        try {
          await gate.promise
          const outcome = await dispatchSwitch(preset)
          return outcome.ok
        } finally {
          selectDone.resolve()
        }
      },
    })
    selectionStore = selection

    fireEvent.click(trigger())
    const menuLabels = screen.getAllByRole('menuitem').map(item => item.textContent)
    expect(menuLabels).toEqual(['仅可查看', '工作区内修改'])
    expect(menuLabels).not.toContain('完全权限')

    fireEvent.click(screen.getByRole('menuitem', { name: '仅可查看' }))
    const concurrentRejectedSwitch = dispatchSwitch('danger-full-access')

    gate.resolve()
    const [rejectedOutcome] = await act(async () => Promise.all([concurrentRejectedSwitch, selectDone.promise]))
    expect(rejectedOutcome).toEqual({
      ok: false,
      error: 'unknown preset "danger-full-access"',
    })

    await act(async () => {})
    expect(currentPreset).toBe('read-only')
    expect(trigger().textContent).toBe('仅可查看')

    fireEvent.click(trigger())
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['仅可查看', '工作区内修改'])
  })

  it('disables switching, closes open menus, and shows AdminLockedBadge when locked by policy (client-ui-T11)', () => {
    const { catalog, select } = setup({
      catalog: { ...CATALOG, lockedByPolicy: true },
      selection: { currentValue: 'workspace-write' },
    })
    expect(trigger().disabled).toBe(true)
    expect(document.querySelector('[data-admin-locked-badge="true"]')?.textContent).toBe(accessZh.configuredByAdmin)
    fireEvent.click(trigger())
    expect(screen.queryByRole('menuitem')).toBeNull()
    expect(select).not.toHaveBeenCalled()

    // An open menu closes on policy lock and stays closed if policy lock later clears.
    act(() => { catalog.set({ value: CATALOG }) })
    expect(document.querySelector('[data-admin-locked-badge="true"]')).toBeNull()
    fireEvent.click(trigger())
    expect(screen.getAllByRole('menuitem').length).toBeGreaterThan(0)
    act(() => { catalog.set({ value: { ...CATALOG, lockedByPolicy: true } }) })
    expect(screen.queryByRole('menuitem')).toBeNull()
    expect(trigger().disabled).toBe(true)
    expect(document.querySelector('[data-admin-locked-badge="true"]')?.textContent).toBe(accessZh.configuredByAdmin)
    act(() => { catalog.set({ value: CATALOG }) })
    expect(screen.queryByRole('menuitem')).toBeNull()
  })

  it('stays disabled across repeated open attempts without issuing switch commands (client-ui-T14)', () => {
    const { select, view, props } = setup({
      catalog: { ...CATALOG, lockedByPolicy: true },
      selection: { currentValue: 'read-only' },
    })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      fireEvent.click(trigger())
      expect(trigger().disabled).toBe(true)
      expect(screen.queryByRole('menuitem')).toBeNull()
      view.rerender(<PermissionSelect {...props} />)
    }
    expect(select).not.toHaveBeenCalled()
    expect(document.querySelector('[data-admin-locked-badge="true"]')?.textContent).toBe(accessZh.configuredByAdmin)
  })

  it('refreshes the catalog and settles on the policy-locked preset after a concurrent refusal (client-ui-T15)', async () => {
    const lockedCatalog: PermissionCatalog = {
      defaultPreset: 'workspace-write',
      defaultOptions: [{ value: 'workspace-write', name: 'workspace-write' }],
      options: [
        { value: 'read-only', name: 'read-only' },
        { value: 'workspace-write', name: 'workspace-write' },
      ],
      lockedByPolicy: true,
    }
    let catalogStore: ReturnType<typeof createSnapshotStore<PermissionCatalogState>> | undefined
    const refreshCatalog = vi.fn(async () => {
      catalogStore?.set({ value: lockedCatalog })
    })
    const { catalog, select } = setup({
      selection: { currentValue: 'workspace-write' },
      select: () => Promise.reject(new Error('permission switch rejected by policy')),
      refreshCatalog,
    })
    catalogStore = catalog

    fireEvent.click(trigger())
    fireEvent.click(screen.getByRole('menuitem', { name: '仅可查看' }))
    expect(select).toHaveBeenCalledExactlyOnceWith('read-only')

    await act(async () => {})
    expect(refreshCatalog).toHaveBeenCalledOnce()
    expect(trigger().textContent).toBe('工作区内修改')
    expect(trigger().disabled).toBe(true)
    expect(screen.queryByRole('menuitem')).toBeNull()
    expect(document.querySelector('[data-admin-locked-badge="true"]')?.textContent).toBe(accessZh.configuredByAdmin)
  })

  it('clears the optimistic selection even when catalog refresh after refusal rejects', async () => {
    const refreshCatalog = vi.fn(() => Promise.reject(new Error('catalog refresh failed')))
    const { select } = setup({
      selection: { currentValue: 'workspace-write' },
      select: () => Promise.reject(new Error('policy locked')),
      refreshCatalog,
    })
    fireEvent.click(trigger())
    fireEvent.click(screen.getByRole('menuitem', { name: '仅可查看' }))
    expect(select).toHaveBeenCalledExactlyOnceWith('read-only')

    await act(async () => {})
    expect(refreshCatalog).toHaveBeenCalledOnce()
    expect(trigger().textContent).toBe('工作区内修改')
    expect(trigger().disabled).toBe(false)
  })
})
