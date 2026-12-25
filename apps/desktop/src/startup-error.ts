/** Desktop failure diagnostics and in-process recovery before Host startup. */

import { EnterpriseConfigError } from '@deepseek-ai/dsh-app-boot'
import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import { formatDesktopMessage, type DesktopMessages } from './locale.ts'

/**
 * Preserve nested diagnostics when sending failures to a renderer.
 * @param error - Startup or runtime failure.
 * @returns Serializable error state.
 */
export function desktopErrorState(error: unknown): { phase: 'error'; message: string } {
  const message = error instanceof AggregateError
    ? [error.message, ...error.errors.map(item => desktopErrorState(item).message)].join('\n')
    : error instanceof Error ? error.message : String(error)
  return { phase: 'error', message }
}

interface EnterpriseConfigRecoveryOperations {
  readonly messages: DesktopMessages
  show(options: MessageBoxOptions): Promise<MessageBoxReturnValue>
  writeReport(error: EnterpriseConfigError): Promise<string | undefined>
  revealReport(path: string): Promise<void>
}

/**
 * Keep startup in the main process until the enterprise files pass validation or the user exits.
 * @param check - Read and validate the current files, throwing EnterpriseConfigError for an unusable configuration.
 * @param operations - Localized native dialog and diagnostic report operations.
 * @returns True after successful validation, or false when the user exits.
 */
export async function runEnterpriseConfigErrorLoop(
  check: () => void, operations: EnterpriseConfigRecoveryOperations,
): Promise<boolean> {
  const { messages } = operations
  for (;;) {
    let diagnostic: EnterpriseConfigError
    try {
      check()
      return true
    } catch (error) {
      if (!(error instanceof EnterpriseConfigError)) throw error
      // Unexpected field names can originate in configuration data. Report only the code and file.
      diagnostic = new EnterpriseConfigError(error.code, error.path)
    }

    let reportPath: string | undefined
    let reportStatus = ''
    for (;;) {
      const { response } = await operations.show({
        type: 'error',
        title: messages.startupFailed,
        message: messages.enterpriseConfigInvalid,
        detail: [diagnostic.message, reportStatus].filter(Boolean).join('\n'),
        buttons: [messages.exitApplication, messages.retryEnterpriseConfig, messages.getDiagnosticReport],
        defaultId: 1,
        cancelId: 0,
        noLink: true,
      })
      if (response === 0) return false
      if (response === 1) break

      try {
        reportPath ??= await operations.writeReport(diagnostic)
      } catch (_error) {
        // Preserve the recovery choices when no diagnostic can be saved.
      }
      if (reportPath === undefined) {
        reportStatus = messages.reportUnavailable
      } else {
        const location = formatDesktopMessage(messages.reportWrittenTo, { path: reportPath })
        try {
          await operations.revealReport(reportPath)
          reportStatus = `${messages.reportShareHint}\n${location}`
        } catch (_error) {
          reportStatus = `${messages.reportRevealFailed}\n${location}`
        }
      }
    }
  }
}
