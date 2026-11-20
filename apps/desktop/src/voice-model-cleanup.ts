/** Explicit desktop voice cleanup after the Host has completed a graceful shutdown. */

import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import { formatDesktopMessage, type DesktopMessages } from './locale.ts'
import type { DesktopVoiceEdition } from './voice-model-storage.ts'

/** Shell-owned dialogs and edition-scoped storage operations. */
export interface DesktopVoiceModelCleanupOptions {
  readonly edition: DesktopVoiceEdition
  readonly messages: () => DesktopMessages
  readonly available: () => boolean
  readonly show: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>
  readonly focus: () => void
  /** Reject unless the Host and its recognizer have completed graceful teardown. */
  readonly stop: () => Promise<void>
  /** Remove only this desktop edition's managed voice resources. */
  readonly clear: () => Promise<void>
  readonly exit: () => void
  readonly reportError: (error: unknown) => void
}

/** One confirmation and cleanup at a time; cancelled dialogs never stop the Host or remove files. */
export class DesktopVoiceModelCleanup {
  private operation: Promise<void> | undefined
  private disposed = false

  /** @param options - Localized UI and ordered shutdown, storage cleanup, and application exit. */
  constructor(private readonly options: DesktopVoiceModelCleanupOptions) {}

  /** Whether a confirmation, shutdown, or cleanup result is pending. */
  get isPending(): boolean { return this.operation !== undefined }

  /**
   * Open one cleanup decision; repeated requests focus and join the existing operation.
   * @returns Completion of cancellation or the cleanup result and application exit request.
   */
  show(): Promise<void> {
    if (this.operation !== undefined) { this.options.focus(); return this.operation }
    if (this.disposed || !this.options.available()) return Promise.resolve()
    this.operation = this.run().finally(() => { this.operation = undefined })
    return this.operation
  }

  /** Reject future requests and ignore confirmation results after normal application shutdown starts. */
  dispose(): void { this.disposed = true }

  private async run(): Promise<void> {
    const messages = this.options.messages()
    const title = formatDesktopMessage(messages.voiceCleanupTitle, {
      edition: this.options.edition === 'deb' ? messages.voiceCleanupDeb : messages.voiceCleanupAppImage,
    })
    try {
      const result = await this.options.show({ type: 'warning', title: messages.voiceCleanupMenu,
        message: title, detail: messages.voiceCleanupDetail,
        buttons: [messages.voiceCleanupConfirm, messages.cancel], defaultId: 1, cancelId: 1 })
      if (result.response !== 0 || this.disposed || !this.options.available()) return
    } catch (error) { this.options.reportError(error); return }

    let stage: 'stop' | 'clear' | 'complete' = 'stop'
    try {
      await this.options.stop()
      stage = 'clear'
      await this.options.clear()
      stage = 'complete'
    } catch (error) { this.options.reportError(error) }

    try {
      await this.options.show({ type: stage === 'complete' ? 'info' : 'error', title: messages.voiceCleanupMenu,
        message: stage === 'complete' ? messages.voiceCleanupComplete : messages.voiceCleanupFailed,
        detail: stage === 'stop' ? messages.voiceCleanupStopFailed
          : stage === 'clear' ? messages.voiceCleanupClearFailed : messages.voiceCleanupCompleteDetail,
        buttons: [messages.exitApplication], defaultId: 0, cancelId: 0 })
    } catch (error) { this.options.reportError(error) }
    finally { this.options.exit() }
  }
}
