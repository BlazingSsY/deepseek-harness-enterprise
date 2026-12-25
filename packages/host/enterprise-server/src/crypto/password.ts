/** Hash and verify enterprise passwords in the SQLite v1 format. */
import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'

const COST = { N: 16_384, r: 8, p: 1 }
const KEY_BYTES = 64
const HASH_FORMAT = /^scrypt\$16384\$8\$1\$([0-9a-f]{32})\$([0-9a-f]{128})$/u
const DUMMY_SALT = Buffer.alloc(16)
const DUMMY_DIGEST = Buffer.alloc(KEY_BYTES)

function encodeHash(salt: Buffer, digest: Buffer): string {
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('hex'), digest.toString('hex')].join('$')
}

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, KEY_BYTES, COST, (error, result) => {
      if (error !== null) reject(error)
      else resolve(result)
    })
  })
}

/**
 * Derive a salted scrypt hash for a credential written during database bootstrap.
 * @param password - The initial credential.
 * @returns The encoded scrypt parameters, salt, and digest.
 */
export function hashPassword(password: string): string {
  const salt = randomBytes(16)
  return encodeHash(salt, scryptSync(password, salt, KEY_BYTES, COST))
}

/**
 * Derive a salted scrypt hash on the worker pool for a credential replacement.
 * @param password - The replacement credential.
 * @returns The encoded scrypt parameters, salt, and digest.
 */
export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = randomBytes(16)
  return encodeHash(salt, await deriveKey(password, salt))
}

/**
 * Compare a submitted credential using scrypt on the worker pool.
 * @param password - The submitted credential.
 * @param encoded - The stored hash. Missing or invalid hashes use the same scrypt cost and always fail.
 * @returns Whether the submitted credential matches a valid stored hash.
 */
export async function verifyPassword(password: string, encoded?: string): Promise<boolean> {
  const [, saltHex, digestHex] = encoded?.match(HASH_FORMAT) ?? []
  const salt = saltHex === undefined ? DUMMY_SALT : Buffer.from(saltHex, 'hex')
  const digest = digestHex === undefined ? DUMMY_DIGEST : Buffer.from(digestHex, 'hex')
  const derived = await deriveKey(password, salt)
  const matches = timingSafeEqual(derived, digest)
  return digestHex !== undefined && matches
}
