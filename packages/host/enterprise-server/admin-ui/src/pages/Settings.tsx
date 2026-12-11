import { useEffect, useState, type ReactNode } from 'react'
import { App as AntApp, Button, InputNumber, Select, Skeleton, Space } from 'antd'
import { ApiError, api, errorText, type Overview, type RuntimeSettings } from '../api.ts'
import { LoadError, PageHead, Panel, useLoad } from '../components.tsx'
import { formatDuration } from '../format.ts'
import { setLeaveGuard } from '../router.ts'

type Field = keyof RuntimeSettings

const TIMEOUT_MIN = 5_000
const TIMEOUT_MAX = 600_000

const UNITS = [{ value: 86_400, label: '天' }, { value: 3600, label: '小时' }, { value: 60, label: '分钟' }, { value: 1, label: '秒' }]

function bestUnit(seconds: number): number {
  return UNITS.find(unit => seconds >= unit.value && seconds % unit.value === 0)?.value ?? 1
}

/** Seconds entered in the unit the administrator finds natural. */
function DurationInput({ value, onChange, label }: {
  value: number | null
  onChange: (value: number | null) => void
  label: string
}): ReactNode {
  const [unit, setUnit] = useState(() => bestUnit(value ?? 1))
  return (
    <Space.Compact>
      <InputNumber
        min={1} precision={0} aria-label={label} style={{ width: 120 }}
        value={value === null ? null : Math.round(value / unit)}
        onChange={(next) => { onChange(next === null ? null : next * unit) }}
      />
      <Select
        aria-label={label + '单位'} value={unit} options={UNITS} style={{ width: 84 }}
        onChange={(next: number) => {
          setUnit(next)
          // Keep the displayed number exact: round the duration to the new unit.
          if (value !== null) onChange(Math.max(1, Math.round(value / next)) * next)
        }}
      />
    </Space.Compact>
  )
}

function SettingRow({ title, note, error, children }: {
  title: string
  note: ReactNode
  error?: string | undefined
  children: ReactNode
}): ReactNode {
  return (
    <div className="setting">
      <div><strong>{title}</strong><p>{note}</p></div>
      <div className="setting-control">{children}{error !== undefined && <p className="field-error" role="alert">{error}</p>}</div>
    </div>
  )
}

export function SettingsPage(): ReactNode {
  const settings = useLoad(signal => api<RuntimeSettings>('/settings', { signal }))
  const overview = useLoad(signal => api<Overview>('/overview', { signal }))
  const [saved, setSaved] = useState<RuntimeSettings>()
  const loaded = saved ?? settings.data

  return (
    <div className="page page-form">
      <PageHead title="运行参数" note="保存后立即生效，无需重启服务。" />
      <LoadError loaded={settings} />
      {loaded === undefined && settings.loading && <Panel><Skeleton active /></Panel>}
      {loaded !== undefined && (
        <SettingsForm
          // A save replaces the baseline and remounts the fields on it.
          key={JSON.stringify(loaded)} initial={loaded} onSaved={setSaved}
        >
          <Sessions active={overview.data?.counts.refreshTokens.active} onPruned={overview.reload} />
        </SettingsForm>
      )}
    </div>
  )
}

function SettingsForm({ initial, onSaved, children }: {
  initial: RuntimeSettings
  onSaved: (settings: RuntimeSettings) => void
  children: ReactNode
}): ReactNode {
  const { message, modal } = AntApp.useApp()
  const [values, setValues] = useState<Record<Field, number | null>>({ ...initial })
  const [generation, setGeneration] = useState(0)
  const [busy, setBusy] = useState(false)
  const [serverError, setServerError] = useState<{ field: string; message: string }>()
  const changed = (Object.keys(initial) as Field[]).filter(field => values[field] !== initial[field])
  const dirty = changed.length > 0

  useEffect(() => {
    if (!dirty) return undefined
    const warn = (event: BeforeUnloadEvent): void => { event.preventDefault() }
    window.addEventListener('beforeunload', warn)
    setLeaveGuard((proceed) => {
      modal.confirm({
        title: '放弃未保存的修改？', content: '离开后，当前修改将丢失。', okText: '放弃并离开', okButtonProps: { danger: true }, cancelText: '继续编辑',
        onOk: () => {
          setLeaveGuard(undefined)
          proceed()
        },
      })
    })
    return () => {
      window.removeEventListener('beforeunload', warn)
      setLeaveGuard(undefined)
    }
  }, [dirty, modal])

  const errorOf = (field: Field): string | undefined => {
    const value = values[field]
    if (value === null) return '请输入数值'
    if (field === 'upstreamTimeoutMs' && (value < TIMEOUT_MIN || value > TIMEOUT_MAX)) return '请输入 5000 至 600000 之间的毫秒数'
    return serverError?.field === field ? serverError.message : undefined
  }
  const invalid = changed.some(field => errorOf(field) !== undefined && serverError?.field !== field)

  const set = (field: Field) => (value: number | null): void => {
    setServerError(undefined)
    setValues(previous => ({ ...previous, [field]: value }))
  }

  const discard = (): void => {
    setValues({ ...initial })
    setServerError(undefined)
    // Duration fields re-derive their display unit from the restored value.
    setGeneration(value => value + 1)
  }

  const save = async (): Promise<void> => {
    setBusy(true)
    try {
      const patch = Object.fromEntries(changed.map(field => [field, values[field]]))
      const next = await api<RuntimeSettings>('/settings', { method: 'PATCH', body: patch })
      setLeaveGuard(undefined)
      onSaved(next)
      void message.success('配置已保存并生效')
    } catch (error) {
      if (error instanceof ApiError && error.field !== undefined) setServerError({ field: error.field, message: error.message })
      else void message.error(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  const duration = (field: Field, label: string): ReactNode =>
    <DurationInput key={generation} value={values[field]} onChange={set(field)} label={label} />

  return (
    <>
      <Panel title="认证与防爆破">
        <SettingRow title="登录失败锁定阈值" note="连续输错密码达到该次数后锁定账号。" error={errorOf('lockThreshold')}>
          <InputNumber aria-label="登录失败锁定阈值" min={1} precision={0} value={values.lockThreshold} onChange={set('lockThreshold')} addonAfter="次" style={{ width: 160 }} />
        </SettingRow>
        <SettingRow title="账号锁定时长" note={`锁定后 ${formatDuration(values.lockSeconds ?? 0)} 自动解锁。`} error={errorOf('lockSeconds')}>
          {duration('lockSeconds', '账号锁定时长')}
        </SettingRow>
      </Panel>
      <Panel title="登录令牌">
        <SettingRow title="访问令牌有效期" note="同时决定管理后台的单次登录时长。" error={errorOf('accessTtlSeconds')}>
          {duration('accessTtlSeconds', '访问令牌有效期')}
        </SettingRow>
        <SettingRow title="刷新令牌有效期" note="客户端超过该时长未使用，需要重新登录。" error={errorOf('refreshTtlSeconds')}>
          {duration('refreshTtlSeconds', '刷新令牌有效期')}
        </SettingRow>
      </Panel>
      <Panel title="模型网关">
        <SettingRow title="上游空闲超时" note={`上游超过 ${formatDuration((values.upstreamTimeoutMs ?? 0) / 1000)}无响应则中断请求，可设 5000 至 600000 毫秒。`} error={errorOf('upstreamTimeoutMs')}>
          <InputNumber aria-label="上游空闲超时" min={1} precision={0} step={1000} value={values.upstreamTimeoutMs} onChange={set('upstreamTimeoutMs')} addonAfter="毫秒" style={{ width: 204 }} />
        </SettingRow>
      </Panel>
      {children}
      {dirty && (
        <div className="save-bar" role="status">
          <span>有未保存的配置变更</span>
          <Space>
            <Button disabled={busy} onClick={discard}>放弃修改</Button>
            <Button type="primary" loading={busy} disabled={invalid} onClick={() => { void save() }}>保存并立即生效</Button>
          </Space>
        </div>
      )}
    </>
  )
}

function Sessions({ active, onPruned }: { active: number | undefined; onPruned: () => void }): ReactNode {
  const { message } = AntApp.useApp()
  const [busy, setBusy] = useState(false)
  const prune = async (): Promise<void> => {
    setBusy(true)
    try {
      const result = await api<{ prunedCount: number; activeCount: number }>('/sessions/prune', { method: 'POST', body: {} })
      void message.success(`已清理 ${String(result.prunedCount)} 个令牌，剩余有效 ${String(result.activeCount)} 个`)
      onPruned()
    } catch (error) {
      void message.error(errorText(error))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Panel title="会话维护">
      <SettingRow title={`有效刷新令牌 ${active === undefined ? '—' : String(active)} 个`} note="清理不影响仍在使用的登录。">
        <Button loading={busy} onClick={() => { void prune() }}>立即清理已过期/已吊销刷新令牌</Button>
      </SettingRow>
    </Panel>
  )
}
