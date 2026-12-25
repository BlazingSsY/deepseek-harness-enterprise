/**
 * Per-user persistent storage for enterprise default model selections.
 *
 * @module @deepseek-ai/dsh-agent-default-model/user-store
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { dshHomeDisplay, dshHomePath, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'

const USER_STATE_DIR = 'user-state'
const USER_SELECTIONS_FILE = 'model-selections.json'
const USER_STORE_SCHEMA = 1

/** Redacted diagnostic sink for user selection persistence errors and file corruption. */
export interface UserSelectionLogger {
  /**
   * Record a redacted warning without exposing raw user identifiers or filesystem paths.
   * @param message - sanitized diagnostic text.
   */
  warn(message: string): void
}

/** Error raised after failing to persist a per-user model selection to disk. */
export class UserSelectionSaveError extends Error {
  /**
   * @param userDigest - truncated SHA-256 hex digest identifying the enterprise user.
   * @param provider - provider route that failed to write.
   * @param model - model identifier that failed to write.
   * @param code - error code extracted from the underlying failure.
   * @param cause - underlying write failure for local diagnostics.
   */
  constructor(
    readonly userDigest: string,
    readonly provider: string,
    readonly model: string,
    readonly code: string,
    cause: unknown,
  ) {
    super(`failed to persist user model selection (${code})`, { cause })
    this.name = 'UserSelectionSaveError'
  }
}

function digestUser(userId: string): string {
  return createHash('sha256').update(userId).digest('hex').slice(0, 12)
}

function extractErrorCode(error: unknown, fallback: string): string {
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  return typeof code === 'string' && code.length > 0 ? code : fallback
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Project a selection onto a detached object, omitting absent reasoning effort.
 * @param input - source selection to normalize.
 * @returns a detached selection copy.
 */
export function cloneModelSelection(input: {
  provider: string
  model: string
  reasoningEffort?: string | undefined
}): ModelSelection {
  return {
    provider: input.provider,
    model: input.model,
    ...input.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: ReasoningEffortId(input.reasoningEffort) },
  }
}

/**
 * Compare two model selections across provider, model, and reasoning effort.
 * @param left - stored selection, or undefined when unset.
 * @param right - candidate selection to compare against `left`.
 * @returns true when both selections carry identical fields.
 */
export function sameModelSelection(left: ModelSelection | undefined, right: ModelSelection): boolean {
  return left !== undefined
    && left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort
}

function decodeSelection(raw: unknown): ModelSelection | undefined {
  if (!isPlainObject(raw)) return undefined
  const provider = raw['provider']
  const model = raw['model']
  const reasoningEffort = raw['reasoningEffort']
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (typeof model !== 'string' || model.length === 0) return undefined
  if (reasoningEffort !== undefined && (typeof reasoningEffort !== 'string' || reasoningEffort.length === 0)) {
    return undefined
  }
  return cloneModelSelection({ provider, model, reasoningEffort })
}

function decodeStore(raw: unknown): Map<string, ModelSelection> | undefined {
  if (!isPlainObject(raw) || raw['schema'] !== USER_STORE_SCHEMA) return undefined
  const rawByUser = raw['byUser']
  if (!isPlainObject(rawByUser)) return undefined
  const entries = new Map<string, ModelSelection>()
  for (const [userId, value] of Object.entries(rawByUser)) {
    if (userId.length === 0) return undefined
    const parsed = decodeSelection(value)
    if (parsed === undefined) return undefined
    entries.set(userId, parsed)
  }
  return entries
}

/** Atomic, serialized on-disk store for per-user enterprise model selections under `$DSH_HOME/user-state/model-selections.json`. */
export class UserSelectionStore {
  private operations: Promise<void> = Promise.resolve()
  private cache: { readonly file: string; readonly byUser: Map<string, ModelSelection> } | undefined

  /** @param logger - optional redacted warning sink for corrupted store or write failures. */
  constructor(private readonly logger?: UserSelectionLogger) {}

  /**
   * Read all persisted per-user model selections from disk.
   * Missing or corrupted files yield an empty map; corrupted files emit a redacted warning.
   * @returns a detached map from user id to validated model selection.
   */
  readAll(): Promise<Map<string, ModelSelection>> {
    return this.enqueue(async () => {
      const file = dshHomePath(USER_STATE_DIR, USER_SELECTIONS_FILE)
      const byUser = await this.readFromDisk(file)
      this.cache = { file, byUser }
      return new Map(byUser)
    })
  }

  /**
   * Atomically persist `selection` for `userId` with `0700` directory and `0600` file permissions.
   * Skips writing when the stored selection for `userId` already matches.
   * @param userId - non-empty enterprise user identifier.
   * @param selection - validated model selection to store.
   * @throws Error when `userId` is empty, or UserSelectionSaveError when atomic replacement fails.
   */
  write(userId: string, selection: ModelSelection): Promise<void> {
    if (userId.length === 0) {
      return Promise.reject(new Error('agent-default-model: userId must not be empty'))
    }
    const candidate = cloneModelSelection(selection)
    return this.enqueue(async () => {
      const file = dshHomePath(USER_STATE_DIR, USER_SELECTIONS_FILE)
      const current = await this.ensureLoaded(file)
      if (sameModelSelection(current.get(userId), candidate)) return
      const nextMap = new Map(current)
      nextMap.set(userId, candidate)
      await this.commit(file, nextMap, userId, candidate)
    })
  }

  /**
   * Remove the persisted model selection for `userId` if present.
   * Returns immediately without disk I/O when `userId` has no stored entry.
   * @param userId - enterprise user identifier whose entry should be deleted.
   * @throws UserSelectionSaveError when atomic replacement fails.
   */
  clear(userId: string): Promise<void> {
    if (userId.length === 0) return Promise.resolve()
    return this.enqueue(async () => {
      const file = dshHomePath(USER_STATE_DIR, USER_SELECTIONS_FILE)
      const current = await this.ensureLoaded(file)
      const existing = current.get(userId)
      if (existing === undefined) return
      const nextMap = new Map(current)
      nextMap.delete(userId)
      await this.commit(file, nextMap, userId, existing)
    })
  }

  private async ensureLoaded(file: string): Promise<Map<string, ModelSelection>> {
    if (this.cache?.file === file) return this.cache.byUser
    const loaded = await this.readFromDisk(file)
    this.cache = { file, byUser: loaded }
    return loaded
  }

  private async readFromDisk(file: string): Promise<Map<string, ModelSelection>> {
    let raw: string
    try {
      raw = await readFile(file, 'utf8')
    } catch (error: unknown) {
      const code = extractErrorCode(error, 'READ_ERROR')
      if (code === 'ENOENT') return new Map()
      this.warnCorrupted(code)
      return new Map()
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      this.warnCorrupted('INVALID_JSON')
      return new Map()
    }
    const decoded = decodeStore(parsed)
    if (decoded === undefined) {
      this.warnCorrupted('INVALID_FORMAT')
      return new Map()
    }
    return decoded
  }

  private warnCorrupted(code: string): void {
    const displayPath = `${dshHomeDisplay(resolveDshHome())}/${USER_STATE_DIR}/${USER_SELECTIONS_FILE}`
    this.logger?.warn(`model.selection.store_corrupted file=${displayPath} code=${code}`)
  }

  private async commit(
    file: string,
    nextMap: Map<string, ModelSelection>,
    userId: string,
    selectionForLog: ModelSelection,
  ): Promise<void> {
    const payload = `${JSON.stringify({
      schema: USER_STORE_SCHEMA,
      byUser: Object.fromEntries(nextMap),
    }, null, 2)}\n`
    try {
      await writeFileAtomic(file, payload, { mode: 0o600, dirMode: 0o700 })
    } catch (error: unknown) {
      const code = extractErrorCode(error, 'WRITE_FAILED')
      const digest = digestUser(userId)
      this.logger?.warn(
        `model.selection.save_failed user=${digest} provider=${selectionForLog.provider} model=${selectionForLog.model} code=${code}`,
      )
      throw new UserSelectionSaveError(digest, selectionForLog.provider, selectionForLog.model, code, error)
    }
    this.cache = { file, byUser: nextMap }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.operations.then(operation)
    this.operations = task.then(() => undefined, () => undefined)
    return task
  }
}
