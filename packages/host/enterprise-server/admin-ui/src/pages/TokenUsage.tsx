import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { App as AntApp, Button, Segmented, Select, Table, Tag } from 'antd'
import { DownloadOutlined, ReloadOutlined } from '@ant-design/icons'
import {
  downloadTokenUsageCsv, errorText, getTokenUsage,
  type TokenUsageCompany, type TokenUsageDepartment, type TokenUsageFilter, type TokenUsageModel,
  type TokenUsageRange, type TokenUsageReport,
} from '../api.ts'
import { LoadError, Mono, PageHead, Panel, useLoad } from '../components.tsx'

const RANGE_OPTIONS: { value: TokenUsageRange; label: string }[] = [
  { value: 'today', label: '今日' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: 'all', label: '全部' },
  { value: 'custom', label: '自定义日期区间' },
]

interface CompanyTableRow extends TokenUsageCompany {
  key: string
  rowType: 'company'
  children: DepartmentTableRow[]
}

interface DepartmentTableRow extends TokenUsageDepartment {
  key: string
  rowType: 'department'
}

type UsageTableRow = CompanyTableRow | DepartmentTableRow

function formatNumber(value: number): string {
  return value.toLocaleString('zh-CN')
}

function formatPercent(value: number): string {
  return String(Number(value.toFixed(2))) + '%'
}

function todayShanghai(): string {
  const shifted = new Date(Date.now() + 8 * 60 * 60 * 1000)
  return shifted.toISOString().slice(0, 10)
}

function companyKey(companyId: string): string {
  return 'company:' + companyId
}

function departmentKey(companyId: string, departmentId: string): string {
  return 'department:' + companyId + ':' + departmentId
}

function buildFilter(
  range: TokenUsageRange, startDate: string, endDate: string, modelId: string | undefined,
): TokenUsageFilter {
  const filter: TokenUsageFilter = { range }
  if (range === 'custom') {
    filter.startDate = startDate
    filter.endDate = endDate
  }
  if (modelId !== undefined && modelId !== '') filter.modelId = modelId
  return filter
}

function UsageBar({
  promptTokens, completionTokens, totalTokens, percent,
}: {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  percent: number
}): ReactNode {
  const width = totalTokens > 0 ? Math.min(100, Math.max(2, percent)) : 0
  const promptWidth = totalTokens > 0 ? (promptTokens / totalTokens) * 100 : 0
  const completionWidth = totalTokens > 0 ? (completionTokens / totalTokens) * 100 : 0
  return (
    <div className="token-usage-bar" title={`占比 ${formatPercent(percent)} · 输入 ${formatNumber(promptTokens)} / 输出 ${formatNumber(completionTokens)}`}>
      <div className="token-usage-bar-track">
        <div className="token-usage-bar-fill" style={{ width: String(width) + '%' }}>
          <span className="token-usage-bar-prompt" style={{ width: String(promptWidth) + '%' }} />
          <span className="token-usage-bar-completion" style={{ width: String(completionWidth) + '%' }} />
        </div>
      </div>
      <span className="token-usage-bar-label">{formatPercent(percent)}</span>
    </div>
  )
}

function MetricCard({ label, value, hint }: { label: string; value: ReactNode; hint: ReactNode }): ReactNode {
  return (
    <div className="token-metric">
      <span className="token-metric-label">{label}</span>
      <strong className="token-metric-value">{value}</strong>
      <div className="token-metric-hint">{hint}</div>
    </div>
  )
}

function TokenUsageContent({
  data, expandedKeys, setExpandedKeys,
}: {
  data: TokenUsageReport | undefined
  expandedKeys: string[]
  setExpandedKeys: (keys: string[]) => void
}): ReactNode {
  const summary = data?.summary
  const totalTokens = summary?.totalTokens ?? 0
  const promptRatio = totalTokens > 0 ? ((summary?.promptTokens ?? 0) / totalTokens) * 100 : 0
  const completionRatio = totalTokens > 0 ? ((summary?.completionTokens ?? 0) / totalTokens) * 100 : 0

  const rows: CompanyTableRow[] = useMemo(() => (data?.companies ?? []).map(company => ({
    ...company,
    key: companyKey(company.companyId),
    rowType: 'company' as const,
    children: company.departments.map(department => ({
      ...department,
      key: departmentKey(company.companyId, department.departmentId),
      rowType: 'department' as const,
    })),
  })), [data])

  const dailyTrend = data?.dailyTrend ?? []
  const maxDailyTokens = dailyTrend.reduce((max, point) => Math.max(max, point.totalTokens), 0)
  const labelStep = Math.max(1, Math.ceil(dailyTrend.length / 10))

  const expandAll = (): void => {
    setExpandedKeys(rows.map(row => row.key))
  }
  const collapseAll = (): void => {
    setExpandedKeys([])
  }

  return (
    <>
      <div className="token-metrics">
        <MetricCard
          label="总 Token 消耗" value={formatNumber(totalTokens)}
          hint={`输入 ${formatNumber(summary?.promptTokens ?? 0)}（${formatPercent(promptRatio)}） · 输出 ${formatNumber(summary?.completionTokens ?? 0)}（${formatPercent(completionRatio)}）`}
        />
        <MetricCard
          label="输入 Token（Prompt）" value={formatNumber(summary?.promptTokens ?? 0)}
          hint={`占总量 ${formatPercent(promptRatio)} · 覆盖 ${formatNumber(summary?.activeUserCount ?? 0)} 名活跃用户`}
        />
        <MetricCard
          label="输出 Token（Completion）" value={formatNumber(summary?.completionTokens ?? 0)}
          hint={`占总量 ${formatPercent(completionRatio)} · 活跃单位 ${formatNumber(summary?.activeCompanyCount ?? 0)} 个`}
        />
        <MetricCard
          label="总推理调用次数" value={formatNumber(summary?.requestCount ?? 0)}
          hint={(
            <div className="token-metric-tags">
              <Tag color="success">精确采集 {formatNumber(summary?.exactRequestCount ?? 0)}</Tag>
              <Tag color="warning">估算兜底 {formatNumber(summary?.estimatedRequestCount ?? 0)}</Tag>
            </div>
          )}
        />
      </div>

      <Panel
        flush title="各单位 / 各部门 Token 使用量排行"
        extra={(
          <div className="token-table-actions">
            <span className="muted">
              {formatNumber(summary?.activeCompanyCount ?? 0)} 家单位 · {formatNumber(summary?.activeDepartmentCount ?? 0)} 个部门
            </span>
            <Button size="small" onClick={expandAll}>展开全部单位部门</Button>
            <Button size="small" onClick={collapseAll}>折叠全部</Button>
          </div>
        )}
      >
        <Table<UsageTableRow>
          rowKey="key" dataSource={rows} pagination={false} scroll={{ x: 1120 }}
          locale={{ emptyText: '所选时间范围内暂无 Token 使用记录' }}
          expandable={{
            expandedRowKeys: expandedKeys,
            onExpandedRowsChange: (keys) => { setExpandedKeys(keys.map(key => String(key))) },
            rowExpandable: record => record.rowType === 'company',
          }}
          columns={[
            {
              title: '单位 / 部门', width: 300, fixed: 'left',
              render: (_, record) => record.rowType === 'company'
                ? (
                  <div className="token-entity token-entity-company">
                    <Tag color="blue">单位</Tag>
                    <strong>{record.companyName}</strong>
                    <span className="muted">{formatNumber(record.departments.length)} 个部门 · {formatNumber(record.activeUserCount)} 活跃</span>
                  </div>
                )
                : (
                  <div className="token-entity token-entity-department">
                    <span className="token-entity-name">{record.departmentName}</span>
                    <span className="muted">{formatNumber(record.activeUserCount)} 活跃</span>
                  </div>
                ),
            },
            {
              title: '输入 Token', width: 140, align: 'right',
              render: (_, record) => <span className="token-number">{formatNumber(record.promptTokens)}</span>,
            },
            {
              title: '输出 Token', width: 140, align: 'right',
              render: (_, record) => <span className="token-number">{formatNumber(record.completionTokens)}</span>,
            },
            {
              title: '总 Token', width: 150, align: 'right',
              render: (_, record) => <strong className="token-number">{formatNumber(record.totalTokens)}</strong>,
            },
            {
              title: '调用次数', width: 110, align: 'right',
              render: (_, record) => formatNumber(record.requestCount),
            },
            {
              title: '活跃人数', width: 100, align: 'right',
              render: (_, record) => formatNumber(record.activeUserCount),
            },
            {
              title: '用量占比（输入 / 输出）', width: 230,
              render: (_, record) => (
                <UsageBar
                  promptTokens={record.promptTokens} completionTokens={record.completionTokens}
                  totalTokens={record.totalTokens}
                  percent={record.rowType === 'company' ? record.sharePercent : record.sharePercentWithinCompany}
                />
              ),
            },
          ]}
        />
      </Panel>

      <div className="token-lower-grid">
        <Panel
          title="每日 Token 消耗趋势"
          extra={(
            <div className="token-legend">
              <span><i className="is-prompt" />输入</span>
              <span><i className="is-completion" />输出</span>
            </div>
          )}
        >
          {dailyTrend.length === 0
            ? <p className="muted token-empty">所选时间范围内暂无每日趋势数据</p>
            : (
              <div className="token-chart" role="img" aria-label="每日 Token 消耗趋势柱状图">
                {dailyTrend.map((point, index) => {
                  const height = maxDailyTokens > 0 && point.totalTokens > 0
                    ? Math.max(3, (point.totalTokens / maxDailyTokens) * 100)
                    : 0
                  const showLabel = index % labelStep === 0 || index === dailyTrend.length - 1
                  return (
                    <div
                      key={point.dayKey} className="token-chart-col"
                      title={`${point.dayKey}：总 ${formatNumber(point.totalTokens)}（输入 ${formatNumber(point.promptTokens)} / 输出 ${formatNumber(point.completionTokens)}），${formatNumber(point.requestCount)} 次调用`}
                    >
                      <div className="token-chart-track">
                        <div className="token-chart-bar" style={{ height: String(height) + '%' }}>
                          {point.totalTokens > 0 && (
                            <>
                              <span
                                className="token-chart-segment is-prompt"
                                style={{ height: String((point.promptTokens / point.totalTokens) * 100) + '%' }}
                              />
                              <span
                                className="token-chart-segment is-completion"
                                style={{ height: String((point.completionTokens / point.totalTokens) * 100) + '%' }}
                              />
                            </>
                          )}
                        </div>
                      </div>
                      <span className="token-chart-label">{showLabel ? point.dayKey.slice(5) : ''}</span>
                    </div>
                  )
                })}
              </div>
            )}
        </Panel>

        <Panel flush title="各模型消耗分布">
          <Table<TokenUsageModel>
            rowKey="modelId" dataSource={data?.models ?? []} pagination={false} scroll={{ x: 760 }}
            locale={{ emptyText: '所选时间范围内暂无模型消耗记录' }}
            columns={[
              {
                title: '排名', width: 64, align: 'center',
                render: (_, __, index) => <span className="token-rank">#{String(index + 1)}</span>,
              },
              {
                title: '模型', width: 190,
                render: (_, model) => (
                  <div className="token-model-cell">
                    <strong>{model.displayName}</strong>
                    {model.displayName !== model.modelId && <small><Mono>{model.modelId}</Mono></small>}
                  </div>
                ),
              },
              {
                title: '输入 Token', width: 120, align: 'right',
                render: (_, model) => <span className="token-number">{formatNumber(model.promptTokens)}</span>,
              },
              {
                title: '输出 Token', width: 120, align: 'right',
                render: (_, model) => <span className="token-number">{formatNumber(model.completionTokens)}</span>,
              },
              {
                title: '总 Token', width: 130, align: 'right',
                render: (_, model) => <strong className="token-number">{formatNumber(model.totalTokens)}</strong>,
              },
              {
                title: '调用次数', width: 100, align: 'right',
                render: (_, model) => formatNumber(model.requestCount),
              },
              {
                title: '采集方式', width: 120,
                render: (_, model) => (
                  <div className="token-method-tags">
                    <Tag color="success">精确 {formatNumber(model.exactRequestCount)}</Tag>
                    <Tag color="warning">估算 {formatNumber(model.estimatedRequestCount)}</Tag>
                  </div>
                ),
              },
              {
                title: '占比', width: 170,
                render: (_, model) => (
                  <UsageBar
                    promptTokens={model.promptTokens} completionTokens={model.completionTokens}
                    totalTokens={model.totalTokens} percent={model.sharePercent}
                  />
                ),
              },
            ]}
          />
        </Panel>
      </div>
    </>
  )
}

export function TokenUsagePage(): ReactNode {
  const { message } = AntApp.useApp()
  const [range, setRange] = useState<TokenUsageRange>('7d')
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')
  const [modelId, setModelId] = useState<string | undefined>()
  const [expandedKeys, setExpandedKeys] = useState<string[]>([])
  const [exporting, setExporting] = useState(false)

  const filter = buildFilter(range, startDate, endDate, modelId)
  const queryKey = JSON.stringify(filter)
  const loaded = useLoad(signal => getTokenUsage(filter, signal), queryKey)
  const data = loaded.data

  useEffect(() => {
    if (data === undefined) return
    setExpandedKeys(data.companies.slice(0, 3).map(company => companyKey(company.companyId)))
  }, [data])

  const modelOptions = (data?.availableModels ?? []).map(model => ({
    value: model.modelId,
    label: model.displayName !== '' && model.displayName !== model.modelId
      ? `${model.displayName} (${model.modelId})`
      : model.modelId,
  }))

  const changeRange = (next: TokenUsageRange): void => {
    setRange(next)
    if (next === 'custom' && (startDate === '' || endDate === '')) {
      const today = todayShanghai()
      setStartDate(today)
      setEndDate(today)
    }
  }

  const exportCsv = async (): Promise<void> => {
    setExporting(true)
    try {
      const name = await downloadTokenUsageCsv(filter)
      void message.success(`已导出 ${name}`)
    } catch (error) {
      void message.error(errorText(error))
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="page page-wide">
      <PageHead
        title="Token 用量看板"
        note="按东八区（UTC+8）自然日汇总各单位、各部门与各模型的输入、输出 Token 及调用次数，支持按模型筛选与导出 CSV 统计表。"
      />

      <div className="token-toolbar">
        <div className="token-toolbar-group">
          <Segmented<TokenUsageRange>
            value={range} onChange={changeRange} aria-label="时间维度筛选"
            options={RANGE_OPTIONS}
          />
          {range === 'custom' && (
            <div className="token-date-range">
              <label>
                <span>开始日期</span>
                <input
                  type="date" value={startDate} aria-label="开始日期"
                  onChange={(event) => { setStartDate(event.target.value) }}
                />
              </label>
              <label>
                <span>结束日期</span>
                <input
                  type="date" value={endDate} aria-label="结束日期"
                  onChange={(event) => { setEndDate(event.target.value) }}
                />
              </label>
            </div>
          )}
        </div>
        <div className="token-toolbar-group">
          <Select<string>
            allowClear showSearch optionFilterProp="label" value={modelId} placeholder="全部模型"
            aria-label="模型筛选" style={{ minWidth: 220 }}
            options={modelOptions}
            onChange={(value) => { setModelId(value) }}
          />
          <Button icon={<ReloadOutlined />} onClick={loaded.reload}>刷新</Button>
          <Button type="primary" icon={<DownloadOutlined />} loading={exporting} onClick={() => { void exportCsv() }}>
            导出统计表 (CSV)
          </Button>
        </div>
      </div>

      <LoadError loaded={loaded} />
      {data === undefined && loaded.loading
        ? <Panel><p className="muted">正在加载 Token 用量数据…</p></Panel>
        : (
          <TokenUsageContent
            data={data} expandedKeys={expandedKeys} setExpandedKeys={setExpandedKeys}
          />
        )}
    </div>
  )
}
