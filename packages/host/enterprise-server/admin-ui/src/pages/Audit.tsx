import { useState, type ReactNode } from 'react'
import { Button, Input, Segmented, Select, Table, Tag } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import { api, type AuditLog } from '../api.ts'
import { ACTION_OPTIONS, actionLabel, errorLabel, summaryText, targetText } from '../audit-labels.ts'
import { LoadError, Mono, PageHead, Panel, useLoad } from '../components.tsx'
import { formatTime } from '../format.ts'

interface AuditPageData {
  items: AuditLog[]
  total: number
}

interface Filters {
  action: string
  result: '' | 'ok' | 'rejected'
  adminUsername: string
  keyword: string
}

const NO_FILTERS: Filters = { action: '', result: '', adminUsername: '', keyword: '' }

export function AuditPage(): ReactNode {
  const [filters, setFilters] = useState(NO_FILTERS)
  const [page, setPage] = useState({ current: 1, pageSize: 20 })
  const [generation, setGeneration] = useState(0)
  const params = new URLSearchParams({ page: String(page.current), pageSize: String(page.pageSize) })
  for (const [name, value] of Object.entries(filters)) {
    if (value !== '') params.set(name, value as string)
  }
  const query = params.toString()
  const logs = useLoad(signal => api<AuditPageData>('/audit-logs?' + query, { signal }), query)

  const filter = (patch: Partial<Filters>): void => {
    setFilters(previous => ({ ...previous, ...patch }))
    setPage(previous => ({ ...previous, current: 1 }))
  }

  return (
    <div className="page">
      <PageHead title="审计日志" note="管理后台的全部写操作记录。" />
      <LoadError loaded={logs} />
      <Panel
        flush title="操作记录" extra={<Button icon={<ReloadOutlined />} aria-label="刷新" onClick={logs.reload} />}
        filters={(
          // The search boxes hold uncommitted text, so a reset remounts them.
          <div className="filter-fields" key={generation}>
            <Segmented<Filters['result']>
              value={filters.result} onChange={(result) => { filter({ result }) }}
              options={[{ value: '', label: '全部' }, { value: 'ok', label: '成功' }, { value: 'rejected', label: '未成功' }]}
            />
            <Select
              allowClear showSearch optionFilterProp="label" placeholder="操作类型" style={{ width: 190 }} options={ACTION_OPTIONS}
              value={filters.action === '' ? undefined : filters.action} onChange={(action?: string) => { filter({ action: action ?? '' }) }}
            />
            <Input.Search
              allowClear placeholder="操作人账号名" style={{ width: 190 }}
              onSearch={(text) => { filter({ adminUsername: text.trim() }) }}
            />
            <Input.Search
              allowClear placeholder="搜索对象、摘要或操作" style={{ width: 220 }}
              onSearch={(text) => { filter({ keyword: text.trim() }) }}
            />
            <Button type="text" onClick={() => { filter(NO_FILTERS); setGeneration(value => value + 1) }}>重置</Button>
          </div>
        )}
      >
        <Table<AuditLog>
          rowKey="id" dataSource={logs.data?.items ?? []} loading={logs.loading} scroll={{ x: 980 }}
          pagination={{
            ...page, total: logs.data?.total ?? 0, showSizeChanger: true, pageSizeOptions: [20, 50, 100], showTotal: total => `共 ${String(total)} 条`,
            onChange: (current, pageSize) => { setPage({ current, pageSize }) },
          }}
          columns={[
            { title: '时间', width: 178, render: (_, log) => <Mono>{formatTime(log.timestamp, true)}</Mono> },
            { title: '操作人', width: 130, render: (_, log) => log.adminUsername === '' ? '—' : <Mono>{log.adminUsername}</Mono> },
            { title: '操作', width: 170, render: (_, log) => <span title={log.action}>{actionLabel(log.action)}</span> },
            { title: '对象', ellipsis: true, render: (_, log) => <span className="mono" title={log.targetId ?? ''}>{targetText(log.targetId)}</span> },
            { title: '摘要', ellipsis: true, render: (_, log) => summaryText(log.summary) },
            {
              title: '结果', width: 170, render: (_, log) => log.result === 'ok'
                ? <Tag color="success">成功</Tag>
                : <Tag color="error" title={log.errorCode ?? ''}>未成功{log.errorCode === null ? '' : '：' + errorLabel(log.errorCode)}</Tag>,
            },
          ]}
        />
      </Panel>
    </div>
  )
}
