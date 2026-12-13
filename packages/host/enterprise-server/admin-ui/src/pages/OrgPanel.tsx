import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Alert, App as AntApp, Button, Dropdown, Empty, Form, Input, InputNumber, Modal, Popconfirm, Space, Spin, Tree, TreeSelect,
} from 'antd'
import {
  ApartmentOutlined, ArrowDownOutlined, ArrowUpOutlined, DeleteOutlined, EditOutlined, MoreOutlined, PlusOutlined,
  ReloadOutlined, SearchOutlined,
} from '@ant-design/icons'
import { api, errorText, type OrgCompany, type OrgDepartment } from '../api.ts'
import { allKeys, buildCompanyTree, childrenIndex, filterTree, withDescendants, type CompanyNode } from '../org.ts'

export function companyPath(id: string, action = ''): string {
  return `/companies/${encodeURIComponent(id)}${action}`
}

/** Create or edit target of the company modal. */
export type CompanyEdit =
  | { kind: 'create'; parentId: string | null }
  | { kind: 'edit'; company: OrgCompany }

interface CompanyValues {
  name: string
  parentId?: string | null
  sortOrder?: number
}

/** Create, rename, reparent, or reorder one company. */
export function CompanyModal({ target, companies, onClose, onSaved }: {
  target: CompanyEdit | undefined
  companies: OrgCompany[]
  onClose: () => void
  onSaved: (company: { id: string }) => void
}): ReactNode {
  const { message } = AntApp.useApp()
  const [form] = Form.useForm<CompanyValues>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const editing = target?.kind === 'edit' ? target.company : undefined

  useEffect(() => {
    if (target === undefined) return
    setError(undefined)
    form.resetFields()
    form.setFieldsValue(target.kind === 'edit'
      ? { name: target.company.name, parentId: target.company.parentId, sortOrder: target.company.sortOrder }
      : { name: '', parentId: target.parentId, sortOrder: 0 })
  }, [target, form])

  // A company can never move under itself or one of its descendants.
  const blocked = useMemo(() => new Set(editing === undefined ? [] : withDescendants(companies, editing.id)), [companies, editing])
  const parentOptions = useMemo(() => {
    const disable = (nodes: CompanyNode[]): (CompanyNode & { disabled: boolean })[] =>
      nodes.map(node => ({ ...node, disabled: blocked.has(node.key), children: disable(node.children) }))
    return disable(buildCompanyTree(companies))
  }, [companies, blocked])

  const submit = async (values: CompanyValues): Promise<void> => {
    setBusy(true)
    setError(undefined)
    const body = { name: values.name.trim(), parentId: values.parentId ?? null, sortOrder: values.sortOrder ?? 0 }
    try {
      const saved = editing === undefined
        ? await api<{ id: string }>('/companies', { method: 'POST', body })
        : await api<{ id: string }>(companyPath(editing.id), { method: 'PATCH', body })
      void message.success(editing === undefined ? `已新建单位 ${body.name}` : '单位信息已保存')
      onSaved(saved)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={editing === undefined ? '新建单位' : `编辑单位：${editing.name}`} open={target !== undefined} width={480}
      okText={editing === undefined ? '创建' : '保存'} confirmLoading={busy} destroyOnHidden
      onCancel={onClose} onOk={() => { form.submit() }}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      <Form form={form} layout="vertical" preserve={false} onFinish={(values) => { void submit(values) }}>
        <Form.Item name="name" label="单位名称" rules={[{ required: true, whitespace: true, message: '请输入单位名称' }]}>
          <Input autoComplete="off" maxLength={120} placeholder="填写单位全称" />
        </Form.Item>
        <Form.Item name="parentId" label="上级单位" extra="留空表示作为顶层单位。">
          <TreeSelect
            allowClear showSearch treeDefaultExpandAll treeData={parentOptions} treeNodeFilterProp="name"
            placeholder="无（顶层单位）"
          />
        </Form.Item>
        <Form.Item name="sortOrder" label="同级排序" extra="数值越小越靠前。">
          <InputNumber precision={0} style={{ width: 160 }} />
        </Form.Item>
      </Form>
    </Modal>
  )
}

/** Departments of one company: create, rename, and delete with in-use protection. */
export function DepartmentsModal({ company, onClose, onChanged }: {
  company: OrgCompany | undefined
  onClose: () => void
  onChanged: () => void
}): ReactNode {
  const { message } = AntApp.useApp()
  const [name, setName] = useState('')
  const [renaming, setRenaming] = useState<{ id: string; name: string }>()
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    setName('')
    setRenaming(undefined)
    setError(undefined)
  }, [company?.id])

  const run = async (key: string, task: () => Promise<unknown>, done: string): Promise<boolean> => {
    setBusy(key)
    setError(undefined)
    try {
      await task()
      void message.success(done)
      onChanged()
      return true
    } catch (cause) {
      setError(errorText(cause))
      return false
    } finally {
      setBusy(undefined)
    }
  }

  if (company === undefined) return <Modal open={false} footer={null} />
  const create = async (): Promise<void> => {
    const text = name.trim()
    if (text === '') return
    if (await run('create', () => api(companyPath(company.id, '/departments'), { method: 'POST', body: { name: text } }), `已新建部门 ${text}`)) setName('')
  }
  const rename = async (department: OrgDepartment): Promise<void> => {
    const text = renaming?.name.trim() ?? ''
    if (text === '' || text === department.name) {
      setRenaming(undefined)
      return
    }
    const path = `/departments/${encodeURIComponent(department.id)}`
    if (await run('rename:' + department.id, () => api(path, { method: 'PATCH', body: { name: text } }), '部门名称已更新')) setRenaming(undefined)
  }

  return (
    <Modal title={`管理部门：${company.name}`} open width={520} footer={<Button onClick={onClose}>完成</Button>} onCancel={onClose}>
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} />}
      <Space.Compact style={{ width: '100%', marginBottom: 12 }}>
        <Input
          placeholder="输入新部门名称" value={name} maxLength={120} aria-label="新部门名称"
          onChange={(event) => { setName(event.target.value) }} onPressEnter={() => { void create() }}
        />
        <Button type="primary" icon={<PlusOutlined />} loading={busy === 'create'} disabled={name.trim() === ''} onClick={() => { void create() }}>新建部门</Button>
      </Space.Compact>
      {company.departments.length === 0
        ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该单位暂无部门" />
        : (
          <ul className="dept-list">
            {company.departments.map(department => (
              <li key={department.id}>
                {renaming?.id === department.id
                  ? (
                    <Input
                      size="small" autoFocus value={renaming.name} aria-label="部门名称" maxLength={120}
                      onChange={(event) => { setRenaming({ id: department.id, name: event.target.value }) }}
                      onPressEnter={() => { void rename(department) }}
                    />
                  )
                  : <span className="dept-name">{department.name}<span className="org-count">{department.userCount} 人</span></span>}
                <Space size={0}>
                  {renaming?.id === department.id
                    ? (
                      <>
                        <Button type="link" size="small" loading={busy === 'rename:' + department.id} onClick={() => { void rename(department) }}>保存</Button>
                        <Button type="link" size="small" onClick={() => { setRenaming(undefined) }}>取消</Button>
                      </>
                    )
                    : <Button type="link" size="small" icon={<EditOutlined />} onClick={() => { setRenaming({ id: department.id, name: department.name }) }}>重命名</Button>}
                  <Popconfirm
                    title={`删除部门 ${department.name}？`} okText="删除" okButtonProps={{ danger: true }}
                    description={department.userCount > 0 ? '该部门仍关联用户，需先迁移用户。' : undefined}
                    onConfirm={() => run('delete:' + department.id, () => api(`/departments/${encodeURIComponent(department.id)}`, { method: 'DELETE' }), `已删除部门 ${department.name}`)}
                  >
                    <Button type="link" size="small" danger icon={<DeleteOutlined />} loading={busy === 'delete:' + department.id}>删除</Button>
                  </Popconfirm>
                </Space>
              </li>
            ))}
          </ul>
        )}
    </Modal>
  )
}

/** Left organization tree: searchable company names with quick structure actions. */
export function OrgPanel({ companies, loading, selected, onSelect, onEdit, onDelete, onReload, onMoved }: {
  companies: OrgCompany[]
  loading: boolean
  selected: string | undefined
  onSelect: (id: string | undefined) => void
  onEdit: (target: CompanyEdit) => void
  onDelete: (company: OrgCompany) => void
  onReload: () => void
  onMoved: () => void
}): ReactNode {
  const { message } = AntApp.useApp()
  const [search, setSearch] = useState('')
  const [expanded, setExpanded] = useState<string[]>()
  const byId = useMemo(() => new Map(companies.map(company => [company.id, company])), [companies])
  const index = useMemo(() => childrenIndex(companies), [companies])

  const move = async (company: OrgCompany, offset: -1 | 1): Promise<void> => {
    const siblings = [...(index.get(company.parentId !== null && byId.has(company.parentId) ? company.parentId : '') ?? [])]
    const from = siblings.findIndex(entry => entry.id === company.id)
    const to = from + offset
    if (from < 0 || to < 0 || to >= siblings.length) return
    siblings.splice(to, 0, ...siblings.splice(from, 1))
    try {
      // Renumber the siblings so equal weights cannot hide the new order.
      for (const [position, entry] of siblings.entries()) {
        const sortOrder = position * 10
        if (entry.sortOrder !== sortOrder) await api(companyPath(entry.id), { method: 'PATCH', body: { sortOrder } })
      }
    } catch (cause) {
      void message.error(errorText(cause))
    }
    onMoved()
  }

  const tree = buildCompanyTree(companies, company => (
    <span className="org-node">
      <span className="org-node-name">{company.name}</span>
      <span className="org-count" title={`${String(company.userCount)} 名用户`}>{company.userCount}</span>
      <Dropdown
        trigger={['click']}
        menu={{
          items: [
            { key: 'child', icon: <PlusOutlined />, label: '新建下属单位' },
            { key: 'edit', icon: <EditOutlined />, label: '编辑单位' },
            { key: 'up', icon: <ArrowUpOutlined />, label: '上移' },
            { key: 'down', icon: <ArrowDownOutlined />, label: '下移' },
            { type: 'divider' },
            { key: 'delete', icon: <DeleteOutlined />, label: '删除单位', danger: true },
          ],
          onClick: ({ key, domEvent }) => {
            domEvent.stopPropagation()
            if (key === 'child') onEdit({ kind: 'create', parentId: company.id })
            else if (key === 'edit') onEdit({ kind: 'edit', company })
            else if (key === 'up' || key === 'down') void move(company, key === 'up' ? -1 : 1)
            else onDelete(company)
          },
        }}
      >
        <Button
          type="text" size="small" className="org-node-more" icon={<MoreOutlined />} aria-label={`${company.name} 更多操作`}
          onClick={(event) => { event.stopPropagation() }}
        />
      </Dropdown>
    </span>
  ))
  const visible = filterTree(tree, search)
  const expandedKeys = search.trim() !== '' ? allKeys(visible) : expanded ?? allKeys(tree)

  return (
    <aside className="org-panel" aria-label="组织架构">
      <div className="org-panel-head">
        <h2><ApartmentOutlined /> 组织架构</h2>
        <Space size={4}>
          <Button size="small" icon={<ReloadOutlined />} aria-label="刷新组织架构" onClick={onReload} />
          <Button size="small" type="primary" ghost icon={<PlusOutlined />} onClick={() => { onEdit({ kind: 'create', parentId: null }) }}>新建单位</Button>
        </Space>
      </div>
      <div className="org-panel-search">
        <Input allowClear size="small" prefix={<SearchOutlined />} placeholder="搜索单位名称" value={search} onChange={(event) => { setSearch(event.target.value) }} />
      </div>
      <button type="button" className={'org-all' + (selected === undefined ? ' is-active' : '')} onClick={() => { onSelect(undefined) }}>
        <span>全部用户</span>
        <span className="org-count">{companies.reduce((total, company) => total + company.userCount, 0)}</span>
      </button>
      <div className="org-panel-tree">
        {loading && companies.length === 0
          ? <Spin size="small" />
          : visible.length === 0
            ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={search.trim() === '' ? '尚未创建单位' : '没有匹配的单位'} />
            : (
              <Tree<CompanyNode>
                blockNode showLine={{ showLeafIcon: false }} treeData={visible} expandedKeys={expandedKeys}
                selectedKeys={selected === undefined ? [] : [selected]}
                onExpand={(keys) => { setExpanded(keys.map(String)) }}
                onSelect={(keys) => { onSelect(keys.length === 0 ? selected : String(keys[0])) }}
              />
            )}
      </div>
    </aside>
  )
}
