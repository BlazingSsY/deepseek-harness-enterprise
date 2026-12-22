// @vitest-environment jsdom
/** Notification bell presentation, panel states, dismissal, and plain-text safety. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { EnterpriseNotificationItem, EnterpriseNotificationId } from '@deepseek-ai/dsh-identity-enterprise/types'
import { NotificationBell, type NotificationBellProps } from '../src/client/NotificationBell.tsx'
import type { NotificationSnapshot, NotificationViewItem } from '../src/client/notifications.ts'
import { en, type AccountKey } from '../src/client/locales.ts'

afterEach(cleanup)

function t(key: AccountKey, params?: Record<string, unknown>): string {
  const template = en[key]
  return params === undefined ? template : template.replace(/\{(\w+)\}/gu, (_, name: string) => String(params[name]))
}

function item(id: string, read: boolean, overrides: Partial<EnterpriseNotificationItem> = {}): NotificationViewItem {
  return {
    id: id as EnterpriseNotificationId,
    title: 'Release ' + id,
    versionTag: 'V0.1.1',
    content: 'Line one\nLine two',
    publishedAt: 1_765_880_000_000,
    updatedAt: 1_765_880_000_000,
    read,
    ...overrides,
  }
}

function snapshot(overrides: Partial<NotificationSnapshot> = {}): NotificationSnapshot {
  return { status: 'ready', items: [], unreadCount: 0, refreshing: false, ...overrides }
}

function mount(initial: NotificationSnapshot) {
  let current = initial
  const refreshNotifications = vi.fn()
  const markNotificationRead = vi.fn()
  const markAllNotificationsRead = vi.fn()
  const notificationsOpened = vi.fn()
  let rerender = () => {}
  const element = () => (
    <NotificationBell {...({
      useNotifications: <T,>(select: (value: NotificationSnapshot) => T): T => select(current),
      refreshNotifications,
      markNotificationRead,
      markAllNotificationsRead,
      notificationsOpened,
      t,
    } as NotificationBellProps)} />
  )
  const view = render(element())
  rerender = () => { view.rerender(element()) }
  return {
    view,
    refreshNotifications,
    markNotificationRead,
    markAllNotificationsRead,
    notificationsOpened,
    set: (next: NotificationSnapshot) => { current = next; rerender() },
  }
}

it('stays hidden while signed out', () => {
  const { view } = mount(snapshot({ status: 'signed-out' }))
  expect(view.container.firstChild).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
})

it('opens and closes the panel, notifies the controller, and closes on Escape and outside pointer pressure', () => {
  const mounted = mount(snapshot({ status: 'loading', unreadCount: 0 }))
  const bell = screen.getByRole('button', { name: en.notifications })
  fireEvent.click(bell)
  expect(mounted.notificationsOpened).toHaveBeenCalledTimes(1)
  expect(bell.getAttribute('aria-expanded')).toBe('true')
  const panel = screen.getByRole('dialog', { name: en.notificationsTitle })
  expect(panel.textContent).toContain(en.loading)
  fireEvent.click(bell)
  expect(mounted.notificationsOpened).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(bell)
  expect(mounted.notificationsOpened).toHaveBeenCalledTimes(2)
  fireEvent.keyDown(document, { key: 'Enter' })
  expect(screen.getByRole('dialog')).toBeDefined()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(bell)
  fireEvent.pointerDown(document.body)
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('renders unread and read cards, version tags, real text content, and all header actions', () => {
  const unread = item('ntf_a', false, { content: '<script>alert(1)</script>\nSecond line' })
  const read = item('ntf_b', true, { versionTag: '' })
  const mounted = mount(snapshot({ items: [unread, read], unreadCount: 1 }))
  expect(screen.getByText('1')).toBeDefined()
  expect(screen.queryByText('99+')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.notifications }))
  expect(screen.getByText(t('notificationsUnread', { count: 1 }))).toBeDefined()
  expect(screen.getByText('V0.1.1')).toBeDefined()
  expect(screen.getByText((_, element) => element?.tagName === 'SPAN' && element.textContent === '<script>alert(1)</script>\nSecond line')).toBeDefined()
  expect(document.querySelector('script')).toBeNull()
  const cards = screen.getAllByText(/Release ntf_/)
  fireEvent.click(cards[0]!)
  expect(mounted.markNotificationRead).toHaveBeenCalledWith('ntf_a')
  fireEvent.click(cards[1]!)
  expect(mounted.markNotificationRead).toHaveBeenCalledWith('ntf_b')
  fireEvent.click(screen.getByRole('button', { name: en.notificationsRefresh }))
  expect(mounted.refreshNotifications).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: en.notificationsMarkAllRead }))
  expect(mounted.markAllNotificationsRead).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: en.close }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('caps large unread badges at 99+ and disables actions for an empty refreshing list', () => {
  const large = mount(snapshot({ items: [item('ntf_a', false)], unreadCount: 120 }))
  expect(screen.getByText('99+')).toBeDefined()
  large.set(snapshot({ items: [item('ntf_b', true)], unreadCount: 0, refreshing: true }))
  expect(screen.queryByText('99+')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.notifications }))
  expect(screen.queryByText(/unread/u)).toBeNull()
  expect(screen.getByRole('button', { name: en.notificationsRefresh }).hasAttribute('disabled')).toBe(true)
  expect(screen.getByRole('button', { name: en.notificationsMarkAllRead }).hasAttribute('disabled')).toBe(true)
})

it('shows empty and error states and retries from the error state', () => {
  const mounted = mount(snapshot())
  fireEvent.click(screen.getByRole('button', { name: en.notifications }))
  expect(screen.getByText(en.notificationsEmptyTitle)).toBeDefined()
  expect(screen.getByText(en.notificationsEmptyDescription)).toBeDefined()

  mounted.set(snapshot({ status: 'error' }))
  expect(screen.getByRole('alert').textContent).toContain(en.notificationsError)
  fireEvent.click(screen.getByRole('button', { name: en.notificationsRetry }))
  expect(mounted.refreshNotifications).toHaveBeenCalledTimes(1)
  act(() => { mounted.set(snapshot({ status: 'loading' })) })
  expect(screen.getByRole('status').textContent).toBe(en.loading)
})
