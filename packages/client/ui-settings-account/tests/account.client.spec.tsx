// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { EnterpriseAccountSection, type EnterpriseAccountSectionProps, type EnterpriseAccountSnapshot } from '../src/client/AccountSection.tsx'
import { zh } from '../src/client/locales.ts'
import { AccountMenu, type AccountMenuProps } from '../src/client/AccountMenu.tsx'
import { profile, signedIn, signedOut } from './enterprise-account-fixture.client.ts'

afterEach(cleanup)

function props(snapshot: EnterpriseAccountSnapshot) {
  const operations = {
    t: (key: keyof typeof zh) => zh[key],
    useAccount: <T,>(select: (view: EnterpriseAccountSnapshot) => T): T => select(snapshot),
    refreshAccount: vi.fn().mockResolvedValue(undefined),
    hasRunningAccountTasks: vi.fn().mockResolvedValue(true),
    signOut: vi.fn().mockResolvedValue(undefined),
  }
  return { operations, input: operations as EnterpriseAccountSectionProps }
}

it('shows the five enterprise profile fields in order without billing links and replaces empty fields', () => {
  const full = props({ view: signedIn, profile: { status: 'ready', value: profile } })
  const page = render(<EnterpriseAccountSection {...full.input} />)
  const labels = Array.from(document.querySelectorAll('dt')).map(node => node.textContent)
  expect(labels).toEqual(['用户名', '账号名', '工号', '公司', '部门'])
  for (const value of [profile.username, profile.displayName, profile.employeeNo, profile.company, profile.department]) {
    expect(screen.getByText(value)).toBeDefined()
  }
  expect(screen.queryByText('充值余额')).toBeNull()
  expect(screen.queryByText('去充值')).toBeNull()
  expect(screen.queryByText('赠送余额')).toBeNull()
  expect(screen.getByRole('button', { name: '退出登录' })).toBeDefined()

  const emptyOptional = props({ view: signedIn, profile: { status: 'ready', value: { ...profile, department: '', employeeNo: '' } } })
  page.rerender(<EnterpriseAccountSection {...emptyOptional.input} />)
  expect(screen.getAllByText('—')).toHaveLength(2)
})

it('keeps sign-out available when the profile read failed, lets the user retry and confirms sign-out', async () => {
  const { operations, input } = props({ view: signedIn, profile: { status: 'failed' } })
  render(<EnterpriseAccountSection {...input} />)
  expect(screen.getByRole('alert').textContent).toBe('无法获取账号资料')
  expect(operations.refreshAccount).toHaveBeenCalledExactlyOnceWith()
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  expect(operations.refreshAccount).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByRole('button', { name: '退出登录' }))
  const dialog = await screen.findByRole('dialog')
  expect(dialog).toBeDefined()
  expect(operations.hasRunningAccountTasks).toHaveBeenCalledExactlyOnceWith()
  const signOutButton = within(dialog).getByRole('button', { name: '退出登录' })
  await act(async () => { fireEvent.click(signOutButton) })
  expect(operations.signOut).toHaveBeenCalledExactlyOnceWith()
})

it('withdraws the account page when the account signs out', () => {
  const current = props({ view: signedIn, profile: { status: 'ready', value: profile } })
  const ended = props({ view: signedOut })
  const page = render(<EnterpriseAccountSection {...current.input} />)
  page.rerender(<EnterpriseAccountSection {...ended.input} />)
  expect(screen.queryByRole('button', { name: '退出登录' })).toBeNull()
})

it('closes an open Settings dialog when the active account expires', () => {
  const { operations } = props({ view: signedIn })
  let expired: (() => void) | undefined
  const unsubscribe = vi.fn()
  const closeSettings = vi.fn()
  const inputs = {
    ...operations, closeSettings, wide: true, settingsOpen: true, openSettings: vi.fn(),
    subscribeSessionExpired: (listener: () => void) => { expired = listener; return unsubscribe },
  }
  const menu = render(<AccountMenu {...inputs as AccountMenuProps} />)
  expect(operations.refreshAccount).not.toHaveBeenCalled()
  act(() => { expired?.() })
  expect(closeSettings).toHaveBeenCalledOnce()
  const signedOutAccount: AccountMenuProps['useAccount'] = select => select({ view: signedOut })
  menu.rerender(<AccountMenu {...inputs as AccountMenuProps} useAccount={signedOutAccount} />)
  expect(closeSettings).toHaveBeenCalledTimes(2)
  menu.rerender(<AccountMenu {...inputs as AccountMenuProps} settingsOpen={false} />)
  expect(unsubscribe).toHaveBeenCalledOnce()
})

it('loads the same account profile on each opening', () => {
  const { operations, input } = props({ view: signedIn, profile: { status: 'ready', value: profile } })
  for (let visit = 0; visit < 3; visit++) {
    const page = render(<EnterpriseAccountSection {...input} />)
    expect(screen.getByText(profile.username)).toBeDefined()
    expect(screen.getByText(profile.company)).toBeDefined()
    page.unmount()
  }
  expect(operations.refreshAccount).toHaveBeenCalledTimes(3)
})
