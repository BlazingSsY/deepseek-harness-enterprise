import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import { expect, it, vi } from 'vitest'
import { DesktopVoiceModelCleanup } from '../src/voice-model-cleanup.ts'
import { en, zh, formatDesktopMessage, type DesktopMessages } from '../src/locale.ts'

function setup(messages: DesktopMessages = zh) {
  const confirmation = Promise.withResolvers<MessageBoxReturnValue>()
  const stop = Promise.withResolvers<undefined>()
  const clear = Promise.withResolvers<undefined>()
  const result = Promise.withResolvers<MessageBoxReturnValue>()
  const show = vi.fn<(options: MessageBoxOptions) => Promise<MessageBoxReturnValue>>()
    .mockReturnValueOnce(confirmation.promise).mockReturnValue(result.promise)
  const options = { edition: 'appimage' as const, messages: () => messages, available: vi.fn(() => true), show, focus: vi.fn(),
    stop: vi.fn(() => stop.promise), clear: vi.fn(() => clear.promise), exit: vi.fn(), reportError: vi.fn() }
  return { confirmation, stop, clear, result, options, cleanup: new DesktopVoiceModelCleanup(options) }
}

it.each([en, zh])('asks before stopping tasks or deleting voice resources ($voiceCleanupConfirm)', async (messages) => {
  const f = setup(messages)
  const pending = f.cleanup.show()
  expect(f.options.show).toHaveBeenCalledExactlyOnceWith({ type: 'warning', title: messages.voiceCleanupMenu,
    message: formatDesktopMessage(messages.voiceCleanupTitle, { edition: messages.voiceCleanupAppImage }),
    detail: messages.voiceCleanupDetail,
    buttons: [messages.voiceCleanupConfirm, messages.cancel], defaultId: 1, cancelId: 1 })
  expect(f.options.stop).not.toHaveBeenCalled()
  expect(f.options.clear).not.toHaveBeenCalled()
  f.confirmation.resolve({ response: 1, checkboxChecked: false })
  await pending
  expect(f.options.exit).not.toHaveBeenCalled()
  expect(f.cleanup.isPending).toBe(false)
})

it('waits for graceful shutdown before clearing, and for the result before exit', async () => {
  const f = setup()
  const pending = f.cleanup.show()
  f.confirmation.resolve({ response: 0, checkboxChecked: false })
  await vi.waitFor(() => { expect(f.options.stop).toHaveBeenCalledOnce() })
  expect(f.options.clear).not.toHaveBeenCalled()
  f.stop.resolve(undefined)
  await vi.waitFor(() => { expect(f.options.clear).toHaveBeenCalledOnce() })
  expect(f.options.show).toHaveBeenCalledTimes(1)
  f.clear.resolve(undefined)
  await vi.waitFor(() => { expect(f.options.show).toHaveBeenCalledTimes(2) })
  expect(f.options.show).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'info', message: zh.voiceCleanupComplete }))
  expect(f.options.exit).not.toHaveBeenCalled()
  f.result.resolve({ response: 0, checkboxChecked: false })
  await pending
  expect(f.options.exit).toHaveBeenCalledOnce()
})

it('never deletes files after an unconfirmed Host stop and reports that models were kept', async () => {
  const f = setup()
  const pending = f.cleanup.show()
  f.confirmation.resolve({ response: 0, checkboxChecked: false })
  const failure = new Error('Host did not finish teardown')
  f.stop.reject(failure)
  await vi.waitFor(() => { expect(f.options.show).toHaveBeenCalledTimes(2) })
  expect(f.options.clear).not.toHaveBeenCalled()
  expect(f.options.reportError).toHaveBeenCalledWith(failure)
  expect(f.options.show).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'error', detail: zh.voiceCleanupStopFailed }))
  f.result.resolve({ response: 0, checkboxChecked: false })
  await pending
  expect(f.options.exit).toHaveBeenCalledOnce()
})

it('reports a partial cleanup without displaying success', async () => {
  const f = setup()
  const pending = f.cleanup.show()
  f.confirmation.resolve({ response: 0, checkboxChecked: false })
  f.stop.resolve(undefined)
  await vi.waitFor(() => { expect(f.options.clear).toHaveBeenCalledOnce() })
  f.clear.reject(new Error('permission denied'))
  await vi.waitFor(() => { expect(f.options.show).toHaveBeenCalledTimes(2) })
  expect(f.options.show).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'error', detail: zh.voiceCleanupClearFailed }))
  f.result.resolve({ response: 0, checkboxChecked: false })
  await pending
})

it('focuses and joins repeated cleanup requests', async () => {
  const f = setup()
  const pending = f.cleanup.show()
  expect(f.cleanup.show()).toBe(pending)
  expect(f.options.focus).toHaveBeenCalledOnce()
  expect(f.options.show).toHaveBeenCalledOnce()
  f.confirmation.resolve({ response: 1, checkboxChecked: false })
  await pending
})

it.each(['disposed', 'unavailable'] as const)('ignores a late approval after becoming %s', async (reason) => {
  const f = setup()
  const pending = f.cleanup.show()
  if (reason === 'disposed') f.cleanup.dispose()
  else f.options.available.mockReturnValue(false)
  f.confirmation.resolve({ response: 0, checkboxChecked: false })
  await pending
  await f.cleanup.show()
  expect(f.options.show).toHaveBeenCalledOnce()
  expect(f.options.stop).not.toHaveBeenCalled()
  expect(f.options.clear).not.toHaveBeenCalled()
})

it('contains confirmation failures without stopping the application', async () => {
  const f = setup()
  const pending = f.cleanup.show()
  f.confirmation.reject(new Error('dialog failed'))
  await pending
  expect(f.options.reportError).toHaveBeenCalledOnce()
  expect(f.options.stop).not.toHaveBeenCalled()
  expect(f.options.exit).not.toHaveBeenCalled()
})

it('still exits after a successful cleanup if the result dialog fails', async () => {
  const f = setup()
  const pending = f.cleanup.show()
  f.confirmation.resolve({ response: 0, checkboxChecked: false })
  f.stop.resolve(undefined)
  f.clear.resolve(undefined)
  await vi.waitFor(() => { expect(f.options.show).toHaveBeenCalledTimes(2) })
  f.result.reject(new Error('window closed'))
  await pending
  expect(f.options.exit).toHaveBeenCalledOnce()
  expect(f.options.reportError).toHaveBeenCalledOnce()
})
