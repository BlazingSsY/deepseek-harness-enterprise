/** Acknowledgement before a desktop launch uses a different persistent data location. */
import { createHash } from 'node:crypto'
import { access, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import { formatDesktopMessage, type DesktopLocale } from './locale.ts'
import { errorCode } from './node-error-code.ts'

/** Prepared private storage and the native dialog owned by the current desktop process. */
export interface PortableStorageNoticeOptions {
  readonly root: string
  readonly userData: string
  readonly previousDshHome: string
  readonly locale: DesktopLocale
  readonly show: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>
}

/**
 * Explain the selected location before opening a profile, once per acknowledged location.
 * A cancelled dialog leaves the acknowledgement absent. Recording failure remains visible
 * and permits this launch; the next launch prompts again. Existing application data is untouched.
 * @param options - Prepared storage, previous Harness location, localized copy, and dialog.
 * @returns Whether the user acknowledged this location and the caller may continue startup.
 */
export async function confirmPortableStorageNotice(options: PortableStorageNoticeOptions): Promise<boolean> {
  const identity = createHash('sha256').update(options.root).digest('hex')
  const marker = join(options.userData, `portable-home-${identity}.confirmed`)
  try { await access(marker); return true }
  catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
  }
  const { messages } = options.locale
  const result = await options.show({ type: 'info', title: messages.aboutProduct,
    message: messages.portableStorageTitle,
    detail: formatDesktopMessage(messages.portableStorageDetail, { path: options.root, previous: options.previousDshHome }),
    buttons: [messages.portableStorageContinue], defaultId: 0, cancelId: -1 })
  if (result.response !== 0) return false
  try { await writeFile(marker, '', { flag: 'wx', mode: 0o600 }) }
  catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      console.warn('desktop: could not record portable storage acknowledgement', error)
    }
  }
  return true
}
