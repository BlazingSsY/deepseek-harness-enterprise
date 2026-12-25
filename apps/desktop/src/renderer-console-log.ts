/**
 * Persistent renderer console log: warning- and error-level lines of the
 * primary window appended to `renderer-console.log` in the platform logs
 * directory, so intermittent failures such as connection retries remain
 * inspectable after the session ends. The file rotates once to
 * `renderer-console.log.1` when an append would exceed the size cap.
 */

import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** Current log file name inside the logs directory. */
export const RENDERER_CONSOLE_LOG_NAME = 'renderer-console.log'

/** Bytes after which the current file is moved to `<name>.1`. */
export const RENDERER_CONSOLE_LOG_MAX_BYTES = 1024 * 1024

/** UTF-16 code units kept from one message; the remainder is replaced by a marker. */
export const RENDERER_CONSOLE_LOG_LINE_MAX_CHARS = 16 * 1024

/** Console levels written to the file. */
export type RendererConsoleLogLevel = 'warning' | 'error'

/**
 * Appends console lines in arrival order. Writes are serialized on one
 * promise chain, so the caller never awaits disk I/O. The first failed write
 * disables the log for the rest of the process and reports the error once
 * through `onFailure`; later lines are dropped.
 */
export class RendererConsoleLog {
  private readonly directory: string
  private readonly path: string
  private size: number | undefined
  private chain: Promise<void> = Promise.resolve()
  private failed = false

  /**
   * @param directory - the logs directory; created with mode `0o700` on the first write when missing.
   * @param onFailure - receives the first write failure.
   * @param maxBytes - rotation threshold of the current file.
   */
  constructor(directory: string, private readonly onFailure: (error: unknown) => void,
    private readonly maxBytes = RENDERER_CONSOLE_LOG_MAX_BYTES) {
    this.directory = directory
    this.path = join(directory, RENDERER_CONSOLE_LOG_NAME)
  }

  /**
   * Queue one console line.
   * @param level - the console level.
   * @param text - `<source>:<line> <message>`.
   * @param time - when the message arrived.
   */
  append(level: RendererConsoleLogLevel, text: string, time: Date = new Date()): void {
    if (this.failed) return
    const message = text.length > RENDERER_CONSOLE_LOG_LINE_MAX_CHARS
      ? `${text.slice(0, RENDERER_CONSOLE_LOG_LINE_MAX_CHARS)} [truncated]`
      : text
    const line = `${time.toISOString()} ${level} ${message.replaceAll('\n', '\n  ')}\n`
    this.chain = this.chain.then(() => this.write(line)).catch((error: unknown) => {
      if (this.failed) return
      this.failed = true
      this.onFailure(error)
    })
  }

  /** @returns a promise that settles after every queued line was written or dropped. */
  flushed(): Promise<void> {
    return this.chain
  }

  private async write(line: string): Promise<void> {
    if (this.failed) return
    const bytes = Buffer.byteLength(line)
    if (this.size === undefined) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      this.size = await currentSize(this.path)
    }
    if (this.size > 0 && this.size + bytes > this.maxBytes) {
      await rename(this.path, `${this.path}.1`)
      this.size = 0
    }
    await appendFile(this.path, line, { mode: 0o600 })
    this.size += bytes
  }
}

async function currentSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size
  } catch (error) {
    // ENOENT: the first write creates the file.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
}
