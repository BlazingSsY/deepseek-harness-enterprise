/** Token usage report aggregation, calendar range resolution, and CSV export. */
import type { DatabaseSync } from 'node:sqlite'
import {
  formatShanghaiDayKey, listTokenUsageCsvAggregates, readTokenUsageSnapshot,
  type TokenUsageFilter, type TokenUsageSummaryRow,
} from '../db/token-usage-repository.ts'

const DAY_MS = 24 * 60 * 60 * 1000

/** Supported time range preset names for token usage queries. */
export type TokenUsageRange = 'today' | '7d' | '30d' | 'all' | 'custom'

/** Query inputs accepted by the token usage report and CSV endpoints. */
export interface TokenUsageQuery {
  /** Range preset; defaults to `7d` when omitted or empty. */
  range?: string
  /** Inclusive `YYYY-MM-DD` start date for custom ranges. */
  startDate?: string
  /** Inclusive `YYYY-MM-DD` end date for custom ranges. */
  endDate?: string
  /** Optional model ID filter. */
  modelId?: string
  /** Optional company ID filter. */
  companyId?: string
}

/** Department usage row nested under a company in the report. */
export interface TokenUsageDepartmentRow {
  departmentId: string
  departmentName: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  requestCount: number
  sharePercentWithinCompany: number
  activeUserCount: number
}

/** Company usage row with its department breakdown. */
export interface TokenUsageCompanyRow {
  companyId: string
  companyName: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  requestCount: number
  sharePercent: number
  activeUserCount: number
  departments: TokenUsageDepartmentRow[]
}

/** Model usage row in the report. */
export interface TokenUsageModelRow {
  modelId: string
  displayName: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  requestCount: number
  exactRequestCount: number
  estimatedRequestCount: number
  sharePercent: number
}

/** One day in the report trend series. */
export interface TokenUsageDailyPoint {
  dayKey: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  requestCount: number
}

/** One model option offered by the report filter selector. */
export interface TokenUsageAvailableModel {
  modelId: string
  displayName: string
}

/** Complete payload of `GET /admin/api/token-usage`. */
export interface TokenUsageReport {
  summary: TokenUsageSummaryRow
  companies: TokenUsageCompanyRow[]
  models: TokenUsageModelRow[]
  dailyTrend: TokenUsageDailyPoint[]
  availableModels: TokenUsageAvailableModel[]
}

/** Result of assembling the usage report, including field-level validation failures. */
export type TokenUsageReportResult =
  | { kind: 'success'; report: TokenUsageReport }
  | { kind: 'invalid_request'; field: string }

/** Result of exporting token usage CSV, including field-level validation failures. */
export type TokenUsageCsvResult =
  | { kind: 'success'; csv: string; filename: string }
  | { kind: 'invalid_request'; field: string }

interface ResolvedRange {
  startDate: string | undefined
  endDate: string | undefined
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

function parseDayKey(dayKey: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(dayKey)
  if (match === null) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const ms = Date.UTC(year, month - 1, day)
  const date = new Date(ms)
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined
  return ms
}

function dayKeyFromUtcMs(ms: number): string {
  const date = new Date(ms)
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
}

function shiftDayKey(dayKey: string, offsetDays: number): string {
  const ms = parseDayKey(dayKey)
  return ms === undefined ? dayKey : dayKeyFromUtcMs(ms + offsetDays * DAY_MS)
}

function dayKeyRange(startDay: string, endDay: string): string[] {
  const start = parseDayKey(startDay)
  const end = parseDayKey(endDay)
  if (start === undefined || end === undefined || start > end) return []
  const days: string[] = []
  for (let ms = start; ms <= end; ms += DAY_MS) days.push(dayKeyFromUtcMs(ms))
  return days
}

function roundPercent(part: number, total: number): number {
  return total > 0 ? Math.round((part / total) * 10_000) / 100 : 0
}

function resolveRange(nowMs: number, query: TokenUsageQuery): ResolvedRange | { invalid: string } {
  const range = query.range === undefined || query.range === '' ? '7d' : query.range
  const today = formatShanghaiDayKey(nowMs)
  if (range === 'today') return { startDate: today, endDate: today }
  if (range === '7d') return { startDate: shiftDayKey(today, -6), endDate: today }
  if (range === '30d') return { startDate: shiftDayKey(today, -29), endDate: today }
  if (range === 'all') return { startDate: undefined, endDate: undefined }
  if (range !== 'custom') return { invalid: 'range' }
  const startDate = query.startDate
  if (startDate === undefined || startDate === '') return { invalid: 'startDate' }
  const startMs = parseDayKey(startDate)
  if (startMs === undefined) return { invalid: 'startDate' }
  const endDate = query.endDate
  if (endDate === undefined || endDate === '') return { invalid: 'endDate' }
  const endMs = parseDayKey(endDate)
  if (endMs === undefined || endMs < startMs) return { invalid: 'endDate' }
  return { startDate, endDate }
}

function buildFilter(range: ResolvedRange, query: TokenUsageQuery): TokenUsageFilter {
  const filter: TokenUsageFilter = {}
  if (range.startDate !== undefined) filter.startDay = range.startDate
  if (range.endDate !== undefined) filter.endDay = range.endDate
  if (query.modelId !== undefined && query.modelId !== '') filter.modelId = query.modelId
  if (query.companyId !== undefined && query.companyId !== '') filter.companyId = query.companyId
  return filter
}

function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/u.test(value) ? "'" + value : value
  return /[",\r\n]/u.test(safe) ? '"' + safe.replaceAll('"', '""') + '"' : safe
}

const CSV_HEADERS = [
  '统计区间', '单位名称', '部门名称', '模型名称（模型 ID）', '调用次数', '精确统计次数', '估算统计次数',
  '输入 Token', '输出 Token', '总 Token',
]

/** Aggregates stored token usage and produces report or CSV responses. */
export class TokenUsageService {
  /**
   * @param db - Open enterprise database.
   * @param now - Clock returning Unix milliseconds.
   */
  constructor(private readonly db: DatabaseSync, private readonly now: () => number) {}

  /**
   * Assemble summary, company/department rankings, model distribution, and daily trend.
   * @param query - Range, date, model, and company filters.
   * @returns The report or a field-level validation failure.
   */
  report(query: TokenUsageQuery): TokenUsageReportResult {
    const range = resolveRange(this.now(), query)
    if ('invalid' in range) return { kind: 'invalid_request', field: range.invalid }
    const snapshot = readTokenUsageSnapshot(this.db, buildFilter(range, query))
    const totalTokens = snapshot.summary.totalTokens
    const companyActive = new Map(snapshot.companyActiveUsers.map(row => [row.companyId, row.activeUserCount]))
    const configuredModels = new Map(snapshot.configuredModels.map(row => [row.modelId, row.displayName]))

    const departmentsByCompany = new Map<string, typeof snapshot.departments>()
    for (const department of snapshot.departments) {
      const list = departmentsByCompany.get(department.companyId) ?? []
      list.push(department)
      departmentsByCompany.set(department.companyId, list)
    }

    const companies: TokenUsageCompanyRow[] = []
    for (const [companyId, departments] of departmentsByCompany) {
      const promptTokens = departments.reduce((sum, row) => sum + row.promptTokens, 0)
      const completionTokens = departments.reduce((sum, row) => sum + row.completionTokens, 0)
      const companyTotal = departments.reduce((sum, row) => sum + row.totalTokens, 0)
      const requestCount = departments.reduce((sum, row) => sum + row.requestCount, 0)
      const companyName = snapshot.companyNames.get(companyId)
        ?? departments.find(row => row.companyNameSnapshot !== '')?.companyNameSnapshot
        ?? companyId
      const departmentRows: TokenUsageDepartmentRow[] = departments.map(row => ({
        departmentId: row.departmentId,
        departmentName: row.departmentId === ''
          ? '直属 / 未分配部门'
          : snapshot.departmentNames.get(row.departmentId)
            ?? (row.departmentNameSnapshot !== '' ? row.departmentNameSnapshot : row.departmentId),
        promptTokens: row.promptTokens,
        completionTokens: row.completionTokens,
        totalTokens: row.totalTokens,
        requestCount: row.requestCount,
        sharePercentWithinCompany: roundPercent(row.totalTokens, companyTotal),
        activeUserCount: row.activeUserCount,
      })).sort((one, two) => two.totalTokens - one.totalTokens || one.departmentName.localeCompare(two.departmentName, 'zh-Hans-CN'))
      companies.push({
        companyId,
        companyName,
        promptTokens,
        completionTokens,
        totalTokens: companyTotal,
        requestCount,
        sharePercent: roundPercent(companyTotal, totalTokens),
        activeUserCount: companyActive.get(companyId) ?? 0,
        departments: departmentRows,
      })
    }
    companies.sort((one, two) => two.totalTokens - one.totalTokens || one.companyName.localeCompare(two.companyName, 'zh-Hans-CN'))

    const models: TokenUsageModelRow[] = snapshot.models.map((row) => {
      const currentName = configuredModels.get(row.modelId) ?? ''
      const displayName = currentName.trim() !== ''
        ? currentName
        : row.displayNameSnapshot !== ''
          ? row.displayNameSnapshot
          : row.modelId
      return {
        modelId: row.modelId,
        displayName,
        promptTokens: row.promptTokens,
        completionTokens: row.completionTokens,
        totalTokens: row.totalTokens,
        requestCount: row.requestCount,
        exactRequestCount: row.exactRequestCount,
        estimatedRequestCount: row.estimatedRequestCount,
        sharePercent: roundPercent(row.totalTokens, totalTokens),
      }
    }).sort((one, two) => two.totalTokens - one.totalTokens || one.modelId.localeCompare(two.modelId))

    const dailyByKey = new Map(snapshot.daily.map(point => [point.dayKey, point]))
    const fillStart = range.startDate ?? snapshot.daySpan.startDay
    const fillEnd = range.endDate ?? snapshot.daySpan.endDay
    const dailyTrend: TokenUsageDailyPoint[] = fillStart !== undefined && fillEnd !== undefined
      ? dayKeyRange(fillStart, fillEnd).map(dayKey => dailyByKey.get(dayKey) ?? {
        dayKey, promptTokens: 0, completionTokens: 0, totalTokens: 0, requestCount: 0,
      })
      : snapshot.daily.map(point => ({ ...point }))

    const availableMap = new Map<string, string>()
    for (const model of snapshot.configuredModels) {
      availableMap.set(model.modelId, model.displayName.trim() !== '' ? model.displayName : model.modelId)
    }
    for (const model of models) {
      if (!availableMap.has(model.modelId)) availableMap.set(model.modelId, model.displayName)
    }
    const availableModels = [...availableMap].map(([modelId, displayName]) => ({ modelId, displayName }))
      .sort((one, two) => one.modelId.localeCompare(two.modelId))

    return {
      kind: 'success',
      report: {
        summary: snapshot.summary,
        companies,
        models,
        dailyTrend,
        availableModels,
      },
    }
  }

  /**
   * Produce a UTF-8 BOM CSV with formula-safe cells for one filtered period.
   * @param query - Range, date, model, and company filters.
   * @returns The CSV text and attachment filename, or a validation failure.
   */
  exportCsv(query: TokenUsageQuery): TokenUsageCsvResult {
    const range = resolveRange(this.now(), query)
    if ('invalid' in range) return { kind: 'invalid_request', field: range.invalid }
    const filter = buildFilter(range, query)
    const snapshot = readTokenUsageSnapshot(this.db, filter)
    const rows = listTokenUsageCsvAggregates(this.db, filter)
    const configuredModels = new Map(snapshot.configuredModels.map(row => [row.modelId, row.displayName]))
    const periodStart = range.startDate ?? snapshot.daySpan.startDay
    const periodEnd = range.endDate ?? snapshot.daySpan.endDay
    const periodLabel = periodStart !== undefined && periodEnd !== undefined ? `${periodStart} ~ ${periodEnd}` : '全部'
    const lines: string[][] = [CSV_HEADERS]
    for (const row of rows) {
      const companyName = snapshot.companyNames.get(row.companyId)
        ?? (row.companyNameSnapshot !== '' ? row.companyNameSnapshot : row.companyId)
      const departmentName = row.departmentId === ''
        ? '直属 / 未分配部门'
        : snapshot.departmentNames.get(row.departmentId)
          ?? (row.departmentNameSnapshot !== '' ? row.departmentNameSnapshot : row.departmentId)
      const currentModelName = configuredModels.get(row.modelId) ?? ''
      const displayName = currentModelName.trim() !== ''
        ? currentModelName
        : row.modelDisplayNameSnapshot !== ''
          ? row.modelDisplayNameSnapshot
          : ''
      const modelCell = displayName !== '' && displayName !== row.modelId ? `${displayName} (${row.modelId})` : row.modelId
      lines.push([
        periodLabel, companyName, departmentName, modelCell,
        String(row.requestCount), String(row.exactRequestCount), String(row.estimatedRequestCount),
        String(row.promptTokens), String(row.completionTokens), String(row.totalTokens),
      ])
    }
    const csv = '\uFEFF' + lines.map(line => line.map(csvCell).join(',')).join('\r\n') + '\r\n'
    return {
      kind: 'success',
      csv,
      filename: `token-usage-${formatShanghaiDayKey(this.now())}.csv`,
    }
  }
}
