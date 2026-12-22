import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { App as AntApp, Button, Input, Modal, Segmented, Space, Switch, Table, Tag, Tooltip } from 'antd'
import { PlusOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import {
  api, errorText, type Model, type ModelProbeInput, type ModelUpdateInput, type ProbeOutcome, type RuntimeSettings, type Visibility,
} from '../api.ts'
import { LoadError, Mono, PageHead, Panel, runBatch, StatStrip, useLoad } from '../components.tsx'
import { formatTime, formatTokens, gatewayOf } from '../format.ts'
import { ModelDrawer } from './ModelDrawer.tsx'
import { RotateKeyModal, type RotateTarget } from './RotateKey.tsx'

type StatusFilter = 'all' | Model['status']
type VisibilityFilter = 'any' | Visibility

function modelPath(id: string, action = ''): string {
  return `/models/${encodeURIComponent(id)}${action}`
}

/** Visibility cell: every company, or the explicit companies listed by name on hover. */
function VisibilityCell({ model }: { model: Model }): ReactNode {
  if (model.visibility === 'all') return <Tag>全部单位</Tag>
  const names = model.grantedCompanies.map(company => company.name)
  return (
    <Tooltip title={names.length === 0 ? '尚未指定任何单位' : names.join('、')}>
      <Tag color="gold">指定单位（{model.grants.length} 个）</Tag>
    </Tooltip>
  )
}

export function ModelsPage(): ReactNode {
  const { message, modal, notification } = AntApp.useApp()
  const query = useMemo(() => new URLSearchParams(location.search), [])
  const models = useLoad(signal => api<Model[]>('/models', { signal }))
  const settings = useLoad(signal => api<RuntimeSettings>('/settings', { signal }))
  const [providerOverride, setProviderOverride] = useState<string>()
  const [providerEditing, setProviderEditing] = useState(false)
  const [providerDraft, setProviderDraft] = useState('')
  const [providerError, setProviderError] = useState<string>()
  const [providerBusy, setProviderBusy] = useState(false)
  const providerName = providerOverride ?? settings.data?.providerDisplayName ?? '机载'
  const initial = query.get('status')
  const [status, setStatus] = useState<StatusFilter>(initial === 'online' || initial === 'offline' ? initial : 'all')
  const [visibility, setVisibility] = useState<VisibilityFilter>('any')
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [editing, setEditing] = useState<Model | 'new' | undefined>(query.get('create') === '1' ? 'new' : undefined)
  const [pendingEdit, setPendingEdit] = useState(query.get('edit') ?? undefined)
  const [rotating, setRotating] = useState<RotateTarget>()
  const [busy, setBusy] = useState<string>()
  const [probes, setProbes] = useState<Record<string, ProbeOutcome>>({})

  // Deep link from the company view's “去调整范围” opens the model once the list loads.
  useEffect(() => {
    if (pendingEdit === undefined || models.data === undefined) return
    const target = models.data.find(model => model.id === pendingEdit)
    if (target !== undefined) setEditing(target)
    setPendingEdit(undefined)
  }, [pendingEdit, models.data])

  const all = models.data ?? []
  const text = search.trim().toLowerCase()
  const rows = all.filter(model => (status === 'all' || model.status === status)
    && (visibility === 'any' || model.visibility === visibility)
    && (text === '' || [model.id, model.displayName ?? '', model.description, model.upstreamBaseUrl, model.upstreamModel].some(value => value.toLowerCase().includes(text))))
  const picked = all.filter(model => selected.includes(model.id))
  const online = all.filter(model => model.status === 'online').length
  const restricted = all.filter(model => model.visibility !== 'all').length

  const probe = async (model: Model): Promise<ProbeOutcome> => {
    // An empty body probes the stored URL and key, so the cross-origin key guard never applies here.
    const body: ModelProbeInput = {}
    const outcome = await api<ProbeOutcome>(modelPath(model.id, '/probe'), { method: 'POST', body })
    setProbes(previous => ({ ...previous, [model.id]: outcome }))
    return outcome
  }

  const probeOne = async (model: Model): Promise<void> => {
    setBusy('probe:' + model.id)
    try {
      const outcome = await probe(model)
      const status = outcome.ok
        ? outcome.supportsImage === true
          ? '连通正常 · 多模态：文本、图片'
          : outcome.supportsImage === false
            ? '连通正常 · 纯文本：文本'
            : '连通正常'
        : '连通失败'
      notification[outcome.ok ? 'success' : 'error']({
        message: `${model.id}：${status}`,
        description: `${outcome.detail}，耗时 ${String(outcome.latencyMs)} ms`,
      })
      if (outcome.ok) models.reload()
    } catch (error) {
      void message.error(errorText(error))
    } finally {
      setBusy(undefined)
    }
  }

  const probeMany = async (targets: Model[]): Promise<void> => {
    setBusy('batch')
    let failed = 0
    const result = await runBatch(targets, async (model) => {
      if (!(await probe(model)).ok) failed += 1
    })
    setBusy(undefined)
    models.reload()
    failed += result.failures.length
    if (failed === 0) void message.success(`${String(targets.length)} 个模型全部连通`)
    else void message.warning(`${String(targets.length)} 个模型中有 ${String(failed)} 个未连通`)
  }

  const setModelStatus = (model: Model, next: Model['status']): Promise<unknown> => {
    const body: ModelUpdateInput = { status: next }
    return api(modelPath(model.id), { method: 'PATCH', body })
  }

  const toggle = (model: Model): void => {
    const next = model.status === 'online' ? 'offline' : 'online'
    const apply = async (): Promise<void> => {
      setBusy('status:' + model.id)
      try {
        await setModelStatus(model, next)
        void message.success(`${model.id} 已${next === 'online' ? '上线' : '下线'}，客户端将在下次同步时更新`)
      } catch (error) {
        void message.error(errorText(error))
      } finally {
        setBusy(undefined)
        models.reload()
      }
    }
    if (next === 'online') {
      void apply()
      return
    }
    modal.confirm({ title: `下线模型 ${model.id}？`, content: '下线后，用户将无法继续使用该模型。', okText: '下线', okButtonProps: { danger: true }, onOk: apply })
  }

  const batchStatus = (next: Model['status']): void => {
    const label = next === 'online' ? '上线' : '下线'
    const targets = picked.filter(model => model.status !== next)
    if (targets.length === 0) {
      void message.info(`所选模型均已${label}`)
      return
    }
    modal.confirm({
      title: `${label} ${String(targets.length)} 个模型？`, okText: label, okButtonProps: { danger: next === 'offline' },
      onOk: async () => {
        const result = await runBatch(targets, model => setModelStatus(model, next))
        models.reload()
        setSelected(result.failures.map(failure => failure.row.id))
        if (result.failures.length === 0) void message.success(`已${label} ${String(result.done)} 个模型`)
        else void message.error(`${String(result.failures.length)} 个模型未能${label}：${result.failures[0]?.message ?? ''}`)
      },
    })
  }

  const openProviderEditor = (): void => {
    setProviderDraft(providerName)
    setProviderError(undefined)
    setProviderEditing(true)
  }

  const saveProviderName = async (): Promise<void> => {
    const trimmed = providerDraft.trim()
    if (trimmed.length === 0) {
      setProviderError('请输入客户端供应商显示名称')
      return
    }
    if (trimmed.length > 40) {
      setProviderError('名称长度不能超过 40 个字符')
      return
    }
    setProviderBusy(true)
    setProviderError(undefined)
    try {
      const next = await api<RuntimeSettings>('/settings', { method: 'PATCH', body: { providerDisplayName: trimmed } })
      setProviderOverride(next.providerDisplayName)
      setProviderEditing(false)
      void message.success('客户端供应商名称已保存并生效')
    } catch (error) {
      setProviderError(errorText(error))
    } finally {
      setProviderBusy(false)
    }
  }

  const remove = (model: Model): void => {
    modal.confirm({
      title: `删除模型 ${model.id}？`, content: '模型配置、上游 Key 与授权关系将一并删除，无法恢复。', okText: '删除', okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await api(modelPath(model.id), { method: 'DELETE' })
          void message.success(`已删除 ${model.id}`)
          setSelected(previous => previous.filter(id => id !== model.id))
        } catch (error) {
          void message.error(errorText(error))
        }
        models.reload()
      },
    })
  }

  return (
    <div className="page page-wide">
      <PageHead
        title="模型目录"
        actions={<Button type="primary" icon={<PlusOutlined />} onClick={() => { setEditing('new') }}>新建模型</Button>}
      />
      <LoadError loaded={models} />
      <div className="provider-bar" role="group" aria-label="客户端供应商名称">
        <span className="provider-bar-label">客户端供应商名称：</span>
        <strong>{providerName}</strong>
        <Button size="small" onClick={openProviderEditor}>修改名称</Button>
      </div>
      <StatStrip
        stats={[
          { label: '全部模型', value: all.length, badge: '已接入', active: status === 'all', onClick: () => { setStatus('all'); setSearch('') } },
          { label: '在线模型', value: online, badge: online === 0 ? '无可用模型' : '可用', tone: online === 0 ? 'error' : 'success', active: status === 'online', onClick: () => { setStatus('online'); setSearch('') } },
          { label: '离线模型', value: all.length - online, badge: all.length === online ? '正常' : '需处理', tone: all.length === online ? 'success' : 'warning', active: status === 'offline', onClick: () => { setStatus('offline'); setSearch('') } },
          { label: '上游网关', value: new Set(all.map(model => gatewayOf(model.upstreamBaseUrl))).size, badge: `指定单位可用 ${String(restricted)} 个`, onClick: () => { setStatus('all'); setSearch('') } },
        ]}
      />
      <Panel
        flush title="模型列表" extra={<Button icon={<ReloadOutlined />} aria-label="刷新" onClick={models.reload} />}
        batch={picked.length > 0 && (
          <>
            <span>已选 {picked.length} 项</span>
            <Space>
              <Button size="small" loading={busy === 'batch'} onClick={() => { void probeMany(picked) }}>测试连通</Button>
              <Button size="small" onClick={() => { batchStatus('online') }}>批量上线</Button>
              <Button size="small" danger onClick={() => { batchStatus('offline') }}>批量下线</Button>
              <Button size="small" onClick={() => { setRotating({ kind: 'models', models: picked }) }}>更换上游 Key</Button>
              <Button size="small" type="text" onClick={() => { setSelected([]) }}>取消选择</Button>
            </Space>
          </>
        )}
        filters={(
          <>
            <Space wrap>
              <Segmented
                value={status} onChange={setStatus}
                options={[{ value: 'all', label: '全部' }, { value: 'online', label: '在线' }, { value: 'offline', label: '离线' }]}
              />
              <Segmented<VisibilityFilter>
                value={visibility} onChange={setVisibility} aria-label="可见范围筛选"
                options={[{ value: 'any', label: '全部' }, { value: 'all', label: '全部单位可用' }, { value: 'companies', label: '指定单位可用' }]}
              />
            </Space>
            <Input
              allowClear prefix={<SearchOutlined />} placeholder="搜索模型 ID、名称或网关" value={search}
              onChange={(event) => { setSearch(event.target.value) }} style={{ width: 260 }}
            />
          </>
        )}
      >
        <Table<Model>
          rowKey="id" dataSource={rows} loading={models.loading && models.data === undefined} scroll={{ x: 1582 }}
          rowSelection={{ columnWidth: 64, selectedRowKeys: selected, onChange: (keys) => { setSelected(keys.map(String)) } }}
          pagination={{ defaultPageSize: 20, hideOnSinglePage: true, showTotal: total => `共 ${String(total)} 个模型` }}
          columns={[
            {
              title: '模型', width: 220, render: (_, model) => (
                <div className="stacked">
                  <button type="button" className="cell-link mono" onClick={() => { setEditing(model) }}>{model.id}</button>
                  {model.displayName !== null && <small>{model.displayName}</small>}
                </div>
              ),
            },
            {
              title: '输入模态', width: 108, render: (_, model) => (
                <Tag color={model.capabilities.image ? 'blue' : 'default'}>
                  {model.capabilities.image ? '文本、图片' : '文本'}
                </Tag>
              ),
            },
            {
              title: '模型描述', width: 190, ellipsis: true, render: (_, model) => (
                <Tooltip title={model.description === '' ? '暂无描述' : model.description}>
                  <span>{model.description === '' ? '—' : model.description}</span>
                </Tooltip>
              ),
            },
            { title: '上游', width: 200, ellipsis: true, render: (_, model) => <div className="stacked" title={model.upstreamBaseUrl}><Mono>{model.upstreamBaseUrl.replace(/^https?:\/\//u, '')}</Mono><small className="mono">{model.upstreamModel}</small></div> },
            {
              title: '能力', width: 186, render: (_, model) => (
                <Space size={4}>
                  {model.capabilities.tools && <Tag color="blue">Tools</Tag>}
                  {model.capabilities.image && <Tag color="green">Image</Tag>}
                  {model.capabilities.reasoning && <Tag color="purple">Reasoning</Tag>}
                  {!Object.values(model.capabilities).some(Boolean) && '—'}
                </Space>
              ),
            },
            {
              title: <Tooltip title="上下文长度 / 最大输出长度">上下文 / 输出</Tooltip>, width: 112,
              render: (_, model) => (
                <span title={`上下文 ${String(model.contextLength)}，最大输出 ${model.maxOutputTokens === null ? '未设置' : String(model.maxOutputTokens)}`}>
                  {formatTokens(model.contextLength)} / {model.maxOutputTokens === null ? '—' : formatTokens(model.maxOutputTokens)}
                </span>
              ),
            },
            { title: '可见范围', width: 132, render: (_, model) => <VisibilityCell model={model} /> },
            {
              title: '在线', width: 108, render: (_, model) => {
                const outcome = probes[model.id]
                return (
                  <Space size={6}>
                    <Switch size="small" checked={model.status === 'online'} loading={busy === 'status:' + model.id} aria-label={`${model.id} 在线状态`} onChange={() => { toggle(model) }} />
                    {outcome !== undefined && <Tag color={outcome.ok ? 'success' : 'error'} title={outcome.detail}>{outcome.ok ? `${String(outcome.latencyMs)} ms` : '失败'}</Tag>}
                  </Space>
                )
              },
            },
            { title: '更新时间', dataIndex: 'updatedAt', width: 112, sorter: (a, b) => a.updatedAt - b.updatedAt, render: (value: number) => <div className="stacked"><Mono>{formatTime(value).slice(0, 10)}</Mono><small className="mono">{formatTime(value).slice(11)}</small></div> },
            {
              title: '操作', width: 150, fixed: 'right', render: (_, model) => (
                <div className="row-actions">
                  <Button type="link" size="small" loading={busy === 'probe:' + model.id} onClick={() => { void probeOne(model) }}>测试</Button>
                  <Button type="link" size="small" onClick={() => { setEditing(model) }}>编辑</Button>
                  <Button type="link" size="small" danger onClick={() => { remove(model) }}>删除</Button>
                </div>
              ),
            },
          ]}
        />
      </Panel>
      <ModelDrawer
        target={editing} onClose={() => { setEditing(undefined) }}
        onSaved={() => { setEditing(undefined); models.reload() }}
      />
      <RotateKeyModal
        target={rotating} onClose={() => { setRotating(undefined) }}
        onSaved={() => { setRotating(undefined); setSelected([]); models.reload() }}
      />
      <Modal
        title="修改客户端供应商名称" open={providerEditing} width={460} okText="保存" confirmLoading={providerBusy}
        destroyOnHidden onCancel={() => { setProviderEditing(false) }} onOk={() => { void saveProviderName() }}
        afterClose={() => { setProviderError(undefined) }}
      >
        <p className="muted">客户端模型选择下拉菜单与设置页中展示的企业模型分组名称，修改保存后客户端自动热同步生效。</p>
        <Input
          aria-label="客户端供应商显示名称" maxLength={40} showCount value={providerDraft}
          status={providerError === undefined ? undefined : 'error'}
          onChange={(event) => { setProviderDraft(event.target.value); setProviderError(undefined) }}
          onPressEnter={() => { void saveProviderName() }}
        />
        {providerError !== undefined && <p className="field-error" role="alert">{providerError}</p>}
      </Modal>
    </div>
  )
}
