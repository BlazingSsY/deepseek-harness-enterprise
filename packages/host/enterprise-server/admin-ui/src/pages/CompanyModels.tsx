import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Alert, App as AntApp, Button, Drawer, Empty, Input, Segmented, Switch, Tag } from 'antd'
import { SearchOutlined } from '@ant-design/icons'
import { api, errorText, type Model, type OrgCompany } from '../api.ts'
import { Mono } from '../components.tsx'
import { navigate } from '../router.ts'
import { companyPath } from './OrgPanel.tsx'

/** Whether users of a company can discover the model, ignoring its online status. */
export function grantedTo(model: Model, companyId: string): boolean {
  return model.visibility === 'all' || model.grants.includes(companyId)
}

/** Online models available to a company. */
export function availableModels(models: readonly Model[], companyId: string): Model[] {
  return models.filter(model => model.status === 'online' && grantedTo(model, companyId))
}

type Scope = 'all' | 'companies'

/**
 * Company view of model availability: models open to every company are shown read-only,
 * company-scoped models toggle this company's grant, and saving replaces its grants.
 */
export function CompanyModelsDrawer({ company, models, onClose, onSaved }: {
  company: OrgCompany | undefined
  models: Model[]
  onClose: () => void
  onSaved: () => void
}): ReactNode {
  const { message } = AntApp.useApp()
  const [granted, setGranted] = useState<Set<string>>(new Set())
  const [scope, setScope] = useState<Scope>('companies')
  const [search, setSearch] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [seeded, setSeeded] = useState<string>()
  const open = company !== undefined

  // Seed from the opening company only; later model reloads must not discard unsaved switches.
  if (company !== undefined && seeded !== company.id) {
    setSeeded(company.id)
    setGranted(new Set(models.filter(model => model.visibility === 'companies' && model.grants.includes(company.id)).map(model => model.id)))
    setError(undefined)
    setSearch('')
  }
  useEffect(() => {
    if (company === undefined) setSeeded(undefined)
  }, [company])

  const text = search.trim().toLowerCase()
  const listed = useMemo(() => models
    .filter(model => model.visibility === scope)
    .filter(model => text === '' || model.id.toLowerCase().includes(text) || (model.displayName ?? '').toLowerCase().includes(text))
    .sort((a, b) => a.id.localeCompare(b.id)), [models, scope, text])
  const scoped = models.filter(model => model.visibility === 'companies')
  const original = new Set(scoped.filter(model => company !== undefined && model.grants.includes(company.id)).map(model => model.id))
  const dirty = scoped.some(model => granted.has(model.id) !== original.has(model.id))
  // Removing the only company of a scoped model leaves it usable by no one.
  const orphaned = scoped.filter(model => company !== undefined && original.has(model.id) && !granted.has(model.id)
    && model.grants.length === 1)

  const toggle = (id: string, on: boolean): void => {
    setGranted((previous) => {
      const next = new Set(previous)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const save = async (): Promise<void> => {
    if (company === undefined) return
    setBusy(true)
    setError(undefined)
    try {
      await api(companyPath(company.id, '/models'), { method: 'PUT', body: { modelIds: [...granted].sort() } })
      void message.success(`已保存 ${company.name} 的可用模型`)
      onSaved()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  const all = models.filter(model => model.visibility === 'all')
  return (
    <Drawer
      title={company === undefined ? '调整可用模型' : `调整可用模型：${company.name}`} width={560} open={open} onClose={onClose}
      footer={(
        <div className="drawer-foot">
          <span className="drawer-foot-note">
            {company === undefined ? '' : `可用 ${String(all.length + granted.size)} 个（含全部单位默认可用 ${String(all.length)} 个）`}
          </span>
          <Button onClick={onClose}>取消</Button>
          <Button type="primary" loading={busy} disabled={!dirty} onClick={() => { void save() }}>保存</Button>
        </div>
      )}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      <p className="muted drawer-intro">
        “指定单位可用”的模型可在此为本单位开启或关闭；“全部单位可用”的模型对所有单位默认开放，如需收窄范围请到模型目录调整。
      </p>
      {orphaned.length > 0 && (
        <Alert
          type="warning" showIcon style={{ marginBottom: 12 }}
          message={`关闭后以下模型将没有任何可用单位：${orphaned.map(model => model.id).join('、')}`}
        />
      )}
      <div className="drawer-toolbar">
        <Segmented<Scope>
          value={scope} onChange={setScope}
          options={[
            { value: 'companies', label: `指定单位可用（${String(scoped.length)}）` },
            { value: 'all', label: `全部单位可用（${String(all.length)}）` },
          ]}
        />
        <Input allowClear size="small" prefix={<SearchOutlined />} placeholder="搜索模型" value={search} onChange={(event) => { setSearch(event.target.value) }} style={{ width: 180 }} />
      </div>
      {listed.length === 0
        ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={scope === 'companies' ? '暂无指定单位可用的模型' : '暂无全部单位可用的模型'} />
        : (
          <ul className="model-grant-list">
            {listed.map(model => (
              <li key={model.id}>
                <div className="stacked">
                  <Mono>{model.id}</Mono>
                  {model.displayName !== null && model.displayName !== '' && <small>{model.displayName}</small>}
                </div>
                <div className="model-grant-tags">
                  {model.status === 'offline' && <Tag>离线</Tag>}
                  {model.visibility === 'all'
                    ? (
                      <>
                        <Tag color="blue">全部单位默认可用</Tag>
                        <Button
                          type="link" size="small"
                          onClick={() => { navigate('/admin/models?edit=' + encodeURIComponent(model.id)) }}
                        >
                          去调整范围
                        </Button>
                      </>
                    )
                    : <Tag color="gold">{`指定单位（${String(model.grants.length + (granted.has(model.id) && !original.has(model.id) ? 1 : 0) - (!granted.has(model.id) && original.has(model.id) ? 1 : 0))} 个）`}</Tag>}
                  <Switch
                    checked={model.visibility === 'all' || granted.has(model.id)} disabled={model.visibility === 'all'}
                    aria-label={`${model.id} 对本单位可用`}
                    onChange={(on) => { toggle(model.id, on) }}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
    </Drawer>
  )
}
