import { useMemo, useState, type ReactNode } from 'react'
import { Alert, App as AntApp, Button, Empty, Form, Input, Modal, Skeleton, Table, Tabs, Tag } from 'antd'
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import { api, errorText, type ClientKey, type Model } from '../api.ts'
import { CopyButton, KeyTail, LoadError, Mono, PageHead, Panel, useLoad } from '../components.tsx'
import { formatTime, gatewayOf } from '../format.ts'
import { RotateKeyModal, type RotateTarget } from './RotateKey.tsx'

export function ApiKeysPage(): ReactNode {
  const query = useMemo(() => new URLSearchParams(location.search), [])
  return (
    <div className="page">
      <PageHead title="API Key 中心" note="上游模型网关密钥与客户端接入密钥。" />
      <Tabs
        className="page-tabs" defaultActiveKey={query.get('tab') === 'client' ? 'client' : 'upstream'}
        items={[
          { key: 'upstream', label: '上游模型网关 Key', children: <UpstreamKeys highlight={query.get('model')} /> },
          { key: 'client', label: '客户端接入密钥', children: <ClientKeys /> },
        ]}
      />
    </div>
  )
}

function UpstreamKeys({ highlight }: { highlight: string | null }): ReactNode {
  const models = useLoad(signal => api<Model[]>('/models', { signal }))
  const [selected, setSelected] = useState<string[]>(highlight === null ? [] : [highlight])
  const [target, setTarget] = useState<RotateTarget>()
  const all = models.data ?? []
  const picked = all.filter(model => selected.includes(model.id))
  const groups = new Map<string, Model[]>()
  for (const model of all) {
    const url = gatewayOf(model.upstreamBaseUrl)
    groups.set(url, [...groups.get(url) ?? [], model])
  }

  return (
    <>
      <LoadError loaded={models} />
      <Panel
        flush title={`上游网关 ${String(groups.size)} 个`} extra={<Button icon={<ReloadOutlined />} aria-label="刷新" onClick={models.reload} />}
        batch={picked.length > 0 && (
          <>
            <span>已选 {picked.length} 个模型</span>
            <span>
              <Button size="small" type="primary" onClick={() => { setTarget({ kind: 'models', models: picked }) }}>批量更换 Key</Button>
              <Button size="small" type="text" onClick={() => { setSelected([]) }}>取消选择</Button>
            </span>
          </>
        )}
      >
        {models.data === undefined && models.loading && <div className="panel-pad"><Skeleton active /></div>}
        {models.data !== undefined && groups.size === 0 && <Empty className="panel-pad" description="尚未添加模型" />}
        {[...groups].map(([url, rows]) => {
          const mixed = new Set(rows.map(model => model.upstreamKeyLast4)).size > 1
          return (
            <section key={url} className="gateway">
              <div className="gateway-head">
                <div>
                  <Mono>{url}</Mono>
                  <span className="muted">{rows.length} 个模型</span>
                  {mixed && <Tag color="warning">密钥尾号不一致</Tag>}
                </div>
                <Button size="small" onClick={() => { setTarget({ kind: 'gateway', url, models: rows }) }}>整组轮换 Key</Button>
              </div>
              <Table<Model>
                rowKey="id" dataSource={rows} pagination={false} scroll={{ x: 720 }}
                rowClassName={model => model.id === highlight ? 'is-highlight' : ''}
                rowSelection={{
                  selectedRowKeys: selected.filter(id => rows.some(model => model.id === id)),
                  onChange: (keys) => {
                    const others = selected.filter(id => !rows.some(model => model.id === id))
                    setSelected([...others, ...keys.map(String)])
                  },
                }}
                columns={[
                  { title: '模型 ID', render: (_, model) => <Mono>{model.id}</Mono> },
                  { title: '显示名称', render: (_, model) => model.displayName ?? '—' },
                  { title: '当前 Key', width: 130, render: (_, model) => <KeyTail last4={model.upstreamKeyLast4} present={model.hasUpstreamApiKey} /> },
                  { title: '状态', width: 90, render: (_, model) => <Tag color={model.status === 'online' ? 'success' : 'default'}>{model.status === 'online' ? '在线' : '离线'}</Tag> },
                  { title: '更新时间', width: 160, render: (_, model) => <Mono>{formatTime(model.updatedAt)}</Mono> },
                  { title: '操作', width: 100, render: (_, model) => <div className="row-actions"><Button type="link" size="small" onClick={() => { setTarget({ kind: 'models', models: [model] }) }}>更换 Key</Button></div> },
                ]}
              />
            </section>
          )
        })}
      </Panel>
      <RotateKeyModal
        target={target} onClose={() => { setTarget(undefined) }}
        onSaved={() => { setTarget(undefined); setSelected([]); models.reload() }}
      />
    </>
  )
}

function ClientKeys(): ReactNode {
  const { message, modal } = AntApp.useApp()
  const keys = useLoad(signal => api<ClientKey[]>('/client-keys', { signal }))
  const [creating, setCreating] = useState(false)

  const disable = (key: ClientKey): void => {
    modal.confirm({
      title: `停用密钥“${key.name}”？`,
      content: key.lastUsedAt === null
        ? '该密钥从未使用。停用后无法恢复。'
        : `最后使用于 ${formatTime(key.lastUsedAt)}。停用后，仍在使用该密钥的客户端将立即无法连接，且无法恢复。`,
      okText: '停用', okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await api(`/client-keys/${encodeURIComponent(key.id)}/disable`, { method: 'POST', body: {} })
          void message.success('密钥已停用')
        } catch (error) {
          void message.error(errorText(error))
        }
        keys.reload()
      },
    })
  }

  return (
    <>
      <LoadError loaded={keys} />
      <Panel
        flush title="客户端内置接入密钥"
        extra={(
          <>
            <Button icon={<ReloadOutlined />} aria-label="刷新" onClick={keys.reload} />
            <Button type="primary" icon={<PlusOutlined />} onClick={() => { setCreating(true) }}>签发新密钥</Button>
          </>
        )}
      >
        <Table<ClientKey>
          rowKey="id" dataSource={keys.data ?? []} loading={keys.loading && keys.data === undefined} scroll={{ x: 900 }}
          pagination={{ defaultPageSize: 20, hideOnSinglePage: true }}
          columns={[
            { title: '名称', dataIndex: 'name' },
            { title: 'Key ID', render: (_, key) => <Mono>{key.id}</Mono> },
            { title: '尾号', width: 110, render: (_, key) => <KeyTail last4={key.last4} /> },
            { title: '状态', width: 90, render: (_, key) => <Tag color={key.status === 'active' ? 'success' : 'default'}>{key.status === 'active' ? '有效' : '已停用'}</Tag> },
            { title: '创建时间', width: 160, render: (_, key) => <Mono>{formatTime(key.createdAt)}</Mono> },
            { title: '最后使用', width: 160, render: (_, key) => key.lastUsedAt === null ? <span className="muted">从未使用</span> : <Mono>{formatTime(key.lastUsedAt)}</Mono> },
            { title: '操作', width: 90, render: (_, key) => key.status === 'active' && <div className="row-actions"><Button type="link" size="small" danger onClick={() => { disable(key) }}>停用</Button></div> },
          ]}
        />
      </Panel>
      <CreateKeyModal open={creating} onClose={() => { setCreating(false) }} onCreated={keys.reload} />
    </>
  )
}

/** Build-environment variables read by the desktop packaging pipeline. */
function ciTemplate(key: string): string {
  return [
    'DSH_ENTERPRISE_AUTH_BASE=' + location.origin,
    'DSH_ENTERPRISE_GATEWAY_BASE=' + location.origin + '/v1',
    'DSH_ENTERPRISE_CLIENT_KEY=' + key,
  ].join('\n')
}

function CreateKeyModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }): ReactNode {
  const { modal } = AntApp.useApp()
  const [form] = Form.useForm<{ name: string }>()
  const [plain, setPlain] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const submit = async ({ name }: { name: string }): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      const created = await api<{ id: string; key: string }>('/client-keys', { method: 'POST', body: { name: name.trim() } })
      setPlain(created.key)
      onCreated()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  const close = (): void => {
    if (plain === undefined) onClose()
    else modal.confirm({ title: '已妥善保存密钥？', content: '关闭后将无法再次查看完整密钥。', okText: '已保存，关闭', cancelText: '返回', onOk: onClose })
  }

  return (
    <Modal
      title={plain === undefined ? '签发客户端密钥' : '密钥已签发'} open={open} width={540} maskClosable={false} keyboard={plain === undefined}
      destroyOnHidden onCancel={close} afterClose={() => { setPlain(undefined); setError(undefined) }}
      footer={plain === undefined
        ? [<Button key="cancel" onClick={close}>取消</Button>, <Button key="ok" type="primary" loading={busy} onClick={() => { form.submit() }}>签发密钥</Button>]
        : [<Button key="close" onClick={close}>关闭</Button>]}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      {plain === undefined
        ? (
          <Form form={form} preserve={false} layout="vertical" onFinish={(values) => { void submit(values) }}>
            <Form.Item name="name" label="密钥名称" extra="建议注明用途与客户端版本，便于日后轮换。" rules={[{ required: true, whitespace: true, message: '请输入密钥名称' }]}>
              <Input autoFocus maxLength={80} placeholder="例如：桌面端 v0.1.2 发行密钥" />
            </Form.Item>
          </Form>
        )
        : (
          <>
            <Alert type="warning" showIcon message="请立即复制并妥善保存" description="服务器只保存密钥的哈希值，关闭后无法再次查看。" />
            <div className="secret mono">{plain}</div>
            <div className="secret-actions">
              <CopyButton primary text={plain} label="一键复制明文 Key" />
              <CopyButton text={ciTemplate(plain)} label="复制 CI 打包环境变量模板" />
            </div>
            {location.protocol !== 'https:' && <p className="muted">模板中的服务地址取自当前页面。客户端打包要求 HTTPS 地址，请按正式域名修改。</p>}
          </>
        )}
    </Modal>
  )
}
