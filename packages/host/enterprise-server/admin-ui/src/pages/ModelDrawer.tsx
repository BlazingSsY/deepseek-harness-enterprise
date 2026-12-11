import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Alert, App as AntApp, Button, Checkbox, Drawer, Form, Input, InputNumber, Radio, Select, Space, Switch } from 'antd'
import { ApiOutlined } from '@ant-design/icons'
import { api, errorText, type Capabilities, type Model, type ProbeOutcome, type User, type Visibility } from '../api.ts'

const CONTEXT_PRESETS = [32, 64, 128, 200].map(size => ({ label: `${String(size)}K`, value: size * 1000 }))

interface ModelValues {
  id: string
  displayName?: string
  upstreamBaseUrl: string
  upstreamModel: string
  upstreamApiKey?: string
  contextLength: number
  maxOutputTokens?: number | null
  capabilities: Capabilities
  online: boolean
  visibility: Visibility
  departments?: string[]
  users?: string[]
}

/** The gateway address rules the server applies to probes and key rotation. */
function validateUrl(_: unknown, value?: string): Promise<void> {
  const url = URL.parse(value?.trim() ?? '')
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    return Promise.reject(new Error('请输入以 http:// 或 https:// 开头的地址'))
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return Promise.reject(new Error('地址不能包含账号、查询参数或片段'))
  }
  return Promise.resolve()
}

function initialValues(target: Model | 'new'): Partial<ModelValues> {
  if (target === 'new') {
    return { contextLength: 128_000, capabilities: { tools: true, image: false, reasoning: false }, online: true, visibility: 'all' }
  }
  return {
    id: target.id,
    displayName: target.displayName ?? '',
    upstreamBaseUrl: target.upstreamBaseUrl,
    upstreamModel: target.upstreamModel,
    contextLength: target.contextLength,
    maxOutputTokens: target.maxOutputTokens,
    capabilities: target.capabilities,
    online: target.status === 'online',
    visibility: target.visibility,
    departments: target.visibility === 'departments' ? target.grants : [],
    users: target.visibility === 'users' ? target.grants : [],
  }
}

function requestBody(values: ModelValues): Record<string, unknown> {
  const body: Record<string, unknown> = {
    displayName: values.displayName?.trim() ?? '',
    upstreamBaseUrl: values.upstreamBaseUrl.trim(),
    upstreamModel: values.upstreamModel.trim(),
    contextLength: values.contextLength,
    // An empty field clears the stored limit.
    maxOutputTokens: values.maxOutputTokens ?? null,
    capabilities: values.capabilities,
    status: values.online ? 'online' : 'offline',
    visibility: values.visibility,
    grants: values.visibility === 'departments' ? values.departments ?? [] : values.visibility === 'users' ? values.users ?? [] : [],
  }
  const key = values.upstreamApiKey?.trim() ?? ''
  if (key !== '') body['upstreamApiKey'] = key
  return body
}

export function ModelDrawer({ target, onClose, onSaved }: {
  target: Model | 'new' | undefined
  onClose: () => void
  onSaved: () => void
}): ReactNode {
  const { message } = AntApp.useApp()
  const [form] = Form.useForm<ModelValues>()
  const [users, setUsers] = useState<User[]>([])
  const [usersError, setUsersError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [probing, setProbing] = useState(false)
  const [outcome, setOutcome] = useState<ProbeOutcome>()
  const [error, setError] = useState<string>()
  const model = target === 'new' ? undefined : target
  const visibility = Form.useWatch('visibility', form)
  const open = target !== undefined

  useEffect(() => {
    if (target === undefined) return undefined
    setError(undefined)
    setOutcome(undefined)
    setProbing(false)
    form.resetFields()
    form.setFieldsValue(initialValues(target))
    const controller = new AbortController()
    api<User[]>('/users', { signal: controller.signal }).then(
      (list) => {
        setUsers(list)
        setUsersError(undefined)
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setUsersError(errorText(cause))
      },
    )
    return () => { controller.abort() }
  }, [target, form])

  const departmentOptions = useMemo(
    () => [...new Set(users.map(user => user.department).filter(value => value !== ''))].sort((a, b) => a.localeCompare(b, 'zh-CN')).map(value => ({ value, label: value })),
    [users],
  )
  // Grants store the account ID, so a renamed user keeps access.
  const userOptions = useMemo(
    () => users.map(user => ({ value: user.id, label: `${user.displayName}（${user.username}）` })),
    [users],
  )

  const probe = async (): Promise<void> => {
    try {
      await form.validateFields(model === undefined ? ['upstreamBaseUrl', 'upstreamModel', 'upstreamApiKey'] : ['upstreamBaseUrl', 'upstreamModel'])
    } catch {
      return
    }
    const values = form.getFieldsValue()
    const body: Record<string, string> = { upstreamBaseUrl: values.upstreamBaseUrl.trim(), upstreamModel: values.upstreamModel.trim() }
    const key = values.upstreamApiKey?.trim() ?? ''
    if (key !== '') body['upstreamApiKey'] = key
    setProbing(true)
    setOutcome(undefined)
    try {
      const path = model === undefined ? '/models/probe' : `/models/${encodeURIComponent(model.id)}/probe`
      setOutcome(await api<ProbeOutcome>(path, { method: 'POST', body }))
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
      if (model === undefined) await api('/models', { method: 'POST', body: { id: values.id.trim(), ...requestBody(values) } })
      else await api(`/models/${encodeURIComponent(model.id)}`, { method: 'PATCH', body: requestBody(values) })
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
      title={model === undefined ? '新建模型' : '编辑模型'} width={500} open={open} onClose={onClose}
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
          extra={model === undefined ? undefined : `${model.hasUpstreamApiKey ? `当前密钥 ••••${model.upstreamKeyLast4 ?? ''}。` : ''}留空保持原密钥不变，输入新密钥则覆盖更新。`}
          rules={model === undefined ? [{ required: true, whitespace: true, message: '请输入上游 API Key' }] : []}
        >
          <Input.Password className="mono" autoComplete="new-password" placeholder={model === undefined ? undefined : `••••${model.upstreamKeyLast4 ?? ''}`} />
        </Form.Item>
        <div className="probe">
          <Button icon={<ApiOutlined />} loading={probing} onClick={() => { void probe() }}>测试上游连通性</Button>
          {outcome !== undefined && (
            <Alert
              type={outcome.ok ? 'success' : 'error'} showIcon message={outcome.ok ? '连通正常' : outcome.detail}
              description={`${outcome.statusCode === null ? '' : `HTTP ${String(outcome.statusCode)}，`}耗时 ${String(outcome.latencyMs)} ms`}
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
            options={[{ value: 'all', label: '全员可见' }, { value: 'departments', label: '指定部门' }, { value: 'users', label: '指定人员' }]}
          />
        </Form.Item>
        {visibility !== 'all' && usersError !== undefined && <Alert type="warning" showIcon message={'用户列表加载失败：' + usersError} style={{ marginBottom: 16 }} />}
        {visibility === 'departments' && (
          <Form.Item name="departments" label="授权部门" extra="可选择已有部门，也可输入新部门名后按回车。" rules={[{ required: true, type: 'array', min: 1, message: '请至少选择一个部门' }]}>
            <Select mode="tags" options={departmentOptions} placeholder="选择或输入部门" />
          </Form.Item>
        )}
        {visibility === 'users' && (
          <Form.Item name="users" label="授权人员" rules={[{ required: true, type: 'array', min: 1, message: '请至少选择一名用户' }]}>
            <Select mode="multiple" options={userOptions} optionFilterProp="label" placeholder="按工号或姓名搜索" />
          </Form.Item>
        )}
      </Form>
    </Drawer>
  )
}
