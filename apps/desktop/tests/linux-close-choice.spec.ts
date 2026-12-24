import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import { expect, it, vi } from 'vitest'
import { DesktopLinuxCloseChoice } from '../src/linux-close-choice.ts'
import { resolveDesktopLocale } from '../src/locale.ts'

function setup(language = 'zh') {
  const response = Promise.withResolvers<MessageBoxReturnValue>()
  const show = vi.fn<(options: MessageBoxOptions) => Promise<MessageBoxReturnValue>>(() => response.promise)
  const focus = vi.fn()
  const reportError = vi.fn()
  const actions = { minimize: vi.fn(), quit: vi.fn() }
  const choice = new DesktopLinuxCloseChoice({ locale: () => resolveDesktopLocale(language), show, focus, reportError })
  return { response, show, focus, reportError, actions, choice }
}

it.each([
  { language: 'zh', title: '机载Harness办公助手', message: '关闭 机载Harness办公助手？',
    detail: '最小化后任务会继续运行，可从任务栏恢复窗口。退出应用将停止客户端。', buttons: ['最小化', '退出应用'] },
  { language: 'en', title: 'JZ Harness', message: 'Close JZ Harness?',
    detail: 'Minimize to keep tasks running and restore the window from the taskbar. Exit to stop the application.',
    buttons: ['Minimize', 'Exit application'] },
])('shows an explicit close choice in $language without changing the window', ({ language, title, message, detail, buttons }) => {
  const f = setup(language)
  f.choice.close(f.actions)
  expect(f.show).toHaveBeenCalledExactlyOnceWith({ type: 'question', title,
    message, detail, buttons, defaultId: 0, cancelId: -1 })
  expect(f.actions.minimize).not.toHaveBeenCalled()
  expect(f.actions.quit).not.toHaveBeenCalled()
  f.choice.dispose()
  f.response.resolve({ response: -1, checkboxChecked: false })
})

it.each([
  { response: 0, selected: 'minimize' as const, other: 'quit' as const },
  { response: 1, selected: 'quit' as const, other: 'minimize' as const },
])('executes only the selected $selected action once', async ({ response, selected, other }) => {
  const f = setup()
  f.choice.close(f.actions)
  f.response.resolve({ response, checkboxChecked: false })
  await f.response.promise
  expect(f.actions[selected]).toHaveBeenCalledOnce()
  expect(f.actions[other]).not.toHaveBeenCalled()
  expect(f.reportError).not.toHaveBeenCalled()
})

it.each([-1, 2])('keeps cancellation response %s eligible for another close', async (response) => {
  const f = setup()
  f.choice.close(f.actions)
  f.response.resolve({ response, checkboxChecked: false })
  await f.response.promise
  expect(f.actions.minimize).not.toHaveBeenCalled()
  expect(f.actions.quit).not.toHaveBeenCalled()
  f.show.mockResolvedValue({ response: 0, checkboxChecked: false })
  f.choice.close(f.actions)
  await vi.waitFor(() => { expect(f.actions.minimize).toHaveBeenCalledOnce() })
  expect(f.show).toHaveBeenCalledTimes(2)
})

it('focuses the pending dialog and retains the first request actions', async () => {
  const f = setup()
  const laterActions = { minimize: vi.fn(), quit: vi.fn() }
  f.choice.close(f.actions)
  f.choice.close(laterActions)
  f.choice.close(laterActions)
  expect(f.show).toHaveBeenCalledOnce()
  expect(f.focus).toHaveBeenCalledTimes(2)
  f.response.resolve({ response: 1, checkboxChecked: false })
  await f.response.promise
  expect(f.actions.quit).toHaveBeenCalledOnce()
  expect(f.actions.minimize).not.toHaveBeenCalled()
  expect(laterActions.minimize).not.toHaveBeenCalled()
  expect(laterActions.quit).not.toHaveBeenCalled()
})

it.each([0, 1])('ignores late choice %s and further close requests after disposal', async (response) => {
  const f = setup()
  f.choice.close(f.actions)
  f.choice.dispose()
  f.response.resolve({ response, checkboxChecked: false })
  await f.response.promise
  f.choice.close(f.actions)
  expect(f.show).toHaveBeenCalledOnce()
  expect(f.focus).not.toHaveBeenCalled()
  expect(f.actions.minimize).not.toHaveBeenCalled()
  expect(f.actions.quit).not.toHaveBeenCalled()
})

it('does not open a dialog when disposed before any close request', () => {
  const f = setup()
  f.choice.dispose()
  f.choice.close(f.actions)
  expect(f.show).not.toHaveBeenCalled()
  expect(f.focus).not.toHaveBeenCalled()
})

it('reports a failed dialog, preserves the window, and permits a retry', async () => {
  const f = setup()
  const error = new Error('dialog unavailable')
  f.choice.close(f.actions)
  f.response.reject(error)
  await vi.waitFor(() => { expect(f.reportError).toHaveBeenCalledExactlyOnceWith(error) })
  expect(f.actions.minimize).not.toHaveBeenCalled()
  expect(f.actions.quit).not.toHaveBeenCalled()
  f.show.mockResolvedValue({ response: 1, checkboxChecked: false })
  f.choice.close(f.actions)
  await vi.waitFor(() => { expect(f.actions.quit).toHaveBeenCalledOnce() })
  expect(f.show).toHaveBeenCalledTimes(2)
})

it('contains a synchronously failing dialog and permits a retry', async () => {
  const f = setup()
  const error = new Error('window unavailable')
  f.show.mockImplementationOnce(() => { throw error })
  expect(() => { f.choice.close(f.actions) }).not.toThrow()
  expect(f.reportError).toHaveBeenCalledExactlyOnceWith(error)
  expect(f.actions.minimize).not.toHaveBeenCalled()
  expect(f.actions.quit).not.toHaveBeenCalled()
  f.choice.close(f.actions)
  f.response.resolve({ response: 0, checkboxChecked: false })
  await f.response.promise
  expect(f.actions.minimize).toHaveBeenCalledOnce()
})

it('ignores a late dialog failure after disposal', async () => {
  const f = setup()
  f.choice.close(f.actions)
  f.choice.dispose()
  f.response.reject(new Error('dialog closed during shutdown'))
  await f.response.promise.catch(() => undefined)
  expect(f.reportError).not.toHaveBeenCalled()
  expect(f.actions.minimize).not.toHaveBeenCalled()
  expect(f.actions.quit).not.toHaveBeenCalled()
})

it('focuses a minimized window before showing the close choice dialog', async () => {
  const order: string[] = []
  const response = Promise.withResolvers<MessageBoxReturnValue>()
  const show = vi.fn<(options: MessageBoxOptions) => Promise<MessageBoxReturnValue>>(() => {
    order.push('show')
    return response.promise
  })
  const focus = vi.fn(() => { order.push('focus') })
  const reportError = vi.fn()
  const actions = { minimize: vi.fn(), quit: vi.fn() }
  const choice = new DesktopLinuxCloseChoice({
    locale: () => resolveDesktopLocale('zh'),
    show,
    focus,
    isMinimized: () => true,
    reportError,
  })
  choice.close(actions)
  expect(order).toEqual(['focus', 'show'])
  response.resolve({ response: 0, checkboxChecked: false })
  await response.promise
  expect(actions.minimize).toHaveBeenCalledOnce()
})
