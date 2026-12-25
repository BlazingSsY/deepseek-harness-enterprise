/** Explicit Linux window-close choice between minimizing and quitting the application. */

import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import type { DesktopLocale } from './locale.ts'

/** Localized shell dialog with focus and visible failure reporting. */
export interface DesktopLinuxCloseChoiceOptions {
  readonly locale: () => DesktopLocale
  readonly show: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>
  readonly focus: () => void
  readonly isMinimized?: () => boolean
  readonly reportError: (error: unknown) => void
}

interface CloseActions {
  minimize: () => void
  quit: () => void
}

/** Only an explicit choice changes the window; repeated requests focus the pending dialog. */
export class DesktopLinuxCloseChoice {
  private pending = false
  private disposed = false

  /** @param options - Localized copy, shell dialog, focus, and error reporting. */
  constructor(private readonly options: DesktopLinuxCloseChoiceOptions) {}

  /**
   * Ask how to close the window, retaining the first request while a dialog is open.
   * @param actions - Minimize the owned window or begin the application's normal quit flow.
   */
  close(actions: CloseActions): void {
    if (this.disposed) return
    if (this.pending) { this.options.focus(); return }
    this.pending = true
    void this.choose(actions)
  }

  /** Ignore pending dialog results and future requests once the window or application is disposed. */
  dispose(): void { this.disposed = true }

  private async choose(actions: CloseActions): Promise<void> {
    try {
      if (this.options.isMinimized?.()) this.options.focus()
      const { messages } = this.options.locale()
      const result = await this.options.show({ type: 'question', title: messages.aboutProduct,
        message: messages.linuxCloseTitle, detail: messages.linuxCloseDetail,
        buttons: [messages.linuxCloseMinimize, messages.linuxCloseQuit], defaultId: 0, cancelId: -1 })
      if (this.disposed) return
      if (result.response === 0) actions.minimize()
      else if (result.response === 1) actions.quit()
    } catch (error) {
      if (!this.disposed) this.options.reportError(error)
    } finally { this.pending = false }
  }
}
