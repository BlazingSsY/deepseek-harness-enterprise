/** Purge expired and revoked refresh tokens on administrator request. */
import type { DatabaseSync } from 'node:sqlite'
import { pruneRefreshTokens } from '../db/repository.ts'

/** Maintains the refresh-token table on demand. */
export class SessionService {
  /**
   * @param db - Open enterprise database.
   * @param now - Clock returning Unix milliseconds.
   */
  constructor(private readonly db: DatabaseSync, private readonly now: () => number) {}

  /**
   * Delete revoked and expired refresh tokens in one transaction.
   * @returns The number of purged rows and the remaining active rows.
   */
  prune(): { prunedCount: number; activeCount: number } {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = pruneRefreshTokens(this.db, this.now())
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }
}
