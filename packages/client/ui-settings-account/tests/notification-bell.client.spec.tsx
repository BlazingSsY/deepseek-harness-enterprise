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

it('renders summary cards, opens a centered full-text modal on click for both unread and read notices, and preserves plain-text safety', () => {
  const unread = item('ntf_a', false, {
    content: '<script>alert(1)</script>\n<img src=x onerror=alert(1)>\nFinal paragraph',
  })
  const read = item('ntf_b', true, { versionTag: '', content: 'Read notice full body\nSecond line' })
  const mounted = mount(snapshot({ items: [unread, read], unreadCount: 1 }))
  const bell = screen.getByRole('button', { name: en.notifications })
  expect(screen.getByText('1')).toBeDefined()
  expect(screen.queryByText('99+')).toBeNull()

  fireEvent.click(bell)
  const dropdownPanel = screen.getByRole('dialog', { name: en.notificationsTitle })
  expect(dropdownPanel.getAttribute('data-notification-panel')).toBe('true')
  expect(dropdownPanel.querySelector('[data-notification-dropdown-body="true"]')).not.toBeNull()
  expect(screen.getByText(t('notificationsUnread', { count: 1 }))).toBeDefined()
  expect(screen.getByText('V0.1.1')).toBeDefined()
  expect(screen.getAllByText(en.notificationsReadMore)).toHaveLength(2)
  expect(document.querySelectorAll('[data-notification-summary]')).toHaveLength(2)
  expect(document.querySelector('script')).toBeNull()
  expect(document.querySelector('img')).toBeNull()

  // Header actions operate while the dropdown panel is open.
  fireEvent.click(screen.getByRole('button', { name: en.notificationsRefresh }))
  expect(mounted.refreshNotifications).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: en.notificationsMarkAllRead }))
  expect(mounted.markAllNotificationsRead).toHaveBeenCalledTimes(1)

  // Clicking an unread card marks read, closes the dropdown, and opens the centered modal.
  const firstCard = document.querySelectorAll<HTMLButtonElement>('[data-notification-card]')[0]!
  fireEvent.click(firstCard)
  expect(mounted.markNotificationRead).toHaveBeenCalledWith('ntf_a')
  expect(screen.queryByRole('dialog', { name: en.notificationsTitle })).toBeNull()
  expect(bell.getAttribute('aria-expanded')).toBe('false')
  const detailDialog = screen.getByRole('dialog', { name: 'Release ntf_a' })
  expect(detailDialog.getAttribute('aria-modal')).toBe('true')
  expect(detailDialog.getAttribute('data-notification-detail-modal')).toBe('true')
  const detailContent = detailDialog.querySelector('[data-notification-detail-content]')
  expect(detailContent?.textContent).toBe('<script>alert(1)</script>\n<img src=x onerror=alert(1)>\nFinal paragraph')
  expect(detailDialog.querySelector('script')).toBeNull()
  expect(detailDialog.querySelector('img')).toBeNull()

  // Footer Close button closes the modal and restores focus to the bell button.
  fireEvent.click(detailDialog.querySelector<HTMLButtonElement>('[data-notification-detail-close]')!)
  expect(screen.queryByRole('dialog', { name: 'Release ntf_a' })).toBeNull()
  expect(document.activeElement).toBe(bell)

  // Clicking a read card also opens the modal and supports header close icon, Escape, and backdrop mask dismissal.
  fireEvent.click(bell)
  const secondCard = document.querySelectorAll<HTMLButtonElement>('[data-notification-card]')[1]!
  fireEvent.click(secondCard)
  expect(mounted.markNotificationRead).toHaveBeenCalledWith('ntf_b')
  const readDialog = screen.getByRole('dialog', { name: 'Release ntf_b' })
  expect(readDialog.querySelector('[data-notification-detail-content]')?.textContent).toBe('Read notice full body\nSecond line')
  fireEvent.click(readDialog.querySelector<HTMLButtonElement>('[data-notification-detail-close-icon]')!)
  expect(screen.queryByRole('dialog', { name: 'Release ntf_b' })).toBeNull()
  expect(document.activeElement).toBe(bell)

  fireEvent.click(bell)
  fireEvent.click(document.querySelectorAll<HTMLButtonElement>('[data-notification-card]')[1]!)
  expect(screen.getByRole('dialog', { name: 'Release ntf_b' })).toBeDefined()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: 'Release ntf_b' })).toBeNull()
  expect(document.activeElement).toBe(bell)

  fireEvent.click(bell)
  fireEvent.click(document.querySelectorAll<HTMLButtonElement>('[data-notification-card]')[1]!)
  const mask = screen.getByRole('dialog', { name: 'Release ntf_b' }).previousElementSibling as HTMLElement
  fireEvent.click(mask)
  expect(screen.queryByRole('dialog', { name: 'Release ntf_b' })).toBeNull()
  expect(document.activeElement).toBe(bell)
})

it('closes an open detail modal when the account signs out', () => {
  const mounted = mount(snapshot({ accountId: 'usr_a', items: [item('ntf_a', false)], unreadCount: 1 }))
  fireEvent.click(screen.getByRole('button', { name: en.notifications }))
  fireEvent.click(document.querySelectorAll<HTMLButtonElement>('[data-notification-card]')[0]!)
  expect(screen.getByRole('dialog', { name: 'Release ntf_a' })).toBeDefined()
  act(() => { mounted.set(snapshot({ status: 'signed-out', items: [], unreadCount: 0 })) })
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('clears an open detail modal on direct account switch and restores bell focus when closing the panel from inside', () => {
  const mounted = mount(snapshot({ accountId: 'usr_a', items: [item('ntf_a', false, { title: 'Account A secret' })], unreadCount: 1 }))
  const bell = screen.getByRole('button', { name: en.notifications })

  fireEvent.click(bell)
  const closeButton = screen.getByRole('button', { name: en.close })
  closeButton.focus()
  fireEvent.click(closeButton)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(bell)

  fireEvent.click(bell)
  fireEvent.click(document.querySelectorAll<HTMLButtonElement>('[data-notification-card]')[0]!)
  expect(screen.getByRole('dialog', { name: 'Account A secret' })).toBeDefined()
  act(() => {
    mounted.set(snapshot({ status: 'loading', accountId: 'usr_b', items: [], unreadCount: 0 }))
  })
  expect(screen.queryByRole('dialog', { name: 'Account A secret' })).toBeNull()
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
