import { useState, type ReactNode } from 'react'
import { Alert, App as AntApp, Checkbox, Form, Input, Modal } from 'antd'
import { api, errorText, type Model } from '../api.ts'
import { Mono } from '../components.tsx'
import { gatewayOf } from '../format.ts'

/** Models whose upstream key is replaced: a whole gateway or an explicit list. */
export type RotateTarget = { kind: 'gateway'; url: string; models: Model[] } | { kind: 'models'; models: Model[] }

interface RotateValues {
  upstreamApiKey: string
  probeFirst: boolean
}

export function RotateKeyModal({ target, onClose, onSaved }: {
  target: RotateTarget | undefined
  onClose: () => void
  onSaved: () => void
}): ReactNode {
  const { message } = AntApp.useApp()
  const [form] = Form.useForm<RotateValues>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const models = target?.models ?? []
  const gateways = new Set(models.map(model => gatewayOf(model.upstreamBaseUrl)))

  const submit = async (values: RotateValues): Promise<void> => {
    if (target === undefined) return
    setBusy(true)
    setError(undefined)
    try {
      const selection = target.kind === 'gateway' ? { upstreamBaseUrl: target.url } : { modelIds: models.map(model => model.id) }
      const result = await api<{ updated: number }>('/models/rotate-upstream-key', {
        method: 'POST', body: { ...selection, upstreamApiKey: values.upstreamApiKey.trim(), probeFirst: values.probeFirst },
      })
      void message.success(`已更新 ${String(result.updated)} 个模型的上游 Key`)
      onSaved()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="更换上游 API Key" open={target !== undefined} width={520} okText={`更新 ${String(models.length)} 个模型`} confirmLoading={busy}
      destroyOnHidden onCancel={onClose} onOk={() => { form.submit() }} afterClose={() => { setError(undefined) }}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      {gateways.size > 1 && (
        <Alert
          type="warning" showIcon style={{ marginBottom: 16 }} message={`所选模型属于 ${String(gateways.size)} 个不同网关`}
          description="它们将使用同一把新密钥，且更新前只测试首个模型。请确认所有网关都接受该密钥。"
        />
      )}
      <dl className="facts" style={{ marginBottom: 16 }}>
        <div><dt>上游网关</dt><dd>{[...gateways].map(url => <div key={url}><Mono>{url}</Mono></div>)}</dd></div>
        <div><dt>涉及模型</dt><dd><Mono>{models.map(model => model.id).join('、')}</Mono></dd></div>
      </dl>
      <Form form={form} preserve={false} layout="vertical" initialValues={{ probeFirst: true }} onFinish={(values) => { void submit(values) }}>
        <Form.Item name="upstreamApiKey" label="新的上游 API Key" rules={[{ required: true, whitespace: true, message: '请输入新的上游 API Key' }]}>
          <Input.Password className="mono" autoComplete="new-password" />
        </Form.Item>
        <Form.Item name="probeFirst" valuePropName="checked" noStyle><Checkbox>更新前先测通上游（未通过则不做修改）</Checkbox></Form.Item>
      </Form>
    </Modal>
  )
}
