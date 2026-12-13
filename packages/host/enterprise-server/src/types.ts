/** Configuration and nominal identifiers for enterprise persistence. */
import type { Branded } from '@deepseek-ai/dsh-brand'

/** Values supplied by the service when it opens enterprise persistence. */
export interface EnterpriseDbConfig {
  /** SQLite path, or the literal ':memory:' for a database scoped to the connection. */
  readonly dbPath: string
  /** Username used to create the administrator during bootstrap. */
  readonly bootstrapAdminUsername: string
  /** Required for schema version 0. Existing databases ignore this value. */
  readonly bootstrapAdminPassword?: string
  /** Upstream request timeout in milliseconds seeded into settings when the
   * row is absent. Defaults to 30000. */
  readonly upstreamTimeoutMs?: number
}

/** Internal identifier for an enterprise user. */
export type EnterpriseUserId = Branded<'EnterpriseUserId'>

/** Internal identifier for an enterprise company (organization unit). */
export type EnterpriseCompanyId = Branded<'EnterpriseCompanyId'>

/** Internal identifier for a department inside one company. */
export type EnterpriseDepartmentId = Branded<'EnterpriseDepartmentId'>

/** Internal identifier for a client key. */
export type ClientKeyId = Branded<'ClientKeyId'>
