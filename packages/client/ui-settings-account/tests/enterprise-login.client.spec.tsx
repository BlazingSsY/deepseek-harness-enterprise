// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EnterpriseAccountView } from '@deepseek-ai/dsh-identity-enterprise/types'
import { EnterpriseLoginOverlay } from '../src/client/EnterpriseLoginOverlay.tsx'
import { zh } from '../src/client/locales.ts'

const signedOut: EnterpriseAccountView = { status: 'signed-out', profile: null, attempt: null }
let root: HTMLDivElement
beforeEach(() => {
  root = document.createElement('div')
  root.id = 'root'
  root.inert = false
  document.body.append(root)
})
afterEach(() => { cleanup(); root.remove() })

const actions = () => ({
  start: vi.fn().mockResolvedValue(signedOut),
  changePassword: vi.fn().mockResolvedValue(signedOut),
  retryStartupRefresh: vi.fn().mockResolvedValue(signedOut),
  cancel: vi.fn().mockResolvedValue(signedOut),
  refreshCompanies: vi.fn().mockResolvedValue(signedOut),
  t: (key: keyof typeof zh) => zh[key],
})

const companies = [
  { id: 'c-flight', name: '飞行控制研究所' },
  { id: 'c-avionics', name: '航电系统公司' },
  { id: 'c-cabin', name: '客舱电子研究所' },
] as const
const withCompanies: EnterpriseAccountView = { ...signedOut, companies }

it('blocks workspace interaction before the first frame and restores it at sign-in', () => {
  const props = actions()
  const view = render(<EnterpriseLoginOverlay {...props} view={undefined} />, { container: root })
  expect(root.inert).toBe(true)
  expect(screen.getByRole('status').textContent).toBe('加载中…')
  expect(screen.queryByRole('textbox')).toBeNull()
  view.rerender(<EnterpriseLoginOverlay {...props} view={signedOut} />)
  expect(screen.getByLabelText('账号名')).toBeDefined()
  expect(root.inert).toBe(true)
  view.rerender(<EnterpriseLoginOverlay {...props} view={{ ...signedOut, status: 'signed-in' }} />)
  expect(root.inert).toBe(false)
  expect(screen.queryByLabelText('账号名')).toBeNull()
})

it('renders the aviation controlled card with the brand and badge but no confidentiality banner', () => {
  const props = actions()
  const view = render(<EnterpriseLoginOverlay {...props} view={signedOut} />, { container: root })
  const overlay = document.querySelector<HTMLElement>('[data-variant="enterprise-login"]')
  expect(overlay).not.toBeNull()
  const dialog = screen.getByRole('dialog', { name: '账号登录' })
  expect(dialog.querySelector('img')?.getAttribute('src')).toMatch(/enterprise-login-logo/)
  expect(dialog.textContent).toContain('机载Harness办公助手')
  expect(screen.getByText('受控')).toBeDefined()
  expect(screen.getByText('智能研发与办公辅助平台')).toBeDefined()
  expect(overlay!.textContent).not.toContain('企业内网')
  expect(screen.getByText('如有疑问请联系系统管理员')).toBeDefined()
  expect(screen.getByPlaceholderText('请输入账号名')).toBeDefined()
  expect(screen.getByPlaceholderText('请输入密码')).toBeDefined()
  // PRD v3.2 §3.6.2: the login page carries no top warning bar; SEC-01 lives on the main app.
  expect(screen.queryByRole('note')).toBeNull()
  expect(document.querySelector('[data-classified-banner]')).toBeNull()
  expect(overlay!.textContent).not.toContain('禁止处理、存储、传输涉密文件')
  expect(overlay!.textContent).not.toMatch(/航空RAG|演示公司|孙经理|一级单位|二级单位|三级单位/)
  view.rerender(<EnterpriseLoginOverlay {...props} view={{ ...signedOut, status: 'password-change-required' }} />)
  expect(screen.getByRole('dialog', { name: '修改密码' }).textContent).toContain('机载Harness办公助手')
  expect(document.querySelector('[data-classified-banner]')).toBeNull()
  view.rerender(<EnterpriseLoginOverlay {...props} view={undefined} />)
  expect(document.querySelector('[data-classified-banner]')).toBeNull()
})

it('toggles password visibility without submitting the form', () => {
  const props = actions()
  render(<EnterpriseLoginOverlay {...props} view={signedOut} />, { container: root })
  const input = screen.getByLabelText('密码') as HTMLInputElement
  expect(input.type).toBe('password')
  fireEvent.click(screen.getByRole('button', { name: '显示密码' }))
  expect(input.type).toBe('text')
  fireEvent.click(screen.getByRole('button', { name: '隐藏密码' }))
  expect(input.type).toBe('password')
  expect(props.start).not.toHaveBeenCalled()
})

it('trims the username, sends the exact password and suppresses duplicate submission', async () => {
  const pending = Promise.withResolvers<EnterpriseAccountView>()
  const props = actions()
  props.start.mockReturnValue(pending.promise)
  const view = render(<EnterpriseLoginOverlay {...props} view={signedOut} />, { container: root })
  const button = screen.getByRole('button', { name: '登录' })
  expect(button.hasAttribute('disabled')).toBe(true)
  fireEvent.change(screen.getByLabelText('账号名'), { target: { value: '   ' } })
  fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'fixture-original' } })
  expect(button.hasAttribute('disabled')).toBe(true)
  fireEvent.click(button)
  expect(props.start).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('账号名'), { target: { value: '  fixture-user  ' } })
  fireEvent.change(screen.getByLabelText('密码'), { target: { value: '' } })
  expect(button.hasAttribute('disabled')).toBe(true)
  fireEvent.change(screen.getByLabelText('密码'), { target: { value: ' fixture-original ' } })
  fireEvent.click(button)
  expect(button.hasAttribute('disabled')).toBe(true)
  expect(button.textContent).toBe('登录中…')
  fireEvent.click(button)
  expect(props.start).toHaveBeenCalledExactlyOnceWith({ username: 'fixture-user', password: ' fixture-original ' })
  await act(async () => { pending.resolve({ ...signedOut, status: 'signed-in' }) })
  view.rerender(<EnterpriseLoginOverlay {...props} view={{ ...signedOut, status: 'signed-in' }} />)
  expect(root.inert).toBe(false)
})

it('requires matching replacement passwords and keeps the workspace blocked during the challenge', async () => {
  const props = actions()
  const pending = Promise.withResolvers<EnterpriseAccountView>()
  props.changePassword.mockReturnValue(pending.promise)
  const view = render(<EnterpriseLoginOverlay {...props} view={{ ...signedOut, status: 'password-change-required' }} />, { container: root })
  const button = screen.getByRole('button', { name: '修改密码' })
  fireEvent.change(screen.getByLabelText('旧密码'), { target: { value: 'fixture-original' } })
  expect(button.hasAttribute('disabled')).toBe(true)
  fireEvent.click(button)
  expect(props.changePassword).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'fixture-new' } })
  fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'wrong' } })
  expect(screen.getByText('两次输入的新密码不一致')).toBeDefined()
  expect(button.hasAttribute('disabled')).toBe(true)
  fireEvent.click(button)
  expect(props.changePassword).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'fixture-new' } })
  fireEvent.click(button)
  expect(button.hasAttribute('disabled')).toBe(true)
  expect(button.textContent).toBe('正在修改密码…')
  fireEvent.click(button)
  expect(props.changePassword).toHaveBeenCalledExactlyOnceWith({ oldPassword: 'fixture-original', newPassword: 'fixture-new' })
  expect(root.inert).toBe(true)
  await act(async () => { pending.resolve({ ...signedOut, status: 'signed-in' }) })
  view.rerender(<EnterpriseLoginOverlay {...props} view={{ ...signedOut, status: 'signed-in' }} />)
  expect(root.inert).toBe(false)
})

it('offers retained-grant retry and reports the sign-out reason on the overlay', () => {
  const props = actions()
  const view = render(<EnterpriseLoginOverlay {...props} view={{ ...signedOut, canRetryStartupRefresh: true }} />, { container: root })
  expect(screen.getByRole('alert').textContent).toBe('无法连接认证服务，请检查网络后重试')
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  expect(props.retryStartupRefresh).toHaveBeenCalledExactlyOnceWith()
  view.rerender(<EnterpriseLoginOverlay {...props} view={{ ...signedOut, attempt: {
    attemptId: '5' as NonNullable<EnterpriseAccountView['attempt']>['attemptId'],
    phase: 'failed', errorCode: 'account-disabled',
  } }} />)
  expect(screen.getByRole('alert').textContent).toBe('账号已停用，请联系管理员')
})

it('keeps the login screen available after invalid credentials, lockouts or unreachable auth', () => {
  const props = actions()
  const attemptId = '7' as NonNullable<EnterpriseAccountView['attempt']>['attemptId']
  const invalid: EnterpriseAccountView = {
    ...signedOut, attempt: { attemptId, phase: 'failed', errorCode: 'invalid-credentials' },
  }
  const view = render(<EnterpriseLoginOverlay {...props} view={invalid} />, { container: root })
  expect(screen.getByRole('alert').textContent).toBe('账号名或密码错误')
  view.rerender(<EnterpriseLoginOverlay {...props} view={{
    ...signedOut, attempt: { attemptId, phase: 'failed', errorCode: 'account-locked' },
  }} />)
  expect(screen.getByRole('alert').textContent).toBe('账号已锁定，请 15 分钟后再试')
  view.rerender(<EnterpriseLoginOverlay {...props} view={{
    ...signedOut, attempt: { attemptId, phase: 'failed', errorCode: 'account-locked', retryAfterSeconds: 61 },
  }} />)
  expect(screen.getByRole('alert').textContent).toBe('账号已锁定，请 2 分钟后再试')
  view.rerender(<EnterpriseLoginOverlay {...props} view={{
    ...signedOut, attempt: { attemptId, phase: 'failed', errorCode: 'auth-unreachable' },
  }} />)
  expect(screen.getByRole('alert').textContent).toBe('无法连接认证服务，请检查网络后重试')
  expect(screen.getByLabelText('账号名')).toBeDefined()
  expect(root.inert).toBe(true)
  fireEvent.change(screen.getByLabelText('账号名'), { target: { value: 'fixture-user' } })
  fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'fixture-original' } })
  fireEvent.click(screen.getByRole('button', { name: '登录' }))
  expect(props.start).toHaveBeenCalledExactlyOnceWith({ username: 'fixture-user', password: 'fixture-original' })
})

it('keeps workspace inputs intact when identical signed-in frames repeat', () => {
  const input = document.createElement('input')
  input.value = 'unsaved prompt'
  root.append(input)
  const props = actions()
  const signedInView: EnterpriseAccountView = { ...signedOut, status: 'signed-in' }
  const view = render(<EnterpriseLoginOverlay {...props} view={signedInView} />)
  view.rerender(<EnterpriseLoginOverlay {...props} view={{ ...signedOut, status: 'signed-in' }} />)
  expect(root.inert).toBe(false)
  expect(root.contains(input)).toBe(true)
  expect(input.value).toBe('unsaved prompt')
})

it('uses the current attempt when cancelling a change and ignores its late command result', async () => {
  const props = actions()
  const pending = Promise.withResolvers<EnterpriseAccountView>()
  props.changePassword.mockReturnValue(pending.promise)
  const attemptId = '11' as NonNullable<EnterpriseAccountView['attempt']>['attemptId']
  const view = render(<EnterpriseLoginOverlay {...props} view={{
    ...signedOut, status: 'password-change-required', attempt: { attemptId, phase: 'succeeded' },
  }} />, { container: root })
  fireEvent.change(screen.getByLabelText('旧密码'), { target: { value: 'fixture-current' } })
  fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'fixture-replacement' } })
  fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'fixture-replacement' } })
  fireEvent.click(screen.getByRole('button', { name: '修改密码' }))
  view.rerender(<EnterpriseLoginOverlay {...props} view={{
    ...signedOut, status: 'password-change-required', attempt: { attemptId, phase: 'exchanging' },
  }} />)
  fireEvent.click(screen.getByRole('button', { name: '取消' }))
  expect(props.cancel).toHaveBeenCalledExactlyOnceWith(attemptId)
  view.rerender(<EnterpriseLoginOverlay {...props} view={signedOut} />)
  await act(async () => { pending.resolve({ ...signedOut, status: 'signed-in' }) })
  expect(root.inert).toBe(true)
  expect(screen.getByLabelText('账号名')).toBeDefined()
})

it('keeps the change screen blocked through policy failures and unlocks on the signed-in frame', () => {
  const props = actions()
  const challenge: EnterpriseAccountView = { ...signedOut, status: 'password-change-required' }
  const attemptId = '18' as NonNullable<EnterpriseAccountView['attempt']>['attemptId']
  const stage = render(<EnterpriseLoginOverlay {...props} view={challenge} />, { container: root })
  const failures = [
    ['password-unchanged', '新密码不能与旧密码相同，请重新输入'],
    ['invalid-credentials', '账号名或密码错误'],
    ['account-locked', '账号已锁定，请 2 分钟后再试'],
  ] as const
  for (const [errorCode, text] of failures) {
    stage.rerender(<EnterpriseLoginOverlay {...props} view={{
      ...challenge, attempt: { attemptId, phase: 'failed', errorCode, retryAfterSeconds: 61 },
    }} />)
    expect(screen.getByRole('alert').textContent).toBe(text)
    expect(screen.getByLabelText('新密码')).toBeDefined()
    expect(root.inert).toBe(true)
  }
  stage.rerender(<EnterpriseLoginOverlay {...props} view={{ ...signedOut, status: 'signed-in' }} />)
  expect(screen.queryByLabelText('新密码')).toBeNull()
  expect(root.inert).toBe(false)
})

describe('company selector (LGN-02)', () => {
  const combobox = () => screen.getByRole<HTMLInputElement>('combobox', { name: '单位' })

  it('sits between the password and submit button, starts empty and lists only plain company names', () => {
    const props = actions()
    const view = render(<EnterpriseLoginOverlay {...props} view={withCompanies} />, { container: root })
    const input = combobox()
    expect(input.value).toBe('')
    expect(input.placeholder).toBe('请选择单位')
    expect(input.getAttribute('aria-expanded')).toBe('false')
    const form = input.closest('form')!
    const fields = [...form.querySelectorAll('input')]
    expect(fields.indexOf(screen.getByLabelText<HTMLInputElement>('密码'))).toBeLessThan(fields.indexOf(input))
    const submit = screen.getByRole('button', { name: '登录' })
    expect(input.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.focus(input)
    const options = screen.getAllByRole('option')
    expect(options.map(option => option.textContent)).toEqual(companies.map(company => company.name))
    expect(options.every(option => option.getAttribute('aria-selected') === 'false')).toBe(true)
    expect(screen.getByRole('listbox').textContent).not.toMatch(/一级单位|二级单位|三级单位/)
    expect(props.refreshCompanies).not.toHaveBeenCalled()
    view.rerender(<EnterpriseLoginOverlay {...props} view={{ ...withCompanies, status: 'password-change-required' }} />)
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('filters by keyword, shows an empty state and selects with click or keyboard', () => {
    const props = actions()
    render(<EnterpriseLoginOverlay {...props} view={withCompanies} />, { container: root })
    const input = combobox()
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '研究所' } })
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['飞行控制研究所', '客舱电子研究所'])
    fireEvent.change(input, { target: { value: '不存在' } })
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    expect(screen.getByText('未找到匹配单位')).toBeDefined()
    fireEvent.change(input, { target: { value: '航电' } })
    fireEvent.click(screen.getByRole('option', { name: '航电系统公司' }))
    expect(input.getAttribute('aria-expanded')).toBe('false')
    expect(input.value).toBe('航电系统公司')
    fireEvent.click(screen.getByRole('button', { name: '清除所选单位' }))
    expect(input.value).toBe('')
    fireEvent.focus(input)
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input.value).toBe('客舱电子研究所')
    expect(props.start).not.toHaveBeenCalled()
  })

  it('forwards the selected company and omits it when none is chosen', () => {
    const props = actions()
    render(<EnterpriseLoginOverlay {...props} view={withCompanies} />, { container: root })
    fireEvent.change(screen.getByLabelText('账号名'), { target: { value: ' fixture-user ' } })
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'fixture-original' } })
    const submit = screen.getByRole('button', { name: '登录' })
    expect(submit.hasAttribute('disabled')).toBe(false)
    fireEvent.click(submit)
    expect(props.start).toHaveBeenLastCalledWith({ username: 'fixture-user', password: 'fixture-original' })
    expect(props.start.mock.calls[0]![0]).not.toHaveProperty('companyId')
  })

  it('sends the chosen company id with a regular sign-in', async () => {
    const props = actions()
    render(<EnterpriseLoginOverlay {...props} view={withCompanies} />, { container: root })
    fireEvent.change(screen.getByLabelText('账号名'), { target: { value: 'fixture-user' } })
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'fixture-original' } })
    fireEvent.focus(combobox())
    fireEvent.click(screen.getByRole('option', { name: '飞行控制研究所' }))
    fireEvent.click(screen.getByRole('button', { name: '登录' }))
    expect(props.start).toHaveBeenCalledExactlyOnceWith({ username: 'fixture-user', password: 'fixture-original', companyId: 'c-flight' })
    await act(async () => { await Promise.resolve() })
  })

  it('clears and disables the selector for the admin account name', async () => {
    const props = actions()
    render(<EnterpriseLoginOverlay {...props} view={withCompanies} />, { container: root })
    fireEvent.focus(combobox())
    fireEvent.click(screen.getByRole('option', { name: '航电系统公司' }))
    fireEvent.change(screen.getByLabelText('账号名'), { target: { value: '  admin ' } })
    const input = combobox()
    expect(input.disabled).toBe(true)
    expect(input.value).toBe('')
    expect(input.placeholder).toBe('管理员无需选择单位')
    expect(screen.queryByRole('button', { name: '清除所选单位' })).toBeNull()
    const adminPassword = 'fixture-admin'
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: adminPassword } })
    fireEvent.click(screen.getByRole('button', { name: '登录' }))
    expect(props.start).toHaveBeenCalledExactlyOnceWith({ username: 'admin', password: adminPassword })
    await act(async () => { await Promise.resolve() })
    fireEvent.change(screen.getByLabelText('账号名'), { target: { value: 'fixture-user' } })
    expect(combobox().disabled).toBe(false)
    expect(combobox().value).toBe('')
    expect(combobox().placeholder).toBe('请选择单位')
  })

  it('reloads missing company options when the selector opens', async () => {
    const props = actions()
    const pending = Promise.withResolvers<EnterpriseAccountView>()
    props.refreshCompanies.mockReturnValue(pending.promise)
    const view = render(<EnterpriseLoginOverlay {...props} view={signedOut} />, { container: root })
    fireEvent.focus(combobox())
    expect(props.refreshCompanies).toHaveBeenCalledOnce()
    expect(screen.getByText('正在加载单位…')).toBeDefined()
    await act(async () => { pending.resolve(withCompanies) })
    view.rerender(<EnterpriseLoginOverlay {...props} view={withCompanies} />)
    expect(screen.getAllByRole('option')).toHaveLength(3)
  })

  it('shows the company rejection messages returned by the server', () => {
    const props = actions()
    const attemptId = '21' as NonNullable<EnterpriseAccountView['attempt']>['attemptId']
    const view = render(<EnterpriseLoginOverlay {...props} view={{
      ...withCompanies, attempt: { attemptId, phase: 'failed', errorCode: 'company-required' },
    }} />, { container: root })
    expect(screen.getByRole('alert').textContent).toBe('请选择单位')
    view.rerender(<EnterpriseLoginOverlay {...props} view={{
      ...withCompanies, attempt: { attemptId, phase: 'failed', errorCode: 'company-mismatch' },
    }} />)
    expect(screen.getByRole('alert').textContent).toBe('所选单位与账号所属单位不匹配')
    expect(combobox()).toBeDefined()
  })

  it('shows the unconfigured state for an empty company list and lets an administrator sign in', async () => {
    const props = actions()
    render(<EnterpriseLoginOverlay {...props} view={{ ...signedOut, companies: [] }} />, { container: root })
    fireEvent.focus(combobox())
    expect(props.refreshCompanies).toHaveBeenCalledOnce()
    expect(screen.getByText('正在加载单位…')).toBeDefined()
    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('暂未配置可选单位，请联系系统管理员')).toBeDefined()
    expect(screen.queryByText('未找到匹配单位')).toBeNull()
    fireEvent.change(screen.getByLabelText('账号名'), { target: { value: 'admin' } })
    expect(combobox().disabled).toBe(true)
    const adminPassword = 'fixture-admin'
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: adminPassword } })
    fireEvent.click(screen.getByRole('button', { name: '登录' }))
    expect(props.start).toHaveBeenCalledExactlyOnceWith({ username: 'admin', password: adminPassword })
    await act(async () => { await Promise.resolve() })
  })
})

it('shows the matching notice for first-login and expired password-change challenges', () => {
  const props = actions()
  const challenge: EnterpriseAccountView = { ...signedOut, status: 'password-change-required' }
  const view = render(<EnterpriseLoginOverlay {...props} view={challenge} />, { container: root })
  expect(screen.getByText('首次登录或密码重置后，请先修改密码后再继续使用')).toBeDefined()
  view.rerender(<EnterpriseLoginOverlay {...props} view={{ ...challenge, passwordChangeReason: 'initial' }} />)
  expect(screen.getByText('首次登录或密码重置后，请先修改密码后再继续使用')).toBeDefined()
  view.rerender(<EnterpriseLoginOverlay {...props} view={{ ...challenge, passwordChangeReason: 'expired' }} />)
  expect(screen.getByText('您的密码已满有效期，请设置新密码后再继续使用')).toBeDefined()
  expect(screen.queryByText('首次登录或密码重置后，请先修改密码后再继续使用')).toBeNull()
})
