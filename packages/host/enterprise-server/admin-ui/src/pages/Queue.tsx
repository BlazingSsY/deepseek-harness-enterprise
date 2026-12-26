import { useEffect, useState, type ReactNode } from 'react'
import { App as AntApp, Button, Segmented, Skeleton, Tag } from 'antd'
import { CheckCircleFilled, ReloadOutlined } from '@ant-design/icons'
import { api, errorText, type Overview, type ProbeOutcome } from '../api.ts'
import { actionLabel, errorLabel, targetText } from '../audit-labels.ts'
import { Link, LoadError, Mono, PageHead, Panel, StatStrip, useLoad } from '../components.tsx'
import { formatDuration, formatRelative, formatTime } from '../format.ts'
import { navigate } from '../router.ts'

const REFRESH_MS = 30_000

type Category = 'security' | 'model'

interface QueueItem {
  key: string
  category: Category
  tag: string
  color: 'error' | 'warning' | 'processing'
  title: ReactNode
  detail: ReactNode
  actions: ReactNode
}

export function QueuePage(): ReactNode {
  const overview = useLoad(signal => api<Overview>('/overview', { signal }))
  const { reload, data } = overview

  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') reload()
    }, REFRESH_MS)
    return () => { clearInterval(timer) }
  }, [reload])

  return (
    <div className="page">
      <PageHead
        title="运维总览" note="待办与风险每 30 秒自动刷新。"
        actions={(
          <>
            <Button onClick={() => { navigate('/admin/token-usage') }}>Token 用量看板</Button>
            <Button icon={<ReloadOutlined />} onClick={reload}>刷新</Button>
          </>
        )}
      />
      <LoadError loaded={overview} />
      {data !== undefined && <QueueContent data={data} reload={reload} />}
      {data === undefined && overview.loading && <Panel><Skeleton active paragraph={{ rows: 8 }} /></Panel>}
    </div>
  )
}

function QueueContent({ data, reload }: { data: Overview; reload: () => void }): ReactNode {
  const { models, users, clientKeys } = data.counts
  const attention = users.locked + users.mustChangePassword
  return (
    <>
      <StatStrip
        stats={[
          {
            label: '在线可用模型', value: models.online, total: models.total,
            badge: models.online === 0 ? '无可用模型' : '可用', tone: models.online === 0 ? 'error' : 'success',
            onClick: () => { navigate('/admin/models?status=online') },
          },
          {
            label: '异常 / 离线模型', value: models.offline,
            badge: models.offline === 0 ? '正常' : '需处理', tone: models.offline === 0 ? 'success' : 'warning',
            onClick: () => { navigate('/admin/models?status=offline') },
          },
          {
            label: '注册活跃用户', value: users.active, total: users.total, badge: '已启用账号',
            onClick: () => { navigate('/admin/users?status=active') },
          },
          {
            label: '锁定 / 待改密账号', value: attention,
            badge: attention === 0 ? '正常' : `锁定 ${String(users.locked)} · 待改密 ${String(users.mustChangePassword)}`,
            tone: users.locked > 0 ? 'error' : attention > 0 ? 'warning' : 'success',
            onClick: () => { navigate('/admin/users?status=' + (users.locked > 0 ? 'locked' : 'mustChange')) },
          },
          {
            label: '有效客户端接入 Key', value: clientKeys.active,
            badge: clientKeys.active === 0 ? '尚未签发' : clientKeys.latestUsedAt === null ? '尚无调用' : '最近调用 ' + formatRelative(clientKeys.latestUsedAt),
            tone: clientKeys.active === 0 ? 'error' : 'neutral',
            onClick: () => { navigate('/admin/api-keys?tab=client') },
          },
        ]}
      />
      <div className="grid">
        <div className="grid-main"><ServiceQueue data={data} reload={reload} /></div>
        <div className="grid-side">
          <Panel title="Token 用量监控" extra={<Link to="/admin/token-usage">查看看板</Link>}>
            <p className="muted">按单位、部门与模型查看输入 / 输出 Token 消耗及调用次数，支持时间筛选与导出 CSV 统计表。</p>
          </Panel>
          <RuntimeCard data={data} />
          <Activity data={data} />
        </div>
      </div>
    </>
  )
}

function ServiceQueue({ data, reload }: { data: Overview; reload: () => void }): ReactNode {
  const { message, notification } = AntApp.useApp()
  const [filter, setFilter] = useState<'all' | Category>('all')
  const [busy, setBusy] = useState<string>()

  const run = async (key: string, task: () => Promise<void>): Promise<void> => {
    setBusy(key)
    try {
      await task()
    } catch (error) {
      void message.error(errorText(error))
    } finally {
      setBusy(undefined)
    }
  }
  const unlock = (userId: string, name: string): Promise<void> => run('unlock:' + userId, async () => {
    await api(`/users/${encodeURIComponent(userId)}/unlock`, { method: 'POST', body: {} })
    void message.success(`已解锁 ${name}`)
    reload()
  })
  const probe = (id: string): Promise<void> => run('probe:' + id, async () => {
    const outcome = await api<ProbeOutcome>(`/models/${encodeURIComponent(id)}/probe`, { method: 'POST', body: {} })
    notification[outcome.ok ? 'success' : 'error']({
      message: `${id}：${outcome.ok ? '上游连通正常，可以上线' : '上游连通失败'}`,
      description: `${outcome.detail}，耗时 ${String(outcome.latencyMs)} ms`,
    })
  })

  const { queue, counts } = data
  const items: QueueItem[] = []
  if (queue.noOnlineModels) {
    const empty = counts.models.total === 0
    items.push({
      key: 'no-models', category: 'model', tag: empty ? '初始化' : '无可用模型', color: 'error',
      title: '没有在线模型，客户端暂时无法对话',
      detail: empty ? '请依次完成：添加模型并测试连通、签发客户端密钥、创建员工账号。' : '请测试离线模型的连通性，然后重新上线。',
      actions: empty
        ? (
          <>
            <Button size="small" type="primary" onClick={() => { navigate('/admin/models?create=1') }}>添加模型</Button>
            <Button size="small" onClick={() => { navigate('/admin/api-keys?tab=client') }}>签发密钥</Button>
            <Button size="small" onClick={() => { navigate('/admin/users') }}>创建用户</Button>
          </>
        )
        : <Button size="small" type="primary" onClick={() => { navigate('/admin/models?status=offline') }}>查看离线模型</Button>,
    })
  }
  for (const account of queue.lockedAccounts) {
    items.push({
      key: 'lock:' + account.userId, category: 'security', tag: '账号锁定', color: 'error',
      title: <>{account.displayName} <Mono>{account.username}</Mono></>,
      detail: <>连续输错密码，<Mono>{formatTime(account.lockedUntil)}</Mono> 自动解锁</>,
      actions: (
        <Button
          size="small" type="primary" loading={busy === 'unlock:' + account.userId} disabled={busy !== undefined}
          onClick={() => { void unlock(account.userId, account.displayName) }}
        >
          一键解锁
        </Button>
      ),
    })
  }
  if (queue.activeAdminCount <= 1) {
    items.push({
      key: 'single-admin', category: 'security', tag: '安全提醒', color: 'warning', title: '仅有 1 名启用状态的管理员',
      detail: '该账号锁定或遗忘密码时将无人可以处理，建议增设备用管理员。',
      actions: <Button size="small" onClick={() => { navigate('/admin/users?role=admin') }}>查看管理员</Button>,
    })
  }
  for (const model of queue.offlineModels) {
    items.push({
      key: 'model:' + model.id, category: 'model', tag: '模型离线', color: 'warning',
      title: model.displayName === null ? <Mono>{model.id}</Mono> : <>{model.displayName} <Mono>{model.id}</Mono></>,
      detail: <>最近变更 <Mono>{formatTime(model.updatedAt)}</Mono></>,
      actions: (
        <>
          <Button
            size="small" loading={busy === 'probe:' + model.id} disabled={busy !== undefined}
            onClick={() => { void probe(model.id) }}
          >
            测试连通
          </Button>
          <Button size="small" onClick={() => { navigate('/admin/api-keys?model=' + encodeURIComponent(model.id)) }}>去换 Key</Button>
        </>
      ),
    })
  }
  for (const key of queue.staleClientKeys) {
    items.push({
      key: 'key:' + key.id, category: 'model', tag: '密钥闲置', color: 'processing', title: `客户端密钥“${key.name}”超过 30 天未使用`,
      detail: key.lastUsedAt === null
        ? <>签发于 <Mono>{formatTime(key.createdAt)}</Mono>，从未使用</>
        : <>最后使用 <Mono>{formatTime(key.lastUsedAt)}</Mono></>,
      actions: <Button size="small" onClick={() => { navigate('/admin/api-keys?tab=client') }}>查看密钥</Button>,
    })
  }
  const count = (category: Category): string => String(items.filter(item => item.category === category).length)
  const visible = filter === 'all' ? items : items.filter(item => item.category === filter)

  return (
    <Panel
      flush title="待办与风险"
      filters={(
        <Segmented
          value={filter} onChange={setFilter}
          options={[
            { value: 'all', label: `全部待办 ${String(items.length)}` },
            { value: 'security', label: `安全与账号 ${count('security')}` },
            { value: 'model', label: `模型与密钥 ${count('model')}` },
          ]}
        />
      )}
    >
      {visible.length === 0
        ? (
          <div className="queue-empty">
            <CheckCircleFilled />
            <strong>{items.length === 0 ? '所有待办已处理完毕' : '该分类没有待办'}</strong>
          </div>
        )
        : (
          <ul className="queue">
            {visible.map(item => (
              <li key={item.key}>
                <Tag color={item.color}>{item.tag}</Tag>
                <div className="queue-text"><strong>{item.title}</strong><span>{item.detail}</span></div>
                <div className="queue-actions">{item.actions}</div>
              </li>
            ))}
          </ul>
        )}
    </Panel>
  )
}

function RuntimeCard({ data }: { data: Overview }): ReactNode {
  const { runtime } = data
  const rows: [string, ReactNode][] = [
    ['健康状态', runtime.healthy ? <Tag key="healthy" color="success">运行正常</Tag> : <Tag key="unhealthy" color="error">数据库异常</Tag>],
    ['服务版本', <Mono key="version">{runtime.serviceVersion}</Mono>],
    ['数据库 Schema', <Mono key="schema">{'v' + String(runtime.schemaVersion)}</Mono>],
    ['访问令牌有效期', formatDuration(runtime.settings.accessTtlSeconds)],
    ['刷新令牌有效期', formatDuration(runtime.settings.refreshTtlSeconds)],
    ['上游空闲超时', formatDuration(runtime.settings.upstreamTimeoutMs / 1000)],
    ['有效会话令牌', data.counts.refreshTokens.active],
  ]
  return (
    <Panel title="服务运行状态" extra={<Link to="/admin/settings">调整参数</Link>}>
      <dl className="facts">
        {rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
    </Panel>
  )
}

function Activity({ data }: { data: Overview }): ReactNode {
  const logs = data.recentAuditLogs
  return (
    <Panel title="最近管理操作" extra={<Link to="/admin/audit">全部日志</Link>}>
      {logs.length === 0
        ? <p className="muted">暂无操作记录</p>
        : (
          <ol className="activity">
            {logs.map(log => (
              <li key={log.id} className={log.result === 'ok' ? '' : 'is-rejected'}>
                <div>
                  <strong>{log.adminUsername === '' ? '未知用户' : log.adminUsername}</strong> {actionLabel(log.action)}
                  {log.result === 'rejected' && <em>（未成功{log.errorCode === null ? '' : '：' + errorLabel(log.errorCode)}）</em>}
                </div>
                <span className="activity-meta" title={formatTime(log.timestamp, true)}>
                  {formatRelative(log.timestamp)}
                  {log.targetId !== null && <> · <Mono>{targetText(log.targetId)}</Mono></>}
                </span>
              </li>
            ))}
          </ol>
        )}
    </Panel>
  )
}
