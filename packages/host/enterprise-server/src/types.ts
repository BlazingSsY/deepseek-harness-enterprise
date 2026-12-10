/** Configuration and nominal identifiers for enterprise persistence. */
import type { Branded } from '@deepseek-ai/dsh-brand'

/** Values supplied by the service when it opens enterprise persistence. */
export interface EnterpriseDbConfig {
  /** SQLite path, or the literal ':memory:' for a database scoped to the connection. */
  readonly dbPath: string
  /** Username used to create the administrator during bootstrap. */
  readonly bootstrapAdminUsername: string
  /** Required for schema version 0. Existing v1 databases ignore this value. */
  readonly bootstrapAdminPassword?: string
}

/** Internal identifier for an enterprise user. */
export type EnterpriseUserId = Branded<'EnterpriseUserId'>

/** Internal identifier for a client key. */
export type ClientKeyId = Branded<'ClientKeyId'>
