/** SQLite persistence and aggregate reads for daily model token usage. */
import type { DatabaseSync } from 'node:sqlite'

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const usageStatements = new WeakMap<DatabaseSync, ReturnType<DatabaseSync['prepare']>>()

/** One atomic usage increment written to `token_usage_daily`. */
export interface TokenUsageRecordInput {
  /** Shanghai calendar day formatted as `YYYY-MM-DD`. */
  dayKey: string
  /** Snapshot of the caller's company ID. */
  companyId: string
  /** Snapshot of the caller's department ID, or an empty string when unassigned. */
  departmentId: string
  /** Caller user ID. */
  userId: string
  /** Public model ID. */
  modelId: string
  /** Model display name snapshot. */
  modelDisplayName: string
  /** Company name snapshot at request time. */
  companyNameSnapshot: string
  /** Department name snapshot at request time. */
  departmentNameSnapshot: string
  /** Number of requests represented by this increment. */
  requestCount: number
  /** Requests backed by an upstream usage object. */
  exactRequestCount: number
  /** Requests backed by heuristic estimation. */
  estimatedRequestCount: number
  /** Input tokens. */
  promptTokens: number
  /** Output tokens. */
  completionTokens: number
  /** Total tokens. */
  totalTokens: number
  /** Earliest request timestamp in Unix milliseconds. */
  firstRequestAt: number
  /** Latest request timestamp in Unix milliseconds. */
  lastRequestAt: number
}

/** Current organization identity snapshot used for one gateway request. */
export interface GatewayUsageIdentity {
  /** Current department ID, or an empty string when the account has none. */
  departmentId: string
  /** Current company display name with fallback to the stored user snapshot. */
  companyName: string
  /** Current department display name with fallback to the stored user snapshot. */
  departmentName: string
}

/** Aggregate query filters for daily token usage rows. */
export interface TokenUsageFilter {
  /** Inclusive lower `day_key` bound. */
  startDay?: string
  /** Inclusive upper `day_key` bound. */
  endDay?: string
  /** Optional model ID filter. */
  modelId?: string
  /** Optional company ID filter. */
  companyId?: string
}

/** Summary totals read across the filtered usage rows. */
export interface TokenUsageSummaryRow {
  totalTokens: number
  promptTokens: number
  completionTokens: number
  requestCount: number
  exactRequestCount: number
  estimatedRequestCount: number
  activeCompanyCount: number
  activeDepartmentCount: number
  activeUserCount: number
}

/** Department-level aggregate before display-name resolution and shares. */
export interface TokenUsageDepartmentAggregate {
  companyId: string
  departmentId: string
  companyNameSnapshot: string
  departmentNameSnapshot: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  requestCount: number
  activeUserCount: number
}

/** Model-level aggregate before display-name resolution and shares. */
export interface TokenUsageModelAggregate {
  modelId: string
  displayNameSnapshot: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  requestCount: number
  exactRequestCount: number
  estimatedRequestCount: number
}

/** One day bucket aggregate. */
export interface TokenUsageDailyAggregate {
  dayKey: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  requestCount: number
}

/** Company-level distinct active user count. */
export interface TokenUsageCompanyActiveAggregate {
  companyId: string
  activeUserCount: number
}

/** One company/department/model row ready for CSV export. */
export interface TokenUsageCsvAggregate {
  companyId: string
  departmentId: string
  modelId: string
  companyNameSnapshot: string
  departmentNameSnapshot: string
  modelDisplayNameSnapshot: string
  requestCount: number
  exactRequestCount: number
  estimatedRequestCount: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

/** One configured model available for the model filter selector. */
export interface TokenUsageModelOption {
  modelId: string
  displayName: string
}

/** All raw aggregates needed to assemble the management report. */
export interface TokenUsageSnapshot {
  summary: TokenUsageSummaryRow
  departments: TokenUsageDepartmentAggregate[]
  models: TokenUsageModelAggregate[]
  daily: TokenUsageDailyAggregate[]
  companyActiveUsers: TokenUsageCompanyActiveAggregate[]
  companyNames: Map<string, string>
  departmentNames: Map<string, string>
  configuredModels: TokenUsageModelOption[]
  daySpan: { startDay: string | undefined; endDay: string | undefined }
}

/**
 * Format a Unix millisecond timestamp as its Shanghai (UTC+8) calendar day.
 * @param ms - Timestamp in Unix milliseconds.
 * @returns Calendar day formatted as `YYYY-MM-DD`.
 */
export function formatShanghaiDayKey(ms: number): string {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS)
  const year = String(shifted.getUTCFullYear()).padStart(4, '0')
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function usageStatement(db: DatabaseSync): ReturnType<DatabaseSync['prepare']> {
  let statement = usageStatements.get(db)
  if (statement === undefined) {
    statement = db.prepare(`
      INSERT INTO token_usage_daily (
        day_key, company_id, department_id, user_id, model_id, model_display_name,
        company_name_snapshot, department_name_snapshot, request_count, exact_request_count, estimated_request_count,
        prompt_tokens, completion_tokens, total_tokens, first_request_at, last_request_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(day_key, company_id, department_id, user_id, model_id) DO UPDATE SET
        request_count = request_count + excluded.request_count,
        exact_request_count = exact_request_count + excluded.exact_request_count,
        estimated_request_count = estimated_request_count + excluded.estimated_request_count,
        prompt_tokens = prompt_tokens + excluded.prompt_tokens,
        completion_tokens = completion_tokens + excluded.completion_tokens,
        total_tokens = total_tokens + excluded.total_tokens,
        first_request_at = MIN(first_request_at, excluded.first_request_at),
        last_request_at = MAX(last_request_at, excluded.last_request_at),
        model_display_name = CASE WHEN excluded.model_display_name <> '' THEN excluded.model_display_name ELSE model_display_name END,
        company_name_snapshot = CASE WHEN excluded.company_name_snapshot <> '' THEN excluded.company_name_snapshot ELSE company_name_snapshot END,
        department_name_snapshot = CASE WHEN excluded.department_name_snapshot <> '' THEN excluded.department_name_snapshot ELSE department_name_snapshot END
    `)
    usageStatements.set(db, statement)
  }
  return statement
}

/**
 * Atomically add one request's token usage to its daily aggregate row.
 * @param db - Open enterprise database.
 * @param input - Usage counters and identity snapshots for one completed response.
 */
export function recordTokenUsage(db: DatabaseSync, input: TokenUsageRecordInput): void {
  const requestCount = Math.max(0, Math.trunc(input.requestCount))
  const exactRequestCount = Math.max(0, Math.trunc(input.exactRequestCount))
  const estimatedRequestCount = Math.max(0, Math.trunc(input.estimatedRequestCount))
  const promptTokens = Math.max(0, Math.trunc(input.promptTokens))
  const completionTokens = Math.max(0, Math.trunc(input.completionTokens))
  const totalTokens = Math.max(0, Math.trunc(input.totalTokens))
  usageStatement(db).run(
    input.dayKey, input.companyId, input.departmentId === '' ? '' : input.departmentId, input.userId, input.modelId,
    input.modelDisplayName, input.companyNameSnapshot, input.departmentNameSnapshot,
    requestCount, exactRequestCount, estimatedRequestCount,
    promptTokens, completionTokens, totalTokens, input.firstRequestAt, input.lastRequestAt,
  )
}

/**
 * Read the current department and display-name snapshot for one gateway caller.
 * @param db - Open enterprise database.
 * @param userId - Authenticated user ID.
 * @returns Current organization identity, with empty strings when unavailable.
 */
export function readGatewayUsageIdentity(db: DatabaseSync, userId: string): GatewayUsageIdentity {
  const row = db.prepare(`
    SELECT u.department_id AS departmentId,
      COALESCE(c.name, u.company, '') AS companyName,
      CASE WHEN u.department_id IS NULL THEN '' ELSE COALESCE(d.name, u.department, '') END AS departmentName
    FROM users AS u
    LEFT JOIN companies AS c ON c.id = u.company_id
    LEFT JOIN departments AS d ON d.id = u.department_id
    WHERE u.id = ?
  `).get(userId) as { departmentId: string | null; companyName: string; departmentName: string } | undefined
  return {
    departmentId: typeof row?.departmentId === 'string' ? row.departmentId : '',
    companyName: row?.companyName ?? '',
    departmentName: row?.departmentName ?? '',
  }
}

function whereClause(filter: TokenUsageFilter): { clause: string; params: string[] } {
  const conditions: string[] = []
  const params: string[] = []
  if (filter.startDay !== undefined) {
    conditions.push('day_key >= ?')
    params.push(filter.startDay)
  }
  if (filter.endDay !== undefined) {
    conditions.push('day_key <= ?')
    params.push(filter.endDay)
  }
  if (filter.modelId !== undefined && filter.modelId !== '') {
    conditions.push('model_id = ?')
    params.push(filter.modelId)
  }
  if (filter.companyId !== undefined && filter.companyId !== '') {
    conditions.push('company_id = ?')
    params.push(filter.companyId)
  }
  return { clause: conditions.length === 0 ? '' : ' WHERE ' + conditions.join(' AND '), params }
}

/**
 * Read all aggregate slices for the token usage report from one database.
 * @param db - Open enterprise database.
 * @param filter - Day range and optional model or company filters.
 * @returns Raw summary, department, model, daily, names, and configured model data.
 */
export function readTokenUsageSnapshot(db: DatabaseSync, filter: TokenUsageFilter): TokenUsageSnapshot {
  const { clause, params } = whereClause(filter)
  const summaryRow = db.prepare(`
    SELECT COALESCE(SUM(total_tokens), 0) AS totalTokens,
      COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
      COALESCE(SUM(completion_tokens), 0) AS completionTokens,
      COALESCE(SUM(request_count), 0) AS requestCount,
      COALESCE(SUM(exact_request_count), 0) AS exactRequestCount,
      COALESCE(SUM(estimated_request_count), 0) AS estimatedRequestCount,
      COUNT(DISTINCT company_id) AS activeCompanyCount,
      COUNT(DISTINCT company_id || ':' || department_id) AS activeDepartmentCount,
      COUNT(DISTINCT user_id) AS activeUserCount
    FROM token_usage_daily${clause}
  `).get(...params) as Record<string, number | bigint | null> | undefined
  const summary: TokenUsageSummaryRow = {
    totalTokens: Number(summaryRow?.['totalTokens'] ?? 0),
    promptTokens: Number(summaryRow?.['promptTokens'] ?? 0),
    completionTokens: Number(summaryRow?.['completionTokens'] ?? 0),
    requestCount: Number(summaryRow?.['requestCount'] ?? 0),
    exactRequestCount: Number(summaryRow?.['exactRequestCount'] ?? 0),
    estimatedRequestCount: Number(summaryRow?.['estimatedRequestCount'] ?? 0),
    activeCompanyCount: Number(summaryRow?.['activeCompanyCount'] ?? 0),
    activeDepartmentCount: Number(summaryRow?.['activeDepartmentCount'] ?? 0),
    activeUserCount: Number(summaryRow?.['activeUserCount'] ?? 0),
  }

  const departments = (db.prepare(`
    SELECT company_id AS companyId, department_id AS departmentId,
      MAX(company_name_snapshot) AS companyNameSnapshot,
      MAX(department_name_snapshot) AS departmentNameSnapshot,
      SUM(prompt_tokens) AS promptTokens, SUM(completion_tokens) AS completionTokens,
      SUM(total_tokens) AS totalTokens, SUM(request_count) AS requestCount,
      COUNT(DISTINCT user_id) AS activeUserCount
    FROM token_usage_daily${clause}
    GROUP BY company_id, department_id
  `).all(...params) as Array<Record<string, string | number | bigint | null>>).map(row => ({
    companyId: String(row['companyId'] ?? ''),
    departmentId: String(row['departmentId'] ?? ''),
    companyNameSnapshot: String(row['companyNameSnapshot'] ?? ''),
    departmentNameSnapshot: String(row['departmentNameSnapshot'] ?? ''),
    promptTokens: Number(row['promptTokens'] ?? 0),
    completionTokens: Number(row['completionTokens'] ?? 0),
    totalTokens: Number(row['totalTokens'] ?? 0),
    requestCount: Number(row['requestCount'] ?? 0),
    activeUserCount: Number(row['activeUserCount'] ?? 0),
  }))

  const models = (db.prepare(`
    SELECT model_id AS modelId, MAX(model_display_name) AS displayNameSnapshot,
      SUM(prompt_tokens) AS promptTokens, SUM(completion_tokens) AS completionTokens,
      SUM(total_tokens) AS totalTokens, SUM(request_count) AS requestCount,
      SUM(exact_request_count) AS exactRequestCount, SUM(estimated_request_count) AS estimatedRequestCount
    FROM token_usage_daily${clause}
    GROUP BY model_id
  `).all(...params) as Array<Record<string, string | number | bigint | null>>).map(row => ({
    modelId: String(row['modelId'] ?? ''),
    displayNameSnapshot: String(row['displayNameSnapshot'] ?? ''),
    promptTokens: Number(row['promptTokens'] ?? 0),
    completionTokens: Number(row['completionTokens'] ?? 0),
    totalTokens: Number(row['totalTokens'] ?? 0),
    requestCount: Number(row['requestCount'] ?? 0),
    exactRequestCount: Number(row['exactRequestCount'] ?? 0),
    estimatedRequestCount: Number(row['estimatedRequestCount'] ?? 0),
  }))

  const daily = (db.prepare(`
    SELECT day_key AS dayKey, SUM(prompt_tokens) AS promptTokens, SUM(completion_tokens) AS completionTokens,
      SUM(total_tokens) AS totalTokens, SUM(request_count) AS requestCount
    FROM token_usage_daily${clause}
    GROUP BY day_key ORDER BY day_key ASC
  `).all(...params) as Array<Record<string, string | number | bigint | null>>).map(row => ({
    dayKey: String(row['dayKey'] ?? ''),
    promptTokens: Number(row['promptTokens'] ?? 0),
    completionTokens: Number(row['completionTokens'] ?? 0),
    totalTokens: Number(row['totalTokens'] ?? 0),
    requestCount: Number(row['requestCount'] ?? 0),
  }))

  const companyActiveUsers = (db.prepare(`
    SELECT company_id AS companyId, COUNT(DISTINCT user_id) AS activeUserCount
    FROM token_usage_daily${clause}
    GROUP BY company_id
  `).all(...params) as Array<Record<string, string | number | bigint | null>>).map(row => ({
    companyId: String(row['companyId'] ?? ''),
    activeUserCount: Number(row['activeUserCount'] ?? 0),
  }))

  const companyNames = new Map<string, string>()
  for (const row of db.prepare('SELECT id, name FROM companies').all() as Array<{ id: string; name: string }>) {
    companyNames.set(row.id, row.name)
  }
  const departmentNames = new Map<string, string>()
  for (const row of db.prepare('SELECT id, name FROM departments').all() as Array<{ id: string; name: string }>) {
    departmentNames.set(row.id, row.name)
  }
  const configuredModelRows = db.prepare('SELECT id, display_name AS displayName FROM models ORDER BY id')
    .all() as Array<{ id: string; displayName: string | null }>
  const configuredModels = configuredModelRows.map(row => ({
    modelId: row.id,
    displayName: row.displayName ?? '',
  }))

  const spanRow = db.prepare(
    'SELECT MIN(day_key) AS startDay, MAX(day_key) AS endDay FROM token_usage_daily' + clause,
  ).get(...params) as { startDay: string | null; endDay: string | null } | undefined

  return {
    summary,
    departments,
    models,
    daily,
    companyActiveUsers,
    companyNames,
    departmentNames,
    configuredModels,
    daySpan: {
      startDay: typeof spanRow?.startDay === 'string' ? spanRow.startDay : undefined,
      endDay: typeof spanRow?.endDay === 'string' ? spanRow.endDay : undefined,
    },
  }
}

/**
 * Read company/department/model aggregate rows for CSV export.
 * @param db - Open enterprise database.
 * @param filter - Day range and optional model or company filters.
 * @returns Aggregates ordered by company, department, then model ID.
 */
export function listTokenUsageCsvAggregates(db: DatabaseSync, filter: TokenUsageFilter): TokenUsageCsvAggregate[] {
  const { clause, params } = whereClause(filter)
  const rows = db.prepare(`
    SELECT company_id AS companyId, department_id AS departmentId, model_id AS modelId,
      MAX(company_name_snapshot) AS companyNameSnapshot,
      MAX(department_name_snapshot) AS departmentNameSnapshot,
      MAX(model_display_name) AS modelDisplayNameSnapshot,
      SUM(request_count) AS requestCount, SUM(exact_request_count) AS exactRequestCount,
      SUM(estimated_request_count) AS estimatedRequestCount,
      SUM(prompt_tokens) AS promptTokens, SUM(completion_tokens) AS completionTokens,
      SUM(total_tokens) AS totalTokens
    FROM token_usage_daily${clause}
    GROUP BY company_id, department_id, model_id
    ORDER BY company_id ASC, department_id ASC, model_id ASC
  `).all(...params) as Array<Record<string, string | number | bigint | null>>
  return rows.map(row => ({
    companyId: String(row['companyId'] ?? ''),
    departmentId: String(row['departmentId'] ?? ''),
    modelId: String(row['modelId'] ?? ''),
    companyNameSnapshot: String(row['companyNameSnapshot'] ?? ''),
    departmentNameSnapshot: String(row['departmentNameSnapshot'] ?? ''),
    modelDisplayNameSnapshot: String(row['modelDisplayNameSnapshot'] ?? ''),
    requestCount: Number(row['requestCount'] ?? 0),
    exactRequestCount: Number(row['exactRequestCount'] ?? 0),
    estimatedRequestCount: Number(row['estimatedRequestCount'] ?? 0),
    promptTokens: Number(row['promptTokens'] ?? 0),
    completionTokens: Number(row['completionTokens'] ?? 0),
    totalTokens: Number(row['totalTokens'] ?? 0),
  }))
}
