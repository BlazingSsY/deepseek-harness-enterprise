/** Create and retire client keys while keeping at least one active after a disable. */
import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  countActiveClientKeys, disableClientKey, insertClientKey, listClientKeys, readClientKeyStatus,
  type ClientKeyMetadata,
} from '../db/repository.ts'
import type { ClientKeyId } from '../types.ts'

/** Manages stored key metadata and returns plaintext only at creation. */
export class ClientKeyService {
  /**
   * @param db - Open enterprise database.
   * @param now - Clock returning Unix milliseconds.
   */
  constructor(private readonly db: DatabaseSync, private readonly now: () => number) {}

  /**
   * List stored client keys without secrets or digests.
   * @returns Metadata rows in creation order.
   */
  list(): ClientKeyMetadata[] {
    return listClientKeys(this.db)
  }

  /**
   * Generate a new client key, persist its SHA-256 digest and last four characters, and return plaintext once.
   * @param name - Administrator-supplied non-empty key name.
   * @returns The assigned key ID and one-time plaintext key.
   */
  create(name: string): { id: ClientKeyId; key: string } {
    const key = 'dsh_ck_' + randomBytes(32).toString('base64url')
    const digest = createHash('sha256').update(key).digest('hex')
    const id = insertClientKey(this.db, name, digest, key.slice(-4), this.now())
    return { id, key }
  }

  /**
   * Disable a client key atomically unless it is the last active key.
   * @param id - Target client key ID.
   * @returns Whether the key is now disabled, missing, or protected as the sole active key.
   */
  disable(id: string): 'success' | 'not_found' | 'last_client_key' {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const status = readClientKeyStatus(this.db, id)
      const result = status === undefined ? 'not_found'
        : status === 'active' && countActiveClientKeys(this.db) <= 1 ? 'last_client_key'
          : 'success'
      if (result === 'success' && status === 'active') disableClientKey(this.db, id)
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }
}
