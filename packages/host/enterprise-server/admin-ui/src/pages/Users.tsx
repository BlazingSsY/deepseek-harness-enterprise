import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Alert, App as AntApp, AutoComplete, Button, Checkbox, Drawer, Dropdown, Form, Input, Modal, Select, Space, Table, Tabs, Tag,
  Tooltip, TreeSelect,
} from 'antd'
import {
  AppstoreOutlined, DeleteOutlined, DownloadOutlined, EditOutlined, ImportOutlined, MoreOutlined, PlusOutlined, ReloadOutlined,
  SearchOutlined, TeamOutlined,
} from '@ant-design/icons'
import { api, download, errorText, type Model, type OrgCompany, type Role, type User } from '../api.ts'
import { LoadError, Mono, PageHead, Panel, PasswordInput, runBatch, useLoad } from '../components.tsx'
import { formatTime } from '../format.ts'
import { buildCompanyTree, loadOrgTree, withDescendants } from '../org.ts'
import { getSession } from '../session.ts'
import { availableModels, CompanyModelsDrawer } from './CompanyModels.tsx'
import { CompanyModal, companyPath, DepartmentsModal, OrgPanel, type CompanyEdit } from './OrgPanel.tsx'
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

function userPath(user: User, action = ''): string {
  return `/users/${encodeURIComponent(user.id)}${action}`
}

export function UsersPage(): ReactNode {
  const { message, modal } = AntApp.useApp()
  const query = useMemo(() => new URLSearchParams(location.search), [])
  const users = useLoad(signal => api<User[]>('/users', { signal }))
  const org = useLoad(signal => loadOrgTree(signal))
  const models = useLoad(signal => api<Model[]>('/models', { signal }))
  const [companyId, setCompanyId] = useState<string | undefined>(query.get('company') ?? undefined)
  const [includeChildren, setIncludeChildren] = useState(false)
  const [departmentId, setDepartmentId] = useState<string>()
  const [status, setStatus] = useState<StatusFilter>(STATUS_TABS.find(tab => tab.key === query.get('status'))?.key ?? 'all')
  const [role, setRole] = useState<Role | undefined>(ROLE_OPTIONS.find(option => option.value === query.get('role'))?.value)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState({ current: 1, pageSize: 20 })
  const [selected, setSelected] = useState<string[]>([])
  const [editing, setEditing] = useState<User | 'new'>()
  const [resetting, setResetting] = useState<User>()
  const [importing, setImporting] = useState(false)
  const [companyEdit, setCompanyEdit] = useState<CompanyEdit>()
  const [managingDepartments, setManagingDepartments] = useState(false)
  const [adjustingModels, setAdjustingModels] = useState(false)
  const [adjustingFallback, setAdjustingFallback] = useState<OrgCompany>()
  const [adjustingInitialGranted, setAdjustingInitialGranted] = useState<string[]>()
  const [busy, setBusy] = useState<string>()

  const companies = useMemo(() => org.data ?? [], [org.data])
  const allModels = useMemo(() => models.data ?? [], [models.data])
  const onlineModels = useMemo(() => allModels.filter(model => model.status === 'online'), [allModels])
  const onlineAllVisCount = useMemo(() => onlineModels.filter(model => model.visibility === 'all').length, [onlineModels])
  const onlineScopedCount = onlineModels.length - onlineAllVisCount
  const companyTreeOptions = useMemo(() => buildCompanyTree(companies), [companies])
  const companyModelSummary = useMemo(() => {
    const entries = companies.map(entry => ({
      company: entry,
      usableCount: availableModels(allModels, entry.id).length,
    }))
    const zeroCount = entries.filter(entry => entry.usableCount === 0).length
    // Surface companies with zero usable models first so gaps are immediately actionable.
    const sorted = entries.slice().sort((a, b) => (a.usableCount === 0 ? 0 : 1) - (b.usableCount === 0 ? 0 : 1))
    return { entries: sorted, zeroCount }
  }, [companies, allModels])
  const company = companies.find(entry => entry.id === companyId)
  const all = useMemo(() => users.data ?? [], [users.data])
  const scopeIds = useMemo(() => {
    if (companyId === undefined) return undefined
    return new Set(includeChildren ? withDescendants(companies, companyId) : [companyId])
  }, [companies, companyId, includeChildren])
  const scoped = useMemo(() => {
    const text = search.trim().toLowerCase()
    return all.filter(user => (scopeIds === undefined || scopeIds.has(user.companyId))
      && (departmentId === undefined || user.departmentId === departmentId)
      && (role === undefined || user.role === role)
      && (text === '' || [user.username, user.displayName, user.employeeNo].some(value => value.toLowerCase().includes(text))))
  }, [all, scopeIds, departmentId, role, search])
  const rows = scoped.filter(user => matchesStatus(user, status))
  const picked = all.filter(user => selected.includes(user.id))
  const count = (key: StatusFilter): number => scoped.filter(user => matchesStatus(user, key)).length
  const usable = company === undefined ? [] : availableModels(allModels, company.id)

  useEffect(() => { setPage(previous => ({ ...previous, current: 1 })) }, [status, role, companyId, includeChildren, departmentId, search])
  // A company that disappears from freshly loaded data falls back to the full list. Selection changes alone
  // must not trigger this: a company created a moment ago is absent until the tree reload lands.
  useEffect(() => {
    const loaded = org.data
    if (loaded === undefined) return
    setCompanyId(previous => previous !== undefined && !loaded.some(entry => entry.id === previous) ? undefined : previous)
  }, [org.data])

  const reloadAll = (): void => {
    users.reload()
    org.reload()
    models.reload()
  }

  const selectCompany = (id: string | undefined): void => {
    setCompanyId(id)
    setDepartmentId(undefined)
  }

  const openCompanyModels = (target: OrgCompany, initialGranted?: string[]): void => {
    selectCompany(target.id)
    setAdjustingFallback(target)
    setAdjustingInitialGranted(initialGranted)
    setAdjustingModels(true)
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

  /** Export through the server so employee numbers keep their leading zeros as spreadsheet text. */
  const exportRows = async (ids?: string[]): Promise<void> => {
    const params = new URLSearchParams()
    const clientOnly = status !== 'all' || role !== undefined || includeChildren
    if (ids !== undefined || clientOnly) {
      params.set('ids', (ids ?? rows.map(user => user.id)).join(','))
    } else {
      if (companyId !== undefined) params.set('companyId', companyId)
      if (departmentId !== undefined) params.set('departmentId', departmentId)
      if (search.trim() !== '') params.set('search', search.trim())
    }
    setBusy('export')
    try {
      const name = await download('/users/export?' + params.toString(), '用户名单.xlsx')
      void message.success(`已导出 ${name}`)
    } catch (error) {
      void message.error(errorText(error))
    } finally {
      setBusy(undefined)
    }
  }

  const removeCompany = (target: OrgCompany): void => {
    modal.confirm({
      title: `删除单位 ${target.name}？`,
      content: '仅可删除没有下属单位且没有关联用户的单位，删除后不可恢复。',
      okText: '删除',
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await api(companyPath(target.id), { method: 'DELETE' })
          void message.success(`已删除单位 ${target.name}`)
          if (companyId === target.id) selectCompany(target.parentId ?? undefined)
        } catch (error) {
          void message.error(errorText(error))
        }
        org.reload()
      },
    })
  }

  return (
    <div className="page page-wide">
      <PageHead
        title="组织与用户"
        actions={(
          <>
            <Button icon={<DownloadOutlined />} loading={busy === 'export'} disabled={rows.length === 0} onClick={() => { void exportRows() }}>导出 Excel</Button>
            <Button icon={<ImportOutlined />} onClick={() => { setImporting(true) }}>批量导入</Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={() => { setEditing('new') }}>新建用户</Button>
          </>
        )}
      />
      <LoadError loaded={users} />
      <LoadError loaded={org} />
      <LoadError loaded={models} />
      <div className="workbench">
        <OrgPanel
          companies={companies} models={allModels} loading={org.loading} selected={companyId} onSelect={selectCompany}
          onEdit={setCompanyEdit} onDelete={removeCompany} onAdjustModels={openCompanyModels} onReload={org.reload} onMoved={org.reload}
        />
        <div className="workbench-main">
          <section className="company-summary" aria-label="当前单位">
            <div className="company-summary-head">
              <div className="company-summary-title">
                <h2>{company?.name ?? '全部单位'}</h2>
                <span className="company-summary-meta">
                  <TeamOutlined /> {company === undefined ? `单位 ${String(companies.length)} 家，用户 ${String(all.length)} 名` : `用户 ${String(company.userCount)} 名`}
                  {company !== undefined && <>，部门 {company.departments.length} 个</>}
                </span>
                {company !== undefined
                  ? (
                    <Tooltip title={usable.length === 0 ? '暂无可用的在线模型' : usable.map(model => model.displayName ?? model.id).join('、')}>
                      <Tag color="blue" className="company-model-count">可用模型 {usable.length} 个</Tag>
                    </Tooltip>
                  )
                  : (
                    <Tooltip title={`全部单位默认可用 ${String(onlineAllVisCount)} 个，指定单位可用 ${String(onlineScopedCount)} 个`}>
                      <Tag color={onlineModels.length === 0 ? 'default' : 'blue'} className="company-model-count">
                        在线模型 {onlineModels.length} 个
                      </Tag>
                    </Tooltip>
                  )}
              </div>
              {company !== undefined
                ? (
                  <Space wrap>
                    <Button type="primary" icon={<AppstoreOutlined />} onClick={() => { openCompanyModels(company) }}>调整可用模型</Button>
                    <Button onClick={() => { setManagingDepartments(true) }}>管理部门</Button>
                    <Button icon={<PlusOutlined />} onClick={() => { setCompanyEdit({ kind: 'create', parentId: company.id }) }}>新建下属单位</Button>
                    <Dropdown
                      trigger={['click']}
                      menu={{
                        items: [
                          { key: 'edit', icon: <EditOutlined />, label: '编辑单位' },
                          { key: 'delete', icon: <DeleteOutlined />, label: '删除单位', danger: true },
                        ],
                        onClick: ({ key }) => {
                          if (key === 'edit') setCompanyEdit({ kind: 'edit', company })
                          else removeCompany(company)
                        },
                      }}
                    >
                      <Button icon={<MoreOutlined />} aria-label="更多单位操作" />
                    </Dropdown>
                  </Space>
                )
                : (
                  <Space wrap>
                    {companies.length > 0 && (
                      <TreeSelect
                        showSearch treeDefaultExpandAll treeData={companyTreeOptions} treeNodeFilterProp="name"
                        value={undefined} placeholder="选择单位配置模型" aria-label="选择单位配置模型"
                        style={{ width: 220 }}
                        onSelect={(value: string) => {
                          const target = companies.find(entry => entry.id === value)
                          if (target !== undefined) openCompanyModels(target)
                        }}
                      />
                    )}
                    <Button
                      type={companies.length === 0 ? 'primary' : 'default'} icon={<PlusOutlined />}
                      onClick={() => { setCompanyEdit({ kind: 'create', parentId: null }) }}
                    >
                      新建顶层单位
                    </Button>
                  </Space>
                )}
            </div>
            {company === undefined && companies.length > 0 && (
              <div className="company-model-overview" aria-label="各单位可用模型概览">
                <span className={'company-model-overview-label' + (onlineModels.length > 0 && companyModelSummary.zeroCount > 0 ? ' tone-warning' : '')}>
                  <AppstoreOutlined />{' '}
                  {onlineModels.length === 0
                    ? '当前暂无在线模型'
                    : companyModelSummary.zeroCount > 0
                      ? `有 ${String(companyModelSummary.zeroCount)} 家单位暂无可用模型`
                      : `全部 ${String(companies.length)} 家单位均有可用模型`}
                </span>
                <div className="company-model-pills">
                  {companyModelSummary.entries.slice(0, 8).map(({ company: entry, usableCount }) => (
                    <button
                      key={entry.id} type="button"
                      className={'company-model-pill' + (onlineModels.length > 0 && usableCount === 0 ? ' is-empty' : '')}
                      onClick={() => { openCompanyModels(entry) }}
                    >
                      <span>{entry.name}</span>
                      <span className="company-model-pill-count">{usableCount} 个</span>
                    </button>
                  ))}
                  {companyModelSummary.entries.length > 8 && (
                    <span className="muted">等共 {companyModelSummary.entries.length} 家</span>
                  )}
                </div>
              </div>
            )}
            {company !== undefined && (
              <div className="dept-pills" role="group" aria-label="按部门筛选">
                <Tag.CheckableTag checked={departmentId === undefined} onChange={() => { setDepartmentId(undefined) }}>
                  全部部门
                </Tag.CheckableTag>
                {company.departments.map(department => (
                  <Tag.CheckableTag
                    key={department.id} checked={departmentId === department.id}
                    onChange={(on) => { setDepartmentId(on ? department.id : undefined) }}
                  >
                    {department.name}<span className="org-count">{department.userCount}</span>
                  </Tag.CheckableTag>
                ))}
                <Checkbox checked={includeChildren} onChange={(event) => { setIncludeChildren(event.target.checked) }}>含下属单位用户</Checkbox>
              </div>
            )}
          </section>
          <Panel
            flush title="用户列表"
            extra={<Button icon={<ReloadOutlined />} aria-label="刷新" onClick={reloadAll} />}
            batch={picked.length > 0 && (
              <>
                <span>已选 {picked.length} 项</span>
                <Space>
                  <Button size="small" onClick={() => { batch('启用', picked.filter(user => user.status === 'disabled'), user => setUserStatus(user, 'active')) }}>批量启用</Button>
                  <Button size="small" danger onClick={() => { batch('停用', picked.filter(user => user.status === 'active'), user => setUserStatus(user, 'disabled'), true) }}>批量停用</Button>
                  <Button size="small" onClick={() => { batch('解锁', picked.filter(isLocked), unlockUser) }}>批量解锁</Button>
                  <Button size="small" onClick={() => { void exportRows(picked.map(user => user.id)) }}>导出所选</Button>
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
                  <Select<Role> allowClear placeholder="角色" value={role} onChange={setRole} options={ROLE_OPTIONS} style={{ width: 110 }} />
                  <Input
                    allowClear prefix={<SearchOutlined />} placeholder="搜索账号名 / 用户名 / 工号" value={search}
                    onChange={(event) => { setSearch(event.target.value) }} style={{ width: 240 }}
                  />
                </div>
              </>
            )}
          >
            <Table<User>
              rowKey="id" dataSource={rows} loading={users.loading && users.data === undefined} scroll={{ x: 1160 }}
              rowSelection={{
                selectedRowKeys: selected, preserveSelectedRowKeys: true, onChange: (keys) => { setSelected(keys.map(String)) },
              }}
              pagination={{ ...page, showSizeChanger: true, showTotal: total => `共 ${String(total)} 名用户`, onChange: (current, pageSize) => { setPage({ current, pageSize }) } }}
              columns={[
                {
                  title: '账号名', dataIndex: 'username', width: 140, sorter: (a, b) => a.username.localeCompare(b.username),
                  render: (_, user) => <button type="button" className="cell-link mono" onClick={() => { setEditing(user) }}>{user.username}</button>,
                },
                { title: '用户名', dataIndex: 'displayName', width: 120, ellipsis: true },
                {
                  title: '工号', dataIndex: 'employeeNo', width: 110, sorter: (a, b) => a.employeeNo.localeCompare(b.employeeNo),
                  render: (value: string) => <Mono>{value}</Mono>,
                },
                { title: '公司', dataIndex: 'company', ellipsis: true, render: (value: string) => value || '—' },
                { title: '部门', dataIndex: 'department', width: 120, ellipsis: true, render: (value: string) => value || '—' },
                { title: '角色', dataIndex: 'role', width: 92, render: (value: Role) => value === 'admin' ? <Tag color="blue">管理员</Tag> : '普通用户' },
                {
                  title: '状态', width: 160, render: (_, user) => (
                    <Space size={4}>
                      <Tag color={user.status === 'active' ? 'success' : 'default'}>{user.status === 'active' ? '启用' : '停用'}</Tag>
                      {isLocked(user) && <Tag color="error" title={'锁定至 ' + formatTime(user.lockedUntil)}>锁定</Tag>}
                      {user.mustChangePassword && <Tag color="warning">待改密</Tag>}
                    </Space>
                  ),
                },
                { title: '创建时间', dataIndex: 'createdAt', width: 146, sorter: (a, b) => a.createdAt - b.createdAt, render: (value: number) => <Mono>{formatTime(value)}</Mono> },
                {
                  title: '操作', width: 220, fixed: 'right', render: (_, user) => (
                    <div className="row-actions">
                      <Button type="link" size="small" onClick={() => { setEditing(user) }}>编辑</Button>
                      <Button type="link" size="small" onClick={() => { setResetting(user) }}>重置密码</Button>
                      <Button type="link" size="small" danger={user.status === 'active'} loading={busy === 'status:' + user.id} onClick={() => { toggle(user) }}>
                        {user.status === 'active' ? '停用' : '启用'}
                      </Button>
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
        </div>
      </div>
      <UserDrawer
        target={editing} companies={companies} defaultCompanyId={companyId} defaultDepartmentId={departmentId}
        onClose={() => { setEditing(undefined) }}
        onSaved={() => { setEditing(undefined); users.reload(); org.reload() }}
      />
      <ResetPasswordModal user={resetting} onClose={() => { setResetting(undefined) }} onSaved={users.reload} />
      <ImportModal open={importing} onClose={() => { setImporting(false) }} onImported={() => { users.reload(); org.reload() }} />
      <CompanyModal
        target={companyEdit} companies={companies} models={allModels} onClose={() => { setCompanyEdit(undefined) }}
        onAdjustModels={openCompanyModels}
        onSaved={(saved, options) => {
          const creating = companyEdit?.kind === 'create'
          setCompanyEdit(undefined)
          org.reload()
          users.reload()
          models.reload()
          if (creating) {
            selectCompany(saved.id)
            if (options?.openModels === true) {
              setAdjustingFallback({
                id: saved.id,
                name: saved.name,
                parentId: saved.parentId,
                sortOrder: saved.sortOrder,
                userCount: 0,
                departments: [],
                grantedModelIds: saved.grantedModelIds,
                createdAt: Date.now(),
                updatedAt: Date.now(),
              })
              setAdjustingInitialGranted(saved.grantedModelIds)
              setAdjustingModels(true)
            }
          }
        }}
      />
      <DepartmentsModal
        company={managingDepartments ? company : undefined} onClose={() => { setManagingDepartments(false) }}
        onChanged={() => { org.reload(); users.reload() }}
      />
      <CompanyModelsDrawer
        company={adjustingModels ? (company ?? adjustingFallback) : undefined} companies={companies} models={allModels}
        modelsLoaded={models.data !== undefined}
        initialGrantedIds={adjustingInitialGranted}
        onClose={() => { setAdjustingModels(false); setAdjustingFallback(undefined); setAdjustingInitialGranted(undefined) }}
        onSaved={() => {
          setAdjustingModels(false)
          setAdjustingFallback(undefined)
          setAdjustingInitialGranted(undefined)
          models.reload()
          org.reload()
        }}
        onPartialMutation={() => { models.reload(); org.reload() }}
      />
    </div>
  )
}

interface UserValues {
  username: string
  displayName: string
  employeeNo: string
  companyId?: string
  department: string
  role: Role
  password: string
}

/** The department reference sent to the server: an existing ID, or a new name to create under the company. */
function departmentRef(company: OrgCompany | undefined, name: string): { departmentId: string } | { departmentName: string } {
  const existing = company?.departments.find(entry => entry.name === name.trim())
  return existing === undefined ? { departmentName: name.trim() } : { departmentId: existing.id }
}

function UserDrawer({ target, companies, defaultCompanyId, defaultDepartmentId, onClose, onSaved }: {
  target: User | 'new' | undefined
  companies: OrgCompany[]
  defaultCompanyId: string | undefined
  defaultDepartmentId: string | undefined
  onClose: () => void
  onSaved: () => void
}): ReactNode {
  const { message, modal } = AntApp.useApp()
  const [form] = Form.useForm<UserValues>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const user = target === 'new' ? undefined : target
  const chosenCompanyId = Form.useWatch('companyId', form)
  const chosenCompany = companies.find(entry => entry.id === chosenCompanyId)
  const typedDepartment = Form.useWatch('department', form) ?? ''
  const treeData = useMemo(() => buildCompanyTree(companies), [companies])
  const departmentOptions = (chosenCompany?.departments ?? []).map(entry => ({ value: entry.name, label: entry.name }))
  const isNewDepartment = chosenCompany !== undefined && typedDepartment.trim() !== ''
    && !chosenCompany.departments.some(entry => entry.name === typedDepartment.trim())

  useEffect(() => {
    if (target === undefined) return
    setError(undefined)
    form.resetFields()
    if (target === 'new') {
      const start = companies.find(entry => entry.id === defaultCompanyId)
      form.setFieldsValue({
        role: 'user',
        ...(start === undefined ? {} : { companyId: start.id }),
        department: start?.departments.find(entry => entry.id === defaultDepartmentId)?.name ?? '',
      })
    } else {
      form.setFieldsValue({ ...target, companyId: target.companyId, department: target.department })
    }
    // Defaults apply when the drawer opens; tree reloads must not reset the form.
  }, [target, form])

  const submit = async (values: UserValues): Promise<void> => {
    setBusy(true)
    setError(undefined)
    const owner = companies.find(entry => entry.id === values.companyId)
    try {
      if (user === undefined) {
        const created = await api<User>('/users', {
          method: 'POST',
          body: {
            username: values.username.trim(),
            displayName: values.displayName.trim(),
            employeeNo: values.employeeNo.trim(),
            companyId: values.companyId,
            ...departmentRef(owner, values.department),
            password: values.password,
            role: values.role,
            mustChangePassword: true,
          },
        })
        onSaved()
        modal.success({
          title: `已创建 ${created.displayName}（${created.username}）`,
          content: '请将初始密码安全地交给用户，首次登录时必须修改。',
        })
        return
      }
      const patch: Record<string, unknown> = {}
      if (values.displayName.trim() !== user.displayName) patch['displayName'] = values.displayName.trim()
      if (values.employeeNo.trim() !== user.employeeNo) patch['employeeNo'] = values.employeeNo.trim()
      if (values.role !== user.role) patch['role'] = values.role
      if (values.companyId !== user.companyId || values.department.trim() !== user.department) {
        Object.assign(patch, { companyId: values.companyId }, departmentRef(owner, values.department))
      }
      if (Object.keys(patch).length > 0) await api(userPath(user), { method: 'PATCH', body: patch })
      void message.success('用户资料已保存')
      onSaved()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Drawer
      title={user === undefined ? '新建用户' : '编辑用户'} width={520} open={target !== undefined} onClose={onClose}
      footer={(
        <div className="drawer-foot">
          <Button onClick={onClose}>取消</Button>
          <Button type="primary" loading={busy} onClick={() => { form.submit() }}>{user === undefined ? '创建用户' : '保存修改'}</Button>
        </div>
      )}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      <Form form={form} layout="vertical" onFinish={(values) => { void submit(values) }}>
        <h3 className="form-section">基本信息</h3>
        <Form.Item
          name="username" label="账号名" extra={user === undefined ? '登录账号，全局唯一，创建后不可修改。' : undefined}
          rules={[
            { required: true, whitespace: true, message: '请输入账号名' },
            { pattern: /^\S+$/u, message: '账号名不能包含空白字符' },
          ]}
        >
          <Input className="mono" disabled={user !== undefined} autoComplete="off" placeholder="如 zhangsan" />
        </Form.Item>
        <Form.Item name="displayName" label="用户名" rules={[{ required: true, whitespace: true, message: '请输入用户名' }]}>
          <Input placeholder="真实姓名或展示名称" autoComplete="off" />
        </Form.Item>
        <Form.Item name="employeeNo" label="工号" extra="全局唯一，按原样保存（保留前导零）。" rules={[{ required: true, whitespace: true, message: '请输入工号' }]}>
          <Input className="mono" placeholder="如 003821" autoComplete="off" />
        </Form.Item>
        <h3 className="form-section">所属组织</h3>
        <Form.Item name="companyId" label="公司" rules={[{ required: true, message: '请选择公司' }]}>
          <TreeSelect
            showSearch treeDefaultExpandAll treeData={treeData} treeNodeFilterProp="name" placeholder="选择所属单位"
            notFoundContent="没有匹配的单位" onChange={() => { form.setFieldValue('department', '') }}
          />
        </Form.Item>
        <Form.Item
          name="department" label="部门"
          extra={isNewDepartment ? `将在“${chosenCompany.name}”下新建部门“${typedDepartment.trim()}”。` : '可选择已有部门，或直接输入新部门名称。'}
          rules={[{ required: true, whitespace: true, message: '请选择或输入部门' }]}
        >
          <AutoComplete
            options={departmentOptions} disabled={chosenCompany === undefined}
            placeholder={chosenCompany === undefined ? '请先选择公司' : '选择或输入部门'}
            filterOption={(text, option) => option?.value.includes(text) === true}
          />
        </Form.Item>
        <Form.Item name="role" label="角色" rules={[{ required: true }]}><Select options={ROLE_OPTIONS} /></Form.Item>
        {user === undefined && (
          <>
            <Form.Item name="password" label="初始密码" rules={[{ required: true, message: '请输入或生成初始密码' }, { min: 8, message: '初始密码至少 8 位' }]}>
              <PasswordInput />
            </Form.Item>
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
