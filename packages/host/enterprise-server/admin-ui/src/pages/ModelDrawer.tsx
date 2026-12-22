import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Alert, App as AntApp, Button, Checkbox, Drawer, Empty, Form, Input, InputNumber, Radio, Space, Switch, Tag, Tree } from 'antd'
import { ApiOutlined, SearchOutlined } from '@ant-design/icons'
import {
  api, defaultModelDescription, errorText, isAutoModelDescription, isCrossOriginUpstreamChange, upstreamKeyPayload,
  type Capabilities, type Model, type ModelProbeInput, type ModelUpdateInput, type OrgCompany, type ProbeOutcome, type Visibility,
} from '../api.ts'
import { validateUrl } from '../gateway-url.ts'
import { allKeys, buildCompanyTree, filterTree, loadOrgTree, withDescendants, type CompanyNode } from '../org.ts'

const CONTEXT_PRESETS = [32, 64, 128, 200].map(size => ({ label: `${String(size)}K`, value: size * 1000 }))

interface ModelValues {
  id: string
  displayName?: string
  description?: string
  upstreamBaseUrl: string
  upstreamModel: string
  upstreamApiKey?: string
  clearUpstreamApiKey?: boolean
  contextLength: number
  maxOutputTokens?: number | null
  capabilities: Capabilities
  online: boolean
  visibility: Visibility
  companies?: string[]
}

/**
 * Company multi-select: parents and children are checked independently (`checkStrictly`), and
 * the per-node “含下属单位” helper only expands the explicit selection in the browser.
 */
export function CompanyPicker({ companies, value = [], onChange, id }: {
  companies: OrgCompany[]
  value?: string[]
  onChange?: (value: string[]) => void
  id?: string
}): ReactNode {
  const [search, setSearch] = useState('')
  const chosen = useMemo(() => new Set(value), [value])
  const names = useMemo(() => new Map(companies.map(company => [company.id, company.name])), [companies])

  const toggleBranch = (companyId: string): void => {
    const branch = withDescendants(companies, companyId)
    const every = branch.every(entry => chosen.has(entry))
    const next = new Set(chosen)
    for (const entry of branch) {
      if (every) next.delete(entry)
      else next.add(entry)
    }
    onChange?.([...next])
  }

  const tree = buildCompanyTree(companies, company => (
    <span className="org-node">
      <span className="org-node-name">{company.name}</span>
      {withDescendants(companies, company.id).length > 1 && (
        <Button
          type="link" size="small" className="org-node-extra" aria-label={`${company.name} 含下属单位`}
          onClick={(event) => { event.stopPropagation(); toggleBranch(company.id) }}
        >
          含下属单位
        </Button>
      )}
    </span>
  ))
  const visible = filterTree(tree, search)
  const selectedNames = value.map(entry => names.get(entry)).filter(name => name !== undefined)

  return (
    <div className="company-picker" id={id}>
      <div className="company-picker-bar">
        <Input allowClear size="small" prefix={<SearchOutlined />} placeholder="搜索单位名称" value={search} onChange={(event) => { setSearch(event.target.value) }} />
        <Button size="small" onClick={() => { onChange?.(companies.map(company => company.id)) }}>全选</Button>
        <Button size="small" onClick={() => { onChange?.([]) }}>清空</Button>
      </div>
      <div className="company-picker-tree">
        {visible.length === 0
          ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={companies.length === 0 ? '尚未创建单位' : '没有匹配的单位'} />
          : (
            <Tree<CompanyNode>
              checkable checkStrictly selectable={false} blockNode treeData={visible} expandedKeys={allKeys(visible)}
              checkedKeys={{ checked: value, halfChecked: [] }}
              onCheck={(keys) => { onChange?.((Array.isArray(keys) ? keys : keys.checked).map(String)) }}
            />
          )}
      </div>
      <div className="company-picker-summary">
        已选 {value.length} 个单位
        {selectedNames.length > 0 && <span className="muted">：{selectedNames.slice(0, 8).join('、')}{selectedNames.length > 8 ? ' 等' : ''}</span>}
      </div>
    </div>
  )
}

function initialValues(target: Model | 'new'): Partial<ModelValues> {
  if (target === 'new') {
    return { contextLength: 128_000, capabilities: { tools: true, image: false, reasoning: false }, online: true, visibility: 'all' }
  }
  return {
    id: target.id,
    displayName: target.displayName ?? '',
    description: target.description ?? '',
    upstreamBaseUrl: target.upstreamBaseUrl,
    upstreamModel: target.upstreamModel,
    contextLength: target.contextLength,
    maxOutputTokens: target.maxOutputTokens,
    capabilities: target.capabilities,
    online: target.status === 'online',
    visibility: target.visibility,
    companies: target.visibility === 'companies' ? target.grants : [],
  }
}

function requestBody(values: ModelValues, crossOrigin: boolean): ModelUpdateInput {
  return {
    displayName: values.displayName?.trim() ?? '',
    description: values.description?.trim() ?? '',
    upstreamBaseUrl: values.upstreamBaseUrl.trim(),
    upstreamModel: values.upstreamModel.trim(),
    contextLength: values.contextLength,
    // An empty field clears the stored limit.
    maxOutputTokens: values.maxOutputTokens ?? null,
    capabilities: values.capabilities,
    status: values.online ? 'online' : 'offline',
    visibility: values.visibility,
    grants: values.visibility === 'companies' ? values.companies ?? [] : [],
    ...upstreamKeyPayload(values.upstreamApiKey, values.clearUpstreamApiKey === true, crossOrigin),
  }
}

export function ModelDrawer({ target, onClose, onSaved }: {
  target: Model | 'new' | undefined
  onClose: () => void
  onSaved: () => void
}): ReactNode {
  const { message } = AntApp.useApp()
  const [form] = Form.useForm<ModelValues>()
  const [companies, setCompanies] = useState<OrgCompany[]>([])
  const [companiesError, setCompaniesError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [probing, setProbing] = useState(false)
  const [outcome, setOutcome] = useState<ProbeOutcome>()
  const [error, setError] = useState<string>()
  const model = target === 'new' ? undefined : target
  const visibility = Form.useWatch('visibility', form)
  const upstreamBaseUrl = Form.useWatch('upstreamBaseUrl', form)
  const clearUpstreamApiKey = Form.useWatch('clearUpstreamApiKey', form) === true
  // Moving the base URL to another origin would send the stored key to a new host.
  const isCrossOrigin = isCrossOriginUpstreamChange(model, upstreamBaseUrl)
  const keyCleared = isCrossOrigin && clearUpstreamApiKey
  const open = target !== undefined

  useEffect(() => {
    if (target === undefined) return undefined
    setError(undefined)
    setOutcome(undefined)
    setProbing(false)
    form.resetFields()
    form.setFieldsValue(initialValues(target))
    const controller = new AbortController()
    loadOrgTree(controller.signal).then(
      (list) => {
        setCompanies(list)
        setCompaniesError(undefined)
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setCompaniesError(errorText(cause))
      },
    )
    return () => { controller.abort() }
  }, [target, form])

  const probe = async (): Promise<void> => {
    try {
      await form.validateFields(model === undefined || (isCrossOrigin && !clearUpstreamApiKey)
        ? ['upstreamBaseUrl', 'upstreamModel', 'upstreamApiKey']
        : ['upstreamBaseUrl', 'upstreamModel'])
    } catch {
      return
    }
    const values = form.getFieldsValue()
    const body: ModelProbeInput = {
      upstreamBaseUrl: values.upstreamBaseUrl.trim(),
      upstreamModel: values.upstreamModel.trim(),
      ...upstreamKeyPayload(values.upstreamApiKey, values.clearUpstreamApiKey === true, isCrossOrigin),
    }
    setProbing(true)
    setOutcome(undefined)
    try {
      const path = model === undefined ? '/models/probe' : `/models/${encodeURIComponent(model.id)}/probe`
      const result = await api<ProbeOutcome>(path, { method: 'POST', body })
      if (result.ok && typeof result.supportsImage === 'boolean') {
        const currentDescription = String(form.getFieldValue('description') ?? '')
        const capabilities = form.getFieldValue('capabilities') as Capabilities | undefined
        form.setFieldsValue({
          capabilities: {
            ...(capabilities ?? { tools: true, image: false, reasoning: false }),
            image: result.supportsImage,
          },
          ...(isAutoModelDescription(currentDescription)
            ? { description: defaultModelDescription(result.supportsImage) }
            : {}),
        })
      }
      setOutcome(result)
    } catch (cause) {
      void message.error(errorText(cause))
    } finally {
      setProbing(false)
    }
  }

  const submit = async (values: ModelValues): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      if (model === undefined) await api('/models', { method: 'POST', body: { id: values.id.trim(), ...requestBody(values, false) } })
      else await api(`/models/${encodeURIComponent(model.id)}`, { method: 'PATCH', body: requestBody(values, isCrossOrigin) })
      void message.success(model === undefined ? '模型已创建' : '模型配置已保存')
      onSaved()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Drawer
      title={model === undefined ? '新建模型' : '编辑模型'} width={560} open={open} onClose={onClose}
      footer={(
        <div className="drawer-foot">
          <Button onClick={onClose}>取消</Button>
          <Button type="primary" loading={busy} onClick={() => { form.submit() }}>{model === undefined ? '创建模型' : '保存修改'}</Button>
        </div>
      )}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      <Form form={form} layout="vertical" scrollToFirstError onFinish={(values) => { void submit(values) }} onValuesChange={() => { setOutcome(undefined) }}>
        <h3 className="form-section">基础信息</h3>
        <Form.Item
          name="id" label="模型 ID" extra={model === undefined ? '客户端使用的标识，创建后不可修改。' : undefined}
          rules={[
            { required: true, message: '请输入模型 ID' },
            { pattern: /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u, message: '以字母或数字开头，仅可包含字母、数字与 . _ : / -' },
          ]}
        >
          <Input className="mono" disabled={model !== undefined} autoComplete="off" />
        </Form.Item>
        <Form.Item name="displayName" label="显示名称"><Input placeholder="留空时显示模型 ID" /></Form.Item>
        <Form.Item name="description" label="模型描述" extra="点击“测试上游连通性”可自动识别模型模态并回填默认描述，保存前可自由修改。">
          <Input.TextArea
            rows={2} maxLength={500} showCount
            placeholder="例如：多模态模型（支持文本、图片输入），适用于公文分析与看图问答；点击“测试连通性”可自动识别回填"
          />
        </Form.Item>
        <Form.Item name="online" label="上线状态" valuePropName="checked"><Switch checkedChildren="在线" unCheckedChildren="离线" /></Form.Item>

        <h3 className="form-section">上游网关</h3>
        <Form.Item name="upstreamBaseUrl" label="上游网关地址" rules={[{ required: true, message: '请输入上游网关地址' }, { validator: validateUrl }]} validateFirst>
          <Input className="mono" placeholder="http://网关地址/v1" autoComplete="off" />
        </Form.Item>
        <Form.Item name="upstreamModel" label="上游模型名" rules={[{ required: true, whitespace: true, message: '请输入上游模型名' }]}>
          <Input className="mono" autoComplete="off" />
        </Form.Item>
        <Form.Item
          name="upstreamApiKey" label="上游 API Key"
          dependencies={['upstreamBaseUrl', 'clearUpstreamApiKey']}
          extra={model === undefined
            ? undefined
            : isCrossOrigin
              ? keyCleared ? '保存后将清空原密钥，访问新上游时不携带鉴权信息。' : '网关地址已跨源变更，原密钥不会发送至新主机，请输入新密钥。'
              : `${model.hasUpstreamApiKey ? `当前密钥 ••••${model.upstreamKeyLast4 ?? ''}。` : ''}留空保持原密钥不变，输入新密钥则覆盖更新。`}
          rules={model === undefined
            ? [{ required: true, whitespace: true, message: '请输入上游 API Key' }]
            : isCrossOrigin && !clearUpstreamApiKey
              ? [{ required: true, whitespace: true, message: '跨源修改网关地址时必须输入新 API Key 或勾选清空原密钥' }]
              : []}
        >
          <Input.Password
            className="mono" autoComplete="new-password" disabled={keyCleared}
            placeholder={model === undefined || isCrossOrigin ? undefined : `••••${model.upstreamKeyLast4 ?? ''}`}
          />
        </Form.Item>
        {isCrossOrigin && (
          <>
            <Alert
              type="warning" showIcon style={{ marginBottom: 16 }}
              message="检测到上游网关地址已跨源变更。为防止原 API Key 泄露至新主机，请重新输入新密钥，或勾选下方“清空原密钥”。"
            />
            <Form.Item name="clearUpstreamApiKey" valuePropName="checked">
              <Checkbox
                onChange={(event) => {
                  if (event.target.checked) form.setFieldValue('upstreamApiKey', undefined)
                }}
              >
                清空原密钥（目标上游无需鉴权）
              </Checkbox>
            </Form.Item>
          </>
        )}
        <div className="probe">
          <Button icon={<ApiOutlined />} loading={probing} onClick={() => { void probe() }}>测试上游连通性</Button>
          {outcome !== undefined && (
            <Alert
              type={outcome.ok ? 'success' : 'error'} showIcon
              message={outcome.ok
                ? outcome.supportsImage === true
                  ? '连通正常 · 自动识别为多模态模型（支持：文本、图片）'
                  : outcome.supportsImage === false
                    ? '连通正常 · 自动识别为纯文本模型（支持：文本）'
                    : '连通正常'
                : outcome.detail}
              description={`${outcome.statusCode === null ? '' : `HTTP ${String(outcome.statusCode)}，`}耗时 ${String(outcome.latencyMs)} ms · ${outcome.detail}`}
            />
          )}
        </div>

        <h3 className="form-section">模型规格</h3>
        <Form.Item label="上下文长度" required>
          <Space wrap>
            <Form.Item name="contextLength" noStyle rules={[{ required: true, message: '请输入上下文长度' }]}>
              <InputNumber min={1} precision={0} step={1000} style={{ width: 150 }} suffix="tokens" />
            </Form.Item>
            {CONTEXT_PRESETS.map(preset => (
              <Button key={preset.value} size="small" onClick={() => { form.setFieldValue('contextLength', preset.value) }}>{preset.label}</Button>
            ))}
          </Space>
        </Form.Item>
        <Form.Item
          name="maxOutputTokens" label="最大输出长度" extra="留空表示不设置。"
        >
          <InputNumber min={1} precision={0} step={1000} style={{ width: 150 }} suffix="tokens" />
        </Form.Item>
        <Form.Item label="模型能力">
          <Space size={20}>
            <Form.Item name={['capabilities', 'tools']} valuePropName="checked" noStyle><Checkbox>工具调用</Checkbox></Form.Item>
            <Form.Item name={['capabilities', 'image']} valuePropName="checked" noStyle><Checkbox>图像理解</Checkbox></Form.Item>
            <Form.Item name={['capabilities', 'reasoning']} valuePropName="checked" noStyle><Checkbox>深度推理</Checkbox></Form.Item>
          </Space>
        </Form.Item>

        <h3 className="form-section">可见范围</h3>
        <Form.Item name="visibility">
          <Radio.Group
            optionType="button" buttonStyle="solid"
            options={[{ value: 'all', label: '全部单位可用' }, { value: 'companies', label: '指定单位可用' }]}
          />
        </Form.Item>
        {visibility === 'all' && <p className="muted">所有单位的已登录用户均可发现并使用该模型。</p>}
        {visibility === 'companies' && companiesError !== undefined && (
          <Alert type="warning" showIcon message={'组织架构加载失败：' + companiesError} style={{ marginBottom: 16 }} />
        )}
        {visibility === 'companies' && (
          <Form.Item
            name="companies" label={<>可用单位 <Tag className="label-tag">上下级单位独立勾选</Tag></>}
            extra="仅勾选的单位可用；上级单位不会自动包含下属单位，可用“含下属单位”一键勾选整支。"
            rules={[{ required: true, type: 'array', min: 1, message: '请至少选择一个单位' }]}
          >
            <CompanyPicker companies={companies} />
          </Form.Item>
        )}
      </Form>
    </Drawer>
  )
}
