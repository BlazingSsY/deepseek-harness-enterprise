import { useEffect, useState, type ReactNode } from 'react'
import { Alert, App as AntApp, Button, Form, Input, Modal } from 'antd'
import { AppstoreOutlined, HomeOutlined, KeyOutlined, LockOutlined, TeamOutlined, UserOutlined } from '@ant-design/icons'
import { ApiError, changePassword, checkHealth, errorText, login, logoutAdmin } from '../api.ts'
import logoMark from '../assets/logo-mark.png'
import { CENTER_NAME, CONSOLE_NAME } from '../brand.ts'
import { formatCountdown } from '../format.ts'
import { sessionNotice, startSession, useSession } from '../session.ts'

const HEALTH_INTERVAL_MS = 15_000

function useHealth(): boolean | undefined {
  const [healthy, setHealthy] = useState<boolean>()
  useEffect(() => {
    const controller = new AbortController()
    const check = async (): Promise<void> => {
      const ok = await checkHealth(controller.signal)
      if (!controller.signal.aborted) setHealthy(ok)
    }
    void check()
    const timer = setInterval(() => { void check() }, HEALTH_INTERVAL_MS)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [])
  return healthy
}

/** Seconds left until a deadline, ticking once per second. */
function useSecondsLeft(until: number): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    setNow(Date.now())
    if (until <= Date.now()) return undefined
    const timer = setInterval(() => {
      setNow(Date.now())
      if (Date.now() >= until) clearInterval(timer)
    }, 1000)
    return () => { clearInterval(timer) }
  }, [until])
  return Math.max(0, Math.ceil((until - now) / 1000))
}

export function LoginPage(): ReactNode {
  const session = useSession()
  const healthy = useHealth()
  useEffect(() => { document.title = `登录 - ${CENTER_NAME}` }, [])
  const tone = healthy === undefined ? 'neutral' : healthy ? 'success' : 'error'
  const text = healthy === undefined ? '正在检测服务状态' : healthy ? '服务运行正常' : '服务暂不可用'
  return (
    <div className="login">
      <header className="top login-top">
        <span className="top-brand">
          <img src={logoMark} alt="" width={32} height={32} />
          <span>{CONSOLE_NAME}</span>
        </span>
        <div className="top-actions">
          <a className="top-portal" href="/">
            <HomeOutlined aria-hidden="true" />
            <span>门户首页</span>
          </a>
        </div>
      </header>
      <div className="login-body">
        <section className="login-brand">
          <p className={'health tone-' + tone} role="status"><i />{text}</p>
          <h1>{CENTER_NAME}</h1>
          <p className="login-lead">统一管理企业用户、模型目录、接入密钥与运行参数。</p>
          <ul className="login-points">
            <li><TeamOutlined aria-hidden="true" /><span>组织架构与账号统一管理</span></li>
            <li><AppstoreOutlined aria-hidden="true" /><span>模型目录与按单位授权</span></li>
            <li><KeyOutlined aria-hidden="true" /><span>接入密钥、用量与审计追踪</span></li>
          </ul>
        </section>
        <main className="login-main">
          {session?.mustChangePassword === true ? <ForcedChange /> : <LoginForm />}
        </main>
      </div>
    </div>
  )
}

interface LoginValues {
  username: string
  password: string
}

function LoginForm(): ReactNode {
  const [form] = Form.useForm<LoginValues>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [lock, setLock] = useState({ username: '', until: 0 })
  const typed = Form.useWatch('username', form)
  const left = useSecondsLeft(lock.until)
  const locked = left > 0 && typed === lock.username
  const notice = sessionNotice()

  const submit = async (values: LoginValues): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      startSession(await login(values.username, values.password))
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === 'account_locked') {
        setLock({ username: values.username, until: Date.now() + (cause.retryAfterSeconds ?? 60) * 1000 })
      } else {
        setError(errorText(cause))
      }
      form.resetFields(['password'])
      setBusy(false)
    }
  }

  let alert: ReactNode = null
  if (locked) {
    alert = (
      <Alert
        type="error" showIcon message="账号已锁定"
        description={`连续输错密码次数过多，请在 ${formatCountdown(left)} 后重试，或联系其他管理员解锁。`}
      />
    )
  } else if (error !== undefined) {
    alert = <Alert type="error" showIcon message={error} />
  } else if (notice !== undefined) {
    alert = <Alert type="info" showIcon message={notice} />
  }

  return (
    <div className="login-card">
      <h2>管理员登录</h2>
      <p className="muted">请使用管理员账号登录。</p>
      {alert}
      <Form form={form} layout="vertical" size="large" requiredMark={false} onFinish={(values) => { void submit(values) }}>
        <Form.Item name="username" label="账号名" rules={[{ required: true, whitespace: true, message: '请输入管理员账号名' }]}>
          <Input prefix={<UserOutlined />} placeholder="请输入管理员账号名" autoComplete="username" autoFocus />
        </Form.Item>
        <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码' }]}>
          <Input.Password prefix={<LockOutlined />} autoComplete="current-password" />
        </Form.Item>
        <Button type="primary" htmlType="submit" block loading={busy} disabled={locked}>
          {locked ? `请等待 ${formatCountdown(left)}` : '登录'}
        </Button>
      </Form>
    </div>
  )
}

interface ChangeValues {
  oldPassword: string
  newPassword: string
  confirm: string
}

function ChangePasswordFields(): ReactNode {
  return (
    <>
      <Form.Item name="oldPassword" label="当前密码" rules={[{ required: true, message: '请输入当前密码' }]}>
        <Input.Password autoComplete="current-password" />
      </Form.Item>
      <Form.Item
        name="newPassword" label="新密码" dependencies={['oldPassword']} extra="至少 8 位，建议混合大小写字母、数字与符号。"
        rules={[
          { required: true, message: '请输入新密码' },
          { min: 8, message: '新密码至少 8 位' },
          ({ getFieldValue }) => ({
            validator: (_, value?: string) => value !== undefined && value !== '' && value === getFieldValue('oldPassword')
              ? Promise.reject(new Error('新密码不能与当前密码相同'))
              : Promise.resolve(),
          }),
        ]}
      >
        <Input.Password autoComplete="new-password" />
      </Form.Item>
      <Form.Item
        name="confirm" label="确认新密码" dependencies={['newPassword']}
        rules={[
          { required: true, message: '请再次输入新密码' },
          ({ getFieldValue }) => ({
            validator: (_, value?: string) => value === getFieldValue('newPassword')
              ? Promise.resolve()
              : Promise.reject(new Error('两次输入的新密码不一致')),
          }),
        ]}
      >
        <Input.Password autoComplete="new-password" />
      </Form.Item>
    </>
  )
}

/** Explain a rejected change; a wrong old password counts toward the login lock. */
function changeError(error: unknown): string {
  if (!(error instanceof ApiError)) return errorText(error)
  if (error.code === 'invalid_credentials') return '当前密码不正确'
  if (error.code === 'account_locked') return `账号已锁定，请在 ${formatCountdown(error.retryAfterSeconds ?? 60)} 后重试`
  return error.message
}

/** Submit state shared by the forced and voluntary password changes. */
function useChangePassword(onDone: () => void) {
  const { message } = AntApp.useApp()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const submit = async (values: ChangeValues): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      startSession(await changePassword(values.oldPassword, values.newPassword))
      void message.success('密码已修改')
      onDone()
    } catch (cause) {
      setError(changeError(cause))
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, submit, clear: () => { setError(undefined) } }
}

function ForcedChange(): ReactNode {
  const session = useSession()
  const { busy, error, submit } = useChangePassword(() => undefined)
  return (
    <div className="login-card">
      <h2>设置新密码</h2>
      <p className="muted">
        {session?.passwordChangeReason === 'expired'
          ? '您的密码已超过有效期，需要先修改密码才能继续。'
          : '首次登录或密码被重置后，需要先修改密码才能继续。'}
      </p>
      {error !== undefined && <Alert type="error" showIcon message={error} />}
      <Form<ChangeValues> layout="vertical" size="large" requiredMark={false} onFinish={(values) => { void submit(values) }}>
        <ChangePasswordFields />
        <Button type="primary" htmlType="submit" block loading={busy}>保存并进入后台</Button>
        <Button type="link" block onClick={() => { void logoutAdmin() }}>返回登录</Button>
      </Form>
    </div>
  )
}

export function ChangePasswordModal({ open, onClose }: { open: boolean; onClose: () => void }): ReactNode {
  const [form] = Form.useForm<ChangeValues>()
  const { busy, error, submit, clear } = useChangePassword(onClose)
  return (
    <Modal
      title="修改密码" open={open} onCancel={onClose} onOk={() => { form.submit() }} confirmLoading={busy} okText="保存新密码"
      width={440} destroyOnHidden afterClose={clear}
    >
      {error !== undefined && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} />}
      <Form form={form} preserve={false} layout="vertical" requiredMark={false} onFinish={(values) => { void submit(values) }}>
        <ChangePasswordFields />
      </Form>
    </Modal>
  )
}
