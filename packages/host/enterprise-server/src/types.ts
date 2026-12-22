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

/** Internal identifier for an enterprise service notification. */
export type NotificationId = Branded<'NotificationId'>

/** The six controlled client release target channels. */
export type ClientReleaseTargetKey =
  | 'win-x64-nsis'
  | 'win-x64-portable-zip'
  | 'kylin-x64-deb'
  | 'kylin-x64-appimage'
  | 'kylin-arm64-deb'
  | 'kylin-arm64-appimage'

/** Lifecycle state of one client release batch. */
export type ClientReleaseStatus = 'draft' | 'published' | 'deprecated'

/** Package archetype of one release artifact. */
export type ClientReleasePackageType = 'nsis' | 'portable-zip' | 'deb' | 'appimage'

/** Normalized enterprise application version with an optional kylin revision. */
export interface EnterpriseVersion {
  readonly appVersion: string
  readonly revision: number
  readonly displayVersion: string
}

/** Public metadata of one stored client release artifact. */
export interface ReleaseArtifactDto {
  readonly artifactId: string
  readonly id: string
  readonly releaseId: string
  readonly targetKey: ClientReleaseTargetKey
  readonly platform: 'windows' | 'linux'
  readonly arch: 'x64' | 'arm64'
  readonly packageType: ClientReleasePackageType
  readonly filename: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly uploadedBy: string
  readonly uploadedAt: number
}

/** Public metadata of one client release batch. */
export interface ReleaseDto {
  readonly id: string
  readonly appVersion: string
  readonly revision: number
  readonly displayVersion: string
  readonly releaseNotes: string
  readonly status: ClientReleaseStatus
  readonly createdBy: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly publishedAt: number | null
  readonly activeTargets: ClientReleaseTargetKey[]
  readonly artifacts: ReleaseArtifactDto[]
}

/** Active per-target release pointer with joined release and artifact metadata. */
export interface ReleasePointerDto {
  readonly targetKey: ClientReleaseTargetKey
  readonly releaseId: string
  readonly artifactId: string
  readonly displayVersion: string
  readonly filename: string
  readonly sha256: string
  readonly sizeBytes: number
  readonly isRollback: boolean
  readonly updatedAt: number
  readonly updatedBy: string
}

/** Administration list payload containing active pointers and all release batches. */
export interface ReleaseListDto {
  readonly pointers: ReleasePointerDto[]
  readonly releases: ReleaseDto[]
}

/** Artifact metadata embedded in an update check response. */
export interface UpdateCheckArtifactDto {
  readonly artifactId: string
  readonly targetKey: ClientReleaseTargetKey
  readonly filename: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly downloadPath: string
}

/** Release metadata embedded in an update check response. */
export interface UpdateCheckReleaseDto {
  readonly releaseId: string
  readonly appVersion: string
  readonly revision: number
  readonly displayVersion: string
  readonly releaseNotes: string
  readonly publishedAt: number
  readonly artifact: UpdateCheckArtifactDto
}

/** Authoritative update check response returned to a client key holder. */
export interface UpdateCheckResponse {
  readonly updateAvailable: boolean
  readonly isRollback?: boolean
  readonly targetKey: ClientReleaseTargetKey
  readonly currentVersion: EnterpriseVersion
  readonly release: UpdateCheckReleaseDto | null
}
