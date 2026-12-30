// @vitest-environment jsdom
import { contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
/**
 * Mobile devices preserve the shell trailing expand control's identity; desktops
 * release its trailing space while open, and non-session views hide it.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { allowAllAccess } from '@deepseek-ai/dsh-client-test-runtime'
import { ExpandButton } from '../src/client/shell/ExpandButton.tsx'
import type { ExpandButtonProps, ExpandButtonState } from '../src/client/shell/ExpandButton.tsx'
import { createSidebarRightStore } from '../src/client/stores.ts'

const SESSION = 's-test' as SessionId
afterEach(cleanup)
const unused = (): never => { throw new Error('This isolated component does not consume framework hooks') }
const standard: GlobalStandardProps = {
  usePanelInfo: unused, useSessions: unused, useSessionStatus: unused,
  useSessionRetainInfo: unused, useResource: unused, useWorkspaces: unused,
  ...allowAllAccess,
  useContextMenu: contextMenuHook(),
  ...responsiveHooks(), ...themeHooks(),
}

/** Test-local selector hook over a framework-neutral store instance. */
function hookOf<T>(inst: { subscribe: (fn: () => void) => () => void; getSnapshot: () => T }) {
  return function useSelector<S>(sel: (s: T) => S): S {
    return sel(useSyncExternalStore(inst.subscribe, inst.getSnapshot))
  }
}

/** Mount the button over its real store and an empty shortcut catalog. */
function mountButton(shortcuts: readonly ShortcutCatalogEntry[] = [], mobile = false, available = true) {
  const instance = createSidebarRightStore(() => ({ kind: 'guide', title: 'Start' })).create()
  const state = createSnapshotStore<ExpandButtonState>({ available, expanded: false })
  let currentAvailable = available
  const sync = (): void => {
    const expanded = currentAvailable && (instance.getSnapshot().bySession[SESSION]?.layout.expanded ?? false)
    state.set({ available: currentAvailable, expanded })
  }
  instance.subscribe(sync)
  const props: ExpandButtonProps = {
    ...standard,
    ...responsiveHooks({ mobile }), ...themeHooks(),
    useShortcuts: <T,>(selector: (entries: readonly ShortcutCatalogEntry[]) => T): T => selector(shortcuts),
    useExpandState: hookOf(state),
    expand: () => { instance.actions.setExpanded(SESSION, true) },
    // Copy is the dictionary's contract; the key stands in for the translation.
    t: (key: string) => key,
  }
  const view = render(<ExpandButton {...props} />)
  const control = (): HTMLButtonElement | null => view.container.querySelector('[data-sidebar-right-expand]')
  return {
    instance,
    view,
    control,
    setAvailable: (next: boolean) => { currentAvailable = next; sync() },
  }
}

describe('ExpandButton', () => {
  it('stays hidden when no Session fills the main column', () => {
    const { control, setAvailable } = mountButton([], false, false)
    expect(control()).toBeNull()
    act(() => { setAvailable(true) })
    expect(control()).not.toBeNull()
    act(() => { setAvailable(false) })
    expect(control()).toBeNull()
  })

  it('advertises the configured expand binding', async () => {
    const { instance, control, view } = mountButton([{ id: 'sidebar.right.toggle' as never, label: 'Toggle', aliases: [],
      binding: null, keys: ['Ctrl', 'B'], aria: 'Control+B', modified: true, conflicts: [], issue: null }], true)
    expect(control()?.getAttribute('aria-keyshortcuts')).toBe('Control+B')
    fireEvent.pointerEnter(control()!)
    const tooltip = await view.findByRole('tooltip')
    expect(tooltip.textContent).toContain('chrome.expand')
    expect(Array.from(tooltip.querySelectorAll('kbd'), key => key.textContent)).toEqual(['Ctrl', 'B'])
    act(() => { instance.actions.setExpanded(SESSION, true) })
    expect(view.queryByRole('tooltip')).toBeNull()
  })
  it('offers the way in while the session has no surface yet, and asks the panel to expand', () => {
    const { instance, control } = mountButton()
    const button = control()
    if (button === null) throw new Error('expected the expand control')
    expect(button.getAttribute('aria-label')).toBe('chrome.expandAria')
    fireEvent.click(button)
    expect(instance.getSnapshot().bySession[SESSION]?.layout.expanded).toBe(true)
    expect(control()).toBeNull()
    act(() => { instance.actions.setExpanded(SESSION, false) })
    expect(control()?.disabled).toBe(false)
  })

  it.each(['push', 'fullscreen'] as const)('retains the disabled control through mobile %s panel opening and closing', (mode) => {
    const { instance, control } = mountButton([], true)
    const button = control()
    if (button === null) throw new Error('expected the expand control')
    act(() => {
      instance.actions.setMode(SESSION, mode)
      instance.actions.setExpanded(SESSION, true)
    })
    expect(control()).toBe(button)
    expect(button.disabled).toBe(true)
    act(() => { instance.actions.setExpanded(SESSION, false) })
    expect(control()).toBe(button)
    expect(button.disabled).toBe(false)
  })

  it('releases header space for a manually fullscreen panel on desktop', () => {
    const { instance, control } = mountButton()
    act(() => {
      instance.actions.setMode(SESSION, 'fullscreen')
      instance.actions.setExpanded(SESSION, true)
    })
    expect(instance.getSnapshot().bySession[SESSION]?.layout.mode).toBe('fullscreen')
    expect(control()).toBeNull()
    act(() => { instance.actions.setExpanded(SESSION, false) })
    expect(control()?.disabled).toBe(false)
  })
})
