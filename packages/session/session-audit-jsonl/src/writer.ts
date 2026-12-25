/**
 * Serialized, permission-tightened, failure-isolated JSONL file writer.
 *
 * @module @deepseek-ai/dsh-session-audit-jsonl/writer
 */

import { appendFile, chmod, mkdir, stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

/** Logger callbacks used to surface write degradation and recovery without leaking payloads. */
export interface AuditWriterLogger {
  /** Emit a warning when persisting an audit record fails. */
  warn(message: string, detail: { readonly filePath: string; readonly errorCode: string; readonly kind: string }): void
  /** Emit an informational log once writes succeed again after a failure outage. */
  info(message: string, detail: { readonly filePath: string; readonly droppedCount: number }): void
}

/**
 * Process-wide FIFO write queue keyed by normalized target file path.
 * Sharing this chain across service instances ensures concurrent sessions and
 * hot-reload transitions writing to the same file never interleave JSONL lines.
 */
const pathWriteChains = new Map<string, Promise<void>>()

function normalizeQueueKey(filePath: string): string {
  const resolved = resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function extractErrnoCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return error instanceof Error ? error.name : 'WRITE_ERROR'
}

async function ensureDirectoryReady(dir: string): Promise<void> {
  const created = await mkdir(dir, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') return

  if (created !== undefined) {
    await chmod(dir, 0o700)
    return
  }

  // Only strip group/other permissions on already-existing loose directories.
  // Never add owner write bits back if an admin or test intentionally set 0o500.
  const info = await stat(dir)
  if ((info.mode & 0o077) !== 0) {
    await chmod(dir, info.mode & 0o700)
  }
}

async function tightenFilePermissions(filePath: string): Promise<void> {
  if (process.platform === 'win32') return
  const info = await stat(filePath)
  if ((info.mode & 0o777) !== 0o600) {
    await chmod(filePath, 0o600)
  }
}

/**
 * Append-only JSONL writer with strict serialization, restrictive POSIX
 * permissions (`0700` dir / `0600` file), and failure isolation.
 */
export class AuditJsonlWriter {
  /** Path to the target JSONL audit log file. */
  readonly filePath: string
  private readonly queueKey: string
  private readonly logger: AuditWriterLogger
  private readonly pending = new Set<Promise<void>>()
  private directoryVerified = false
  private inOutage = false
  private outageDropped = 0
  private totalDropped = 0

  /**
   * Create a writer targeting a single JSONL audit log path.
   *
   * @param filePath - destination JSONL path.
   * @param logger - host logger for failure and recovery notices.
   */
  constructor(filePath: string, logger: AuditWriterLogger) {
    this.filePath = resolve(filePath)
    this.queueKey = normalizeQueueKey(this.filePath)
    this.logger = logger
  }

  /**
   * Number of audit records dropped due to write errors over this writer's lifetime.
   *
   * @returns cumulative count of dropped records.
   */
  get droppedCount(): number {
    return this.totalDropped
  }

  /**
   * Queue one serialized audit record for sequential append.
   * Rejections are caught internally so audit I/O failures never propagate.
   *
   * @param kind - audit event kind for non-sensitive failure reporting.
   * @param line - pre-serialized single-line JSON string (without trailing newline).
   */
  enqueue(kind: string, line: string): void {
    const previous = pathWriteChains.get(this.queueKey) ?? Promise.resolve()
    const task = previous.then(() => this.writeLine(kind, line))
    const settled = task.finally(() => {
      this.pending.delete(settled)
      if (pathWriteChains.get(this.queueKey) === settled) {
        pathWriteChains.delete(this.queueKey)
      }
    })
    this.pending.add(settled)
    pathWriteChains.set(this.queueKey, settled)
  }

  /**
   * Wait until all queued writes submitted through this writer have completed.
   *
   * @returns promise resolving once pending writes settle.
   */
  async drain(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending])
    }
  }

  private async writeLine(kind: string, line: string): Promise<void> {
    try {
      if (!this.directoryVerified) {
        await ensureDirectoryReady(dirname(this.filePath))
        this.directoryVerified = true
      }
      await appendFile(this.filePath, `${line}\n`, { encoding: 'utf8', mode: 0o600 })
      await tightenFilePermissions(this.filePath)
      if (this.inOutage) {
        const recoveredDrops = this.outageDropped
        this.inOutage = false
        this.outageDropped = 0
        this.logger.info('audit.write.recovered', {
          filePath: this.filePath,
          droppedCount: recoveredDrops,
        })
      }
    } catch (error) {
      // Re-verify directory on subsequent attempts in case permissions or mount state changed.
      this.directoryVerified = false
      this.inOutage = true
      this.outageDropped += 1
      this.totalDropped += 1
      this.logger.warn('audit.write.failed', {
        filePath: this.filePath,
        errorCode: extractErrnoCode(error),
        kind,
      })
    }
  }
}
