import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Alert, App as AntApp, AutoComplete, Button, Checkbox, Drawer, Form, Input, Modal, Select, Space, Switch, Table, Tabs, Tag,
} from 'antd'
import { DownloadOutlined, ImportOutlined, PlusOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import { api, errorText, type Role, type User } from '../api.ts'
import { LoadError, Mono, PageHead, Panel, PasswordInput, runBatch, StatStrip, useLoad } from '../components.tsx'
import { downloadCsv, formatTime } from '../format.ts'
import { getSession } from '../session.ts'
import { ImportModal } from './UserImport.tsx'

type StatusFilter = 'all' | 'active' | 'disabled' | 'locked' | 'mustChange'

const STATUS_TABS: { key: StatusFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'active', label: '正常启用' },
  { key: 'disabled', label: '已停用' },
  { key: 'locked', label: '当前已锁定' },
  { key: 'mustChange', label: '待首次改密' },
]

const ROLE_OPTIONS: { value: Role; label: string }[] = [{ value: 'user', label: '普通用户' }, { value: 'admin', label: '管理员' }]

function isLocked(user: User): boolean {
  return user.lockedUntil !== null && user.lockedUntil > Date.now()
}

function matchesStatus(user: User, status: StatusFilter): boolean {
  switch (status) {
    case 'all': return true
    case 'locked': return isLocked(user)
    case 'mustChange': return user.mustChangePassword
    default: return user.status === status
  }
}

/** Distinct nonempty values as select options in Chinese order. */
function distinct(values: string[]): { value: string; label: string }[] {
  return [...new Set(values.filter(value => value !== ''))]
    .sort((a, b) => a.localeCompare(b, 'zh-CN'))
    .map(value => ({ value, label: value }))
}

function optionContains(text: string, option?: { value: string }): boolean {
  return option?.value.includes(text) === true
}

function userPath(user: User, action = ''): string {
  return `/users/${encodeURIComponent(user.id)}${action}`
}

export function UsersPage(): ReactNode {
  const { message, modal } = AntApp.useApp()
  const query = useMemo(() => new URLSearchParams(location.search), [])
  const users = useLoad(signal => api<User[]>('/users', { signal }))
  const [status, setStatus] = useState<StatusFilter>(STATUS_TABS.find(tab => tab.key === query.get('status'))?.key ?? 'all')
  const [role, setRole] = useState<Role | undefined>(ROLE_OPTIONS.find(option => option.value === query.get('role'))?.value)
  const [company, setCompany] = useState<string>()
  const [department, setDepartment] = useState<string>()
  const [search, setSearch] = useState('')
  const [page, setPage] = useState({ current: 1, pageSize: 20 })
  const [selected, setSelected] = useState<string[]>([])
  const [editing, setEditing] = useState<User | 'new'>()
  const [resetting, setResetting] = useState<User>()
  const [importing, setImporting] = useState(false)
  const [busy, setBusy] = useState<string>()

  const all = useMemo(() => users.data ?? [], [users.data])
  const scoped = useMemo(() => {
    const text = search.trim().toLowerCase()
    return all.filter(user => (role === undefined || user.role === role)
      && (company === undefined || user.company === company)
      && (department === undefined || user.department === department)
      && (text === '' || user.username.toLowerCase().includes(text) || user.displayName.toLowerCase().includes(text)))
  }, [all, role, company, department, search])
  const rows = scoped.filter(user => matchesStatus(user, status))
  const picked = all.filter(user => selected.includes(user.id))
  const count = (key: StatusFilter, source = scoped): number => source.filter(user => matchesStatus(user, key)).length

  useEffect(() => { setPage(previous => ({ ...previous, current: 1 })) }, [status, role, company, department, search])

  const filterBy = (next: StatusFilter): void => {
    setStatus(next)
    setRole(undefined)
    setCompany(undefined)
    setDepartment(undefined)
    setSearch('')
  }

  const run = async (key: string, task: () => Promise<unknown>, done: string): Promise<void> => {
    setBusy(key)
    try {
      await task()
      void message.success(done)
    } catch (error) {
      void message.error(errorText(error))
    } finally {
      setBusy(undefined)
      users.reload()
    }
  }

  const setUserStatus = (user: User, next: User['status']): Promise<unknown> =>
    api(userPath(user, '/status'), { method: 'POST', body: { status: next } })
  const unlockUser = (user: User): Promise<unknown> => api(userPath(user, '/unlock'), { method: 'POST', body: {} })

  const toggle = (user: User): void => {
    const disabling = user.status === 'active'
    const self = user.username === getSession()?.username
    modal.confirm({
      title: `${disabling ? '停用' : '启用'}账号 ${user.displayName}（${user.username}）？`,
      content: disabling
        ? (self ? '这是您当前登录的账号，停用后将立即退出后台。' : '停用后该用户的登录立即失效，且无法再次登录。')
        : '启用后该用户可以使用原密码登录。',
      okText: disabling ? '停用' : '启用',
      okButtonProps: { danger: disabling },
      onOk: () => run('status:' + user.id, () => setUserStatus(user, disabling ? 'disabled' : 'active'), disabling ? '账号已停用' : '账号已启用'),
    })
  }

  const batch = (label: string, targets: User[], task: (user: User) => Promise<unknown>, danger = false): void => {
    if (targets.length === 0) {
      void message.info(`所选用户均无需${label}`)
      return
    }
    modal.confirm({
      title: `${label} ${String(targets.length)} 个账号？`,
      content: danger ? '这些用户的登录将立即失效。' : undefined,
      okText: label,
      okButtonProps: { danger },
      onOk: async () => {
        const result = await runBatch(targets, task)
        users.reload()
        // Failed rows stay selected so the administrator can retry them.
        setSelected(result.failures.map(failure => failure.row.id))
        if (result.failures.length === 0) {
          void message.success(`已${label} ${String(result.done)} 个账号`)
          return
        }
        modal.warning({
          title: `${label}：成功 ${String(result.done)} 个，失败 ${String(result.failures.length)} 个`,
          content: <ul className="plain-list">{result.failures.map(({ row, message: text }) => <li key={row.id}><Mono>{row.username}</Mono> {text}</li>)}</ul>,
        })
      },
    })
  }

  const exportRows = (source: User[]): void => {
    const day = formatTime(Date.now()).slice(0, 10)
    downloadCsv(`企业用户-${day}.csv`, [
      ['工号', '姓名', '公司', '部门', '角色', '状态', '锁定至', '待改密', '创建时间', '更新时间'],
      ...source.map(user => [
        user.username, user.displayName, user.company, user.department,
        user.role === 'admin' ? '管理员' : '普通用户', user.status === 'active' ? '启用' : '停用',
        isLocked(user) ? formatTime(user.lockedUntil) : '', user.mustChangePassword ? '是' : '否',
        formatTime(user.createdAt), formatTime(user.updatedAt),
      ]),
    ])
  }

  return (
    <div className="page">
      <PageHead
        title="用户与组织"
        actions={(
          <>
            <Button icon={<ImportOutlined />} onClick={() => { setImporting(true) }}>批量导入</Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={() => { setEditing('new') }}>新建用户</Button>
          </>
        )}
      />
      <LoadError loaded={users} />
      <StatStrip
        stats={[
          { label: '全部用户', value: all.length, badge: `管理员 ${String(all.filter(user => user.role === 'admin').length)} 名`, active: status === 'all', onClick: () => { filterBy('all') } },
          { label: '正常启用', value: count('active', all), badge: '可登录', tone: 'success', active: status === 'active', onClick: () => { filterBy('active') } },
          { label: '当前已锁定', value: count('locked', all), badge: count('locked', all) > 0 ? '需处理' : '正常', tone: count('locked', all) > 0 ? 'error' : 'success', active: status === 'locked', onClick: () => { filterBy('locked') } },
          { label: '待首次改密', value: count('mustChange', all), badge: '等待用户登录', tone: 'warning', active: status === 'mustChange', onClick: () => { filterBy('mustChange') } },
        ]}
      />
      <Panel
        flush title="用户列表"
        extra={(
          <>
            <Button icon={<DownloadOutlined />} disabled={rows.length === 0} onClick={() => { exportRows(rows) }}>导出当前结果</Button>
            <Button icon={<ReloadOutlined />} aria-label="刷新" onClick={users.reload} />
          </>
        )}
        batch={picked.length > 0 && (
          <>
            <span>已选 {picked.length} 项</span>
            <Space>
              <Button size="small" onClick={() => { batch('启用', picked.filter(user => user.status === 'disabled'), user => setUserStatus(user, 'active')) }}>批量启用</Button>
              <Button size="small" danger onClick={() => { batch('停用', picked.filter(user => user.status === 'active'), user => setUserStatus(user, 'disabled'), true) }}>批量停用</Button>
              <Button size="small" onClick={() => { batch('解锁', picked.filter(isLocked), unlockUser) }}>批量解锁</Button>
              <Button size="small" onClick={() => { exportRows(picked) }}>导出所选</Button>
              <Button size="small" type="text" onClick={() => { setSelected([]) }}>取消选择</Button>
            </Space>
          </>
        )}
        filters={(
          <>
            <Tabs
              className="filter-tabs" size="small" activeKey={status} onChange={(key) => { setStatus(key as StatusFilter) }}
              items={STATUS_TABS.map(tab => ({ key: tab.key, label: <>{tab.label} <span className="tab-count">{count(tab.key)}</span></> }))}
            />
            <div className="filter-fields">
              <Select allowClear showSearch placeholder="公司" value={company} onChange={setCompany} options={distinct(all.map(user => user.company))} style={{ width: 150 }} />
              <Select allowClear showSearch placeholder="部门" value={department} onChange={setDepartment} options={distinct(all.map(user => user.department))} style={{ width: 150 }} />
              <Select<Role> allowClear placeholder="角色" value={role} onChange={setRole} options={ROLE_OPTIONS} style={{ width: 110 }} />
              <Input allowClear prefix={<SearchOutlined />} placeholder="搜索工号或姓名" value={search} onChange={(event) => { setSearch(event.target.value) }} style={{ width: 200 }} />
            </div>
          </>
        )}
      >
        <Table<User>
          rowKey="id" dataSource={rows} loading={users.loading && users.data === undefined} scroll={{ x: 1080 }}
          rowSelection={{ selectedRowKeys: selected, preserveSelectedRowKeys: true, onChange: (keys) => { setSelected(keys.map(String)) } }}
          pagination={{ ...page, showSizeChanger: true, showTotal: total => `共 ${String(total)} 名用户`, onChange: (current, pageSize) => { setPage({ current, pageSize }) } }}
          columns={[
            { title: '工号', dataIndex: 'username', sorter: (a, b) => a.username.localeCompare(b.username), render: (_, user) => <button type="button" className="cell-link mono" onClick={() => { setEditing(user) }}>{user.username}</button> },
            { title: '姓名', dataIndex: 'displayName' },
            { title: '公司', dataIndex: 'company', ellipsis: true, render: (value: string) => value || '—' },
            { title: '部门', dataIndex: 'department', ellipsis: true, render: (value: string) => value || '—' },
            { title: '角色', dataIndex: 'role', width: 92, render: (value: Role) => value === 'admin' ? <Tag color="blue">管理员</Tag> : '普通用户' },
            {
              title: '状态', width: 180, render: (_, user) => (
                <Space size={4}>
                  <Tag color={user.status === 'active' ? 'success' : 'default'}>{user.status === 'active' ? '启用' : '停用'}</Tag>
                  {isLocked(user) && <Tag color="error" title={'锁定至 ' + formatTime(user.lockedUntil)}>锁定</Tag>}
                  {user.mustChangePassword && <Tag color="warning">待改密</Tag>}
                </Space>
              ),
            },
            { title: '更新时间', dataIndex: 'updatedAt', width: 150, sorter: (a, b) => a.updatedAt - b.updatedAt, render: (value: number) => <Mono>{formatTime(value)}</Mono> },
            {
              title: '启用', width: 66, render: (_, user) => (
                <Switch
                  size="small" checked={user.status === 'active'} loading={busy === 'status:' + user.id}
                  aria-label={`${user.username} 启用状态`} onChange={() => { toggle(user) }}
                />
              ),
            },
            {
              title: '操作', width: 190, fixed: 'right', render: (_, user) => (
                <div className="row-actions">
                  <Button type="link" size="small" onClick={() => { setEditing(user) }}>编辑</Button>
                  <Button type="link" size="small" onClick={() => { setResetting(user) }}>重置密码</Button>
                  {isLocked(user) && (
                    <Button type="link" size="small" loading={busy === 'unlock:' + user.id} onClick={() => { void run('unlock:' + user.id, () => unlockUser(user), `已解锁 ${user.displayName}`) }}>
                      解锁
                    </Button>
                  )}
                </div>
              ),
            },
          ]}
        />
      </Panel>
      <UserDrawer
        target={editing} users={all} onClose={() => { setEditing(undefined) }}
        onSaved={() => { setEditing(undefined); users.reload() }}
      />
      <ResetPasswordModal user={resetting} onClose={() => { setResetting(undefined) }} onSaved={users.reload} />
      <ImportModal open={importing} users={all} onClose={() => { setImporting(false) }} onImported={users.reload} />
    </div>
  )
}

interface UserValues {
  username: string
  displayName: string
  company: string
  department: string
  role: Role
  password: string
}

const PROFILE_FIELDS = ['displayName', 'company', 'department', 'role'] as const

function UserDrawer({ target, users, onClose, onSaved }: {
  target: User | 'new' | undefined
  users: User[]
  onClose: () => void
  onSaved: () => void
}): ReactNode {
  const { message, modal } = AntApp.useApp()
  const [form] = Form.useForm<UserValues>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const user = target === 'new' ? undefined : target

  useEffect(() => {
    if (target === undefined) return
    setError(undefined)
    form.resetFields()
    form.setFieldsValue(target === 'new' ? { role: 'user' } : target)
  }, [target, form])

  const submit = async (values: UserValues): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      if (user === undefined) {
        const created = await api<User>('/users', { method: 'POST', body: { ...values, username: values.username.trim() } })
        onSaved()
        modal.success({
          title: `已创建 ${created.displayName}（${created.username}）`,
          content: '请将初始密码安全地交给用户，首次登录时必须修改。',
        })
        return
      }
      // Accounts seeded without a company or department keep them empty unless edited.
      const patch = Object.fromEntries(PROFILE_FIELDS.filter(field => values[field] !== user[field]).map(field => [field, values[field]]))
      if (Object.keys(patch).length > 0) await api(userPath(user), { method: 'PATCH', body: patch })
      void message.success('用户资料已保存')
      onSaved()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  const required = (field: 'company' | 'department', label: string) =>
    ({ required: user === undefined || user[field] !== '', whitespace: true, message: `请输入${label}` })

  return (
    <Drawer
      title={user === undefined ? '新建用户' : '编辑用户'} width={500} open={target !== undefined} onClose={onClose}
      footer={(
        <div className="drawer-foot">
          <Button onClick={onClose}>取消</Button>
          <Button type="primary" loading={busy} onClick={() => { form.submit() }}>{user === undefined ? '创建用户' : '保存修改'}</Button>
        </div>
      )}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      <Form form={form} layout="vertical" onFinish={(values) => { void submit(values) }}>
        <Form.Item name="username" label="工号" extra={user === undefined ? '登录用户名，创建后不可修改。' : undefined} rules={[{ required: true, whitespace: true, message: '请输入工号' }]}>
          <Input className="mono" disabled={user !== undefined} autoComplete="off" />
        </Form.Item>
        <Form.Item name="displayName" label="姓名" rules={[{ required: true, whitespace: true, message: '请输入姓名' }]}><Input /></Form.Item>
        <Form.Item name="company" label="公司" rules={[required('company', '公司')]}>
          <AutoComplete options={distinct(users.map(entry => entry.company))} filterOption={optionContains} />
        </Form.Item>
        <Form.Item name="department" label="部门" extra="用于模型的部门可见范围。" rules={[required('department', '部门')]}>
          <AutoComplete options={distinct(users.map(entry => entry.department))} filterOption={optionContains} />
        </Form.Item>
        <Form.Item name="role" label="角色" rules={[{ required: true }]}><Select options={ROLE_OPTIONS} /></Form.Item>
        {user === undefined && (
          <>
            <Form.Item name="password" label="初始密码" rules={[{ required: true, message: '请输入或生成初始密码' }]}><PasswordInput /></Form.Item>
            <Checkbox checked disabled>首次登录强制修改密码</Checkbox>
          </>
        )}
        {user !== undefined && (
          <dl className="facts">
            <div><dt>账号状态</dt><dd>{user.status === 'active' ? '启用' : '停用'}{isLocked(user) ? `，锁定至 ${formatTime(user.lockedUntil)}` : ''}</dd></div>
            <div><dt>连续登录失败</dt><dd>{user.failedAttempts} 次</dd></div>
            <div><dt>创建时间</dt><dd><Mono>{formatTime(user.createdAt)}</Mono></dd></div>
            <div><dt>用户 ID</dt><dd><Mono>{user.id}</Mono></dd></div>
          </dl>
        )}
      </Form>
    </Drawer>
  )
}

function ResetPasswordModal({ user, onClose, onSaved }: { user: User | undefined; onClose: () => void; onSaved: () => void }): ReactNode {
  const { message } = AntApp.useApp()
  const [form] = Form.useForm<{ password: string; mustChangePassword: boolean }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const submit = async (values: { password: string; mustChangePassword: boolean }): Promise<void> => {
    if (user === undefined) return
    setBusy(true)
    setError(undefined)
    try {
      await api(userPath(user, '/reset-password'), { method: 'POST', body: values })
      void message.success(`已重置 ${user.displayName} 的密码`)
      onClose()
      onSaved()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={user === undefined ? '重置密码' : `重置密码：${user.displayName}（${user.username}）`} open={user !== undefined} width={500}
      okText="重置密码" okButtonProps={{ danger: true }} confirmLoading={busy} destroyOnHidden
      onCancel={onClose} onOk={() => { form.submit() }} afterClose={() => { setError(undefined) }}
    >
      <p className="muted">重置后该用户的现有登录立即失效。请先复制新密码，关闭后无法再次查看。</p>
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      <Form form={form} preserve={false} layout="vertical" initialValues={{ mustChangePassword: true }} onFinish={(values) => { void submit(values) }}>
        <Form.Item name="password" label="新密码" rules={[{ required: true, message: '请输入或生成新密码' }]}><PasswordInput /></Form.Item>
        <Form.Item name="mustChangePassword" valuePropName="checked" noStyle><Checkbox>下次登录时必须修改密码</Checkbox></Form.Item>
      </Form>
    </Modal>
  )
}
