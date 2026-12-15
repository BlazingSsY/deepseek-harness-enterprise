import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Alert, App as AntApp, Button, Checkbox, Drawer, Empty, Input, Segmented, Space, Spin, Switch, Tag, Tooltip } from 'antd'
import { AppstoreOutlined, ExportOutlined, SearchOutlined } from '@ant-design/icons'
import { api, errorText, type Model, type OrgCompany } from '../api.ts'
import { Mono } from '../components.tsx'
import { companyPath, withDescendants } from '../org.ts'
import { navigate } from '../router.ts'

/** Whether users of a company can discover the model, ignoring its online status. */
export function grantedTo(model: Model, companyId: string): boolean {
  return model.visibility === 'all' || model.grants.includes(companyId)
}

/** Online models available to a company. */
export function availableModels(models: readonly Model[], companyId: string): Model[] {
  return models.filter(model => model.status === 'online' && grantedTo(model, companyId))
}

export type EffectiveModelState = 'all' | 'narrowing' | 'granted' | 'ungranted'

/** Compute the effective display state of a model inside the company drawer. */
export function effectiveModelState(
  model: Model,
  granted: ReadonlySet<string>,
  narrowedAll: ReadonlySet<string>,
): EffectiveModelState {
  if (model.visibility === 'all') return narrowedAll.has(model.id) ? 'narrowing' : 'all'
  return granted.has(model.id) ? 'granted' : 'ungranted'
}

/** Whether a model will be usable by the edited company once current drawer changes are saved. */
export function isEnabledInDraft(
  model: Model,
  granted: ReadonlySet<string>,
  narrowedAll: ReadonlySet<string>,
): boolean {
  const state = effectiveModelState(model, granted, narrowedAll)
  return state === 'all' || state === 'granted'
}

/**
 * Compute initial scoped model IDs for a company when opening the drawer.
 * When `initialGrantedIds` is provided (e.g. immediately after creating a company with initial grants),
 * it is merged with any grants already reflected in `models` so stale snapshots never silently wipe grants.
 */
export function computeInitialGrantedIds(
  models: readonly Model[],
  companyId: string,
  initialGrantedIds?: readonly string[],
): Set<string> {
  const scopedIds = new Set(models.filter(model => model.visibility === 'companies').map(model => model.id))
  const result = new Set<string>()
  for (const model of models) {
    if (model.visibility === 'companies' && model.grants.includes(companyId)) result.add(model.id)
  }
  if (initialGrantedIds !== undefined) {
    for (const id of initialGrantedIds) {
      if (scopedIds.has(id)) result.add(id)
    }
  }
  return result
}

/** Human-readable excluded scope label for confirmation dialogs and alerts. */
export function excludedScopeLabel(companyName: string, applyToDescendants: boolean, descendantCount: number): string {
  return applyToDescendants && descendantCount > 0
    ? `${companyName} 及 ${String(descendantCount)} 家下属单位`
    : companyName
}

/** Dynamic row tag label for a pending narrowed `all`-visibility model. */
export function narrowingTagText(applyToDescendants: boolean, descendantCount: number): string {
  return applyToDescendants && descendantCount > 0
    ? `将排除本单位及 ${String(descendantCount)} 家下属单位`
    : '将排除本单位'
}

/** Whether saving requires an extra confirmation because narrowing scope expanded to descendants. */
export function needsDescendantNarrowConfirmation(
  applyToDescendants: boolean,
  descendantCount: number,
  narrowedAllCount: number,
): boolean {
  return applyToDescendants && descendantCount > 0 && narrowedAllCount > 0
}

/** Remaining companies that keep access when an `all`-visibility model is narrowed to exclude `excludedIds`. */
export function remainingCompaniesForNarrowing(
  companies: readonly OrgCompany[],
  excludedIds: readonly string[],
): OrgCompany[] {
  const excluded = new Set(excludedIds)
  return companies.filter(company => !excluded.has(company.id))
}

/** Models that would be left with zero granted companies after applying the current draft to `targetCompanyIds`. */
export function findOrphanedModels(
  models: readonly Model[],
  targetCompanyIds: readonly string[],
  granted: ReadonlySet<string>,
): Model[] {
  const targets = new Set(targetCompanyIds)
  return models.filter((model) => {
    if (model.visibility !== 'companies') return false
    if (granted.has(model.id)) return false
    const hadGrantOnTarget = model.grants.some(id => targets.has(id))
    if (!hadGrantOnTarget) return false
    const remaining = model.grants.filter(id => !targets.has(id))
    return remaining.length === 0
  })
}

/** Whether saving the drawer would change any model visibility or any target company's explicit grants. */
export function hasCompanyModelChanges(
  models: readonly Model[],
  targetCompanyIds: readonly string[],
  granted: ReadonlySet<string>,
  narrowedAll: ReadonlySet<string>,
  primaryCompanyId?: string,
  primaryBaseline?: ReadonlySet<string>,
): boolean {
  if (narrowedAll.size > 0) return true
  const scoped = models.filter(model => model.visibility === 'companies')
  for (const companyId of targetCompanyIds) {
    for (const model of scoped) {
      const had = companyId === primaryCompanyId && primaryBaseline !== undefined
        ? primaryBaseline.has(model.id)
        : model.grants.includes(companyId)
      const next = granted.has(model.id)
      if (had !== next) return true
    }
  }
  return false
}

export interface SaveExecutionResult {
  ok: boolean
  mutated: boolean
  succeededNarrowIds: string[]
  error?: unknown
}

/**
 * Execute multi-step narrowing PATCH requests followed by per-company PUT grant requests,
 * tracking partial mutations so the UI can sync server state if a later step fails.
 */
export async function executeCompanyModelSave(params: {
  narrowedIds: readonly string[]
  remainingCompanyIds: readonly string[]
  companyIdsToUpdate: readonly string[]
  nextScopedIds: readonly string[]
  patchModel: (modelId: string, remainingCompanyIds: readonly string[]) => Promise<unknown>
  putCompanyModels: (companyId: string, modelIds: readonly string[]) => Promise<unknown>
}): Promise<SaveExecutionResult> {
  let mutated = false
  const succeededNarrowIds: string[] = []
  try {
    for (const modelId of params.narrowedIds) {
      await params.patchModel(modelId, params.remainingCompanyIds)
      mutated = true
      succeededNarrowIds.push(modelId)
    }
    for (const companyId of params.companyIdsToUpdate) {
      await params.putCompanyModels(companyId, params.nextScopedIds)
      mutated = true
    }
    return { ok: true, mutated, succeededNarrowIds }
  } catch (error) {
    return { ok: false, mutated, succeededNarrowIds, error }
  }
}

type DrawerFilter = 'all' | 'enabled' | 'disabled'

/**
 * Company view of model availability: shows every model in one searchable, filterable list,
 * supports narrowing `all`-visibility models directly with confirmation, batch select/clear,
 * and optional propagation to descendant companies.
 */
export function CompanyModelsDrawer({
  company,
  companies,
  models,
  modelsLoaded = true,
  initialGrantedIds,
  onClose,
  onSaved,
  onPartialMutation,
}: {
  company: OrgCompany | undefined
  companies: OrgCompany[]
  models: Model[]
  modelsLoaded?: boolean
  initialGrantedIds?: readonly string[]
  onClose: () => void
  onSaved: () => void
  onPartialMutation?: () => void
}): ReactNode {
  const { message, modal } = AntApp.useApp()
  const [granted, setGranted] = useState<Set<string>>(new Set())
  const [baselineGranted, setBaselineGranted] = useState<Set<string>>(new Set())
  const [narrowedAll, setNarrowedAll] = useState<Set<string>>(new Set())
  const [applyToDescendants, setApplyToDescendants] = useState(false)
  const [filter, setFilter] = useState<DrawerFilter>('all')
  const [search, setSearch] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [seeded, setSeeded] = useState<string>()
  const open = company !== undefined

  // Seed only after `modelsLoaded` is true so an opening drawer during initial load never locks an empty set.
  if (company !== undefined && modelsLoaded && seeded !== company.id) {
    const initial = computeInitialGrantedIds(models, company.id, initialGrantedIds)
    setSeeded(company.id)
    setGranted(initial)
    setBaselineGranted(new Set(initial))
    setNarrowedAll(new Set())
    setApplyToDescendants(false)
    setFilter('all')
    setError(undefined)
    setSearch('')
  }
  useEffect(() => {
    if (company === undefined) setSeeded(undefined)
  }, [company])

  const branchIds = useMemo(
    () => (company === undefined ? [] : withDescendants(companies, company.id)),
    [companies, company],
  )
  const descendantCount = Math.max(0, branchIds.length - 1)
  const targetCompanyIds = useMemo(
    () => (company === undefined ? [] : applyToDescendants ? branchIds : [company.id]),
    [company, applyToDescendants, branchIds],
  )
  const remainingForNarrow = useMemo(
    () => remainingCompaniesForNarrowing(companies, targetCompanyIds),
    [companies, targetCompanyIds],
  )

  const scopedModels = useMemo(() => models.filter(model => model.visibility === 'companies'), [models])
  const allVisModels = useMemo(() => models.filter(model => model.visibility === 'all'), [models])
  const enabledCount = useMemo(
    () => models.filter(model => isEnabledInDraft(model, granted, narrowedAll)).length,
    [models, granted, narrowedAll],
  )
  const disabledCount = models.length - enabledCount

  const text = search.trim().toLowerCase()
  const listed = useMemo(() => {
    const rows = models.filter((model) => {
      const enabled = isEnabledInDraft(model, granted, narrowedAll)
      if (filter === 'enabled' && !enabled) return false
      if (filter === 'disabled' && enabled) return false
      if (text !== '') {
        const hit = model.id.toLowerCase().includes(text) || (model.displayName ?? '').toLowerCase().includes(text)
        if (!hit) return false
      }
      return true
    })
    // Show enabled models first, then alphabetically by ID so the list stays predictable.
    return rows.slice().sort((a, b) => {
      const aOn = isEnabledInDraft(a, granted, narrowedAll) ? 0 : 1
      const bOn = isEnabledInDraft(b, granted, narrowedAll) ? 0 : 1
      return aOn - bOn || a.id.localeCompare(b.id)
    })
  }, [models, filter, text, granted, narrowedAll])

  const ready = modelsLoaded && (company === undefined || seeded === company.id)
  const dirty = ready && company !== undefined && hasCompanyModelChanges(
    models, targetCompanyIds, granted, narrowedAll, company.id, baselineGranted,
  )
  const orphaned = !ready || company === undefined ? [] : findOrphanedModels(models, targetCompanyIds, granted)
  const invalidNarrow = narrowedAll.size > 0 && remainingForNarrow.length === 0

  const toggleScoped = (id: string, on: boolean): void => {
    if (busy) return
    setGranted((previous) => {
      const next = new Set(previous)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const toggleAllVisibility = (model: Model, on: boolean): void => {
    if (company === undefined || busy) return
    if (on) {
      setNarrowedAll((previous) => {
        const next = new Set(previous)
        next.delete(model.id)
        return next
      })
      return
    }
    const excludedLabel = excludedScopeLabel(company.name, applyToDescendants, descendantCount)
    if (remainingForNarrow.length === 0) {
      modal.warning({
        title: `无法仅排除 ${excludedLabel}`,
        content: '排除后系统中将没有其余单位保留该模型权限（指定单位可用至少需保留 1 家单位）。如需全局停用该模型，请前往模型目录将其下线。',
        okText: '前往模型目录',
        cancelText: '知道了',
        okCancel: true,
        onOk: () => { navigate('/admin/models?edit=' + encodeURIComponent(model.id)) },
      })
      return
    }
    modal.confirm({
      title: `对 ${excludedLabel} 关闭 ${model.id}？`,
      content: `该模型当前为“全部单位默认可用”。确认后，保存时将自动切换为“指定单位可用”，为其余 ${String(remainingForNarrow.length)} 家单位保留可用权限，仅排除 ${excludedLabel}。`,
      okText: '确认关闭',
      okButtonProps: { danger: true },
      onOk: () => {
        setNarrowedAll((previous) => {
          const next = new Set(previous)
          next.add(model.id)
          return next
        })
      },
    })
  }

  const selectAllConfigurable = (): void => {
    if (busy) return
    setGranted(new Set(scopedModels.map(model => model.id)))
    setNarrowedAll(new Set())
  }

  const clearScopedGrants = (): void => {
    if (busy) return
    setGranted(new Set())
  }

  const performSave = async (): Promise<void> => {
    if (company === undefined) return
    setBusy(true)
    setError(undefined)
    const remainingIds = remainingForNarrow.map(entry => entry.id)
    const narrowedIds = [...narrowedAll].sort()
    const nextScopedIds = [...granted].sort()
    const companyIdsToUpdate = targetCompanyIds.filter((cid) =>
      scopedModels.some((model) => {
        const had = cid === company.id ? baselineGranted.has(model.id) : model.grants.includes(cid)
        return had !== granted.has(model.id)
      }),
    )
    const result = await executeCompanyModelSave({
      narrowedIds,
      remainingCompanyIds: remainingIds,
      companyIdsToUpdate,
      nextScopedIds,
      patchModel: (modelId, grants) => api(`/models/${encodeURIComponent(modelId)}`, {
        method: 'PATCH',
        body: { visibility: 'companies', grants },
      }),
      putCompanyModels: (cid, modelIds) => api(companyPath(cid, '/models'), {
        method: 'PUT',
        body: { modelIds },
      }),
    })
    setBusy(false)
    if (result.ok) {
      const suffix = applyToDescendants && descendantCount > 0 ? `（已同步 ${String(descendantCount)} 家下属单位）` : ''
      void message.success(`已保存 ${company.name} 的可用模型${suffix}`)
      onSaved()
      return
    }
    if (result.succeededNarrowIds.length > 0) {
      setNarrowedAll((previous) => {
        const next = new Set(previous)
        for (const id of result.succeededNarrowIds) next.delete(id)
        return next
      })
    }
    if (result.mutated) {
      onPartialMutation?.()
      setError(`部分变更已保存，后续操作失败：${errorText(result.error)}。已刷新最新状态，请核对后重试。`)
    } else {
      setError(errorText(result.error))
    }
  }

  const handleSaveClick = (): void => {
    if (company === undefined || busy) return
    if (invalidNarrow) {
      setError('当前待收窄的全员模型在排除本单位及下属单位后没有剩余可授权单位，请取消勾选“同步应用到下属单位”或重新开启该模型。')
      return
    }
    if (needsDescendantNarrowConfirmation(applyToDescendants, descendantCount, narrowedAll.size)) {
      const excludedLabel = excludedScopeLabel(company.name, true, descendantCount)
      modal.confirm({
        title: `确认同步收窄并覆盖 ${String(descendantCount)} 家下属单位？`,
        content: `待收窄的全员模型（${[...narrowedAll].sort().join('、')}）将转为“指定单位可用”，仅保留其余 ${String(remainingForNarrow.length)} 家单位权限，同时排除 ${excludedLabel}；且这 ${String(descendantCount)} 家下属单位原有的指定模型授权将被当前配置覆盖。`,
        okText: '确认保存',
        okButtonProps: { danger: true },
        onOk: () => { void performSave() },
      })
      return
    }
    void performSave()
  }

  const allActiveCount = allVisModels.length - narrowedAll.size
  const grantedCountDelta = (model: Model): number => {
    let delta = 0
    for (const cid of targetCompanyIds) {
      const had = cid === company?.id ? baselineGranted.has(model.id) : model.grants.includes(cid)
      const next = granted.has(model.id)
      if (next && !had) delta += 1
      else if (!next && had) delta -= 1
    }
    return model.grants.length + delta
  }

  const handleClose = (): void => {
    if (!busy) onClose()
  }

  return (
    <Drawer
      title={company === undefined ? '调整可用模型' : `调整可用模型：${company.name}`} width={600} open={open}
      closable={!busy} maskClosable={!busy} keyboard={!busy} onClose={handleClose}
      footer={(
        <div className="drawer-foot">
          <span className="drawer-foot-note">
            {company === undefined || !ready
              ? ''
              : `预计可用 ${String(enabledCount)} / ${String(models.length)} 个（含全员默认 ${String(allActiveCount)} 个${narrowedAll.size > 0 ? `，待收窄 ${String(narrowedAll.size)} 个` : ''}）`}
          </span>
          <Button disabled={busy} onClick={handleClose}>取消</Button>
          <Button type="primary" loading={busy} disabled={!ready || !dirty || invalidNarrow} onClick={handleSaveClick}>保存</Button>
        </div>
      )}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} />}
      <p className="muted drawer-intro">
        集中管理该单位对全部模型的访问权限。关闭“全员可用”模型时将自动转为按单位授权并保留其他单位权限。
      </p>
      {invalidNarrow && (
        <Alert
          type="error" showIcon style={{ marginBottom: 12 }}
          message="排除本单位及下属单位后将无剩余可用单位，无法收窄全员模型。请取消“同步应用到下属单位”或重新开启对应模型。"
        />
      )}
      {applyToDescendants && descendantCount > 0 && !invalidNarrow && (
        <Alert
          type="warning" showIcon style={{ marginBottom: 12 }}
          message={`将同步覆盖 ${String(descendantCount)} 家下属单位原有的指定模型授权${narrowedAll.size > 0 ? `，并将本轮待收窄的 ${String(narrowedAll.size)} 个全员模型一并排除这 ${String(descendantCount)} 家下属单位（保留其余 ${String(remainingForNarrow.length)} 家单位）` : ''}。`}
        />
      )}
      {orphaned.length > 0 && (
        <Alert
          type="warning" showIcon style={{ marginBottom: 12 }}
          message={`关闭后以下模型将没有任何可用单位：${orphaned.map(model => model.id).join('、')}`}
        />
      )}
      {!ready
        ? <div className="panel-pad" style={{ textAlign: 'center' }}><Spin /></div>
        : (
          <>
            <div className="drawer-toolbar">
              <Segmented<DrawerFilter>
                value={filter} disabled={busy} onChange={setFilter}
                options={[
                  { value: 'all', label: `全部（${String(models.length)}）` },
                  { value: 'enabled', label: `可用（${String(enabledCount)}）` },
                  { value: 'disabled', label: `未授权（${String(disabledCount)}）` },
                ]}
              />
              <Input
                allowClear size="small" disabled={busy} prefix={<SearchOutlined />} placeholder="搜索模型 ID 或名称" value={search}
                onChange={(event) => { setSearch(event.target.value) }} style={{ width: 190 }}
              />
            </div>
            <div className="company-models-bulk">
              <Space size={8} wrap>
                <Tooltip title={narrowedAll.size > 0 ? '开启全部指定单位模型，并恢复待收窄的全员模型' : '勾选全部“指定单位可用”模型'}>
                  <Button
                    size="small"
                    disabled={busy || (scopedModels.every(model => granted.has(model.id)) && narrowedAll.size === 0)}
                    onClick={selectAllConfigurable}
                  >
                    全选可配（{scopedModels.length}）
                  </Button>
                </Tooltip>
                <Tooltip title={allVisModels.length > 0 ? '清空“指定单位可用”模型的本单位授权；全员默认可用模型需单独确认关闭' : undefined}>
                  <Button size="small" disabled={busy || granted.size === 0} onClick={clearScopedGrants}>
                    清空指定授权
                  </Button>
                </Tooltip>
              </Space>
              {descendantCount > 0 && (
                <Checkbox
                  checked={applyToDescendants} disabled={busy}
                  onChange={(event) => { setApplyToDescendants(event.target.checked) }}
                >
                  同步应用到下属单位（{descendantCount} 家）
                </Checkbox>
              )}
            </div>
            {listed.length === 0
              ? (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={models.length === 0 ? '模型目录暂无模型，请先前往模型目录新建模型' : '没有符合条件的模型'}
                >
                  {models.length === 0 && (
                    <Button type="primary" size="small" icon={<AppstoreOutlined />} onClick={() => { navigate('/admin/models?create=1') }}>
                      去新建模型
                    </Button>
                  )}
                </Empty>
              )
              : (
                <ul className="model-grant-list">
                  {listed.map((model) => {
                    const state = effectiveModelState(model, granted, narrowedAll)
                    const checked = state === 'all' || state === 'granted'
                    return (
                      <li key={model.id}>
                        <div className="stacked">
                          <Mono>{model.id}</Mono>
                          {model.displayName !== null && model.displayName !== '' && <small>{model.displayName}</small>}
                        </div>
                        <div className="model-grant-tags">
                          {model.status === 'offline' && <Tag>离线</Tag>}
                          {state === 'all' && <Tag color="blue">全员可用</Tag>}
                          {state === 'narrowing' && (
                            <Tooltip title={`保存后转为指定单位可用，保留其余 ${String(remainingForNarrow.length)} 家单位权限`}>
                              <Tag color="orange">{narrowingTagText(applyToDescendants, descendantCount)}</Tag>
                            </Tooltip>
                          )}
                          {state === 'granted' && (
                            <Tooltip title={`当前共 ${String(grantedCountDelta(model))} 家单位可用`}>
                              <Tag color="success">已授权（{grantedCountDelta(model)} 家）</Tag>
                            </Tooltip>
                          )}
                          {state === 'ungranted' && (
                            <Tooltip title={`当前共 ${String(grantedCountDelta(model))} 家单位可用`}>
                              <Tag>未授权（{grantedCountDelta(model)} 家）</Tag>
                            </Tooltip>
                          )}
                          <Tooltip title="在模型目录中编辑完整范围">
                            <Button
                              type="text" size="small" disabled={busy} icon={<ExportOutlined />} aria-label={`在模型目录编辑 ${model.id}`}
                              onClick={() => { navigate('/admin/models?edit=' + encodeURIComponent(model.id)) }}
                            />
                          </Tooltip>
                          <Switch
                            checked={checked} disabled={busy}
                            aria-label={`${model.id} 对本单位可用`}
                            onChange={(on) => {
                              if (model.visibility === 'all') toggleAllVisibility(model, on)
                              else toggleScoped(model.id, on)
                            }}
                          />
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
          </>
        )}
    </Drawer>
  )
}
