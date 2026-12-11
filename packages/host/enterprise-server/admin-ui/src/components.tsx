import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { Alert, Button, Input, Tag, Tooltip } from 'antd'
import { CopyOutlined, ThunderboltOutlined } from '@ant-design/icons'
import { errorText } from './api.ts'
import { copyText, generatePassword } from './format.ts'
import { navigate } from './router.ts'

export interface Loaded<T> {
  data: T | undefined
  error: string | undefined
  loading: boolean
  reload: () => void
}

/**
 * Load data for a page and keep the previous result visible while it reloads.
 * @param load - Request to run.
 * @param key - Identity of the request's inputs; a change reruns the request.
 */
export function useLoad<T>(load: (signal: AbortSignal) => Promise<T>, key = ''): Loaded<T> {
  const [state, setState] = useState<{ data: T | undefined; error: string | undefined; loading: boolean }>(
    { data: undefined, error: undefined, loading: true },
  )
  const [revision, setRevision] = useState(0)
  const latest = useRef(load)
  latest.current = load

  useEffect(() => {
    const controller = new AbortController()
    setState(previous => ({ ...previous, loading: true }))
    latest.current(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ data, error: undefined, loading: false })
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setState(previous => ({ ...previous, error: errorText(error), loading: false }))
      },
    )
    return () => { controller.abort() }
  }, [key, revision])

  const reload = useCallback(() => { setRevision(value => value + 1) }, [])
  return { ...state, reload }
}

export function LoadError({ loaded }: { loaded: Loaded<unknown> }): ReactNode {
  if (loaded.error === undefined) return null
  return (
    <Alert
      type="error" showIcon message={'加载失败：' + loaded.error}
      action={<Button size="small" onClick={loaded.reload}>重试</Button>}
    />
  )
}

export function Link({ to, children, className }: { to: string; children: ReactNode; className?: string }): ReactNode {
  const onClick = (event: MouseEvent): void => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) return
    event.preventDefault()
    navigate(to)
  }
  return <a href={to} onClick={onClick} className={className}>{children}</a>
}

export function PageHead({ title, note, actions }: { title: string; note?: ReactNode; actions?: ReactNode }): ReactNode {
  return (
    <header className="page-head">
      <div>
        <h1>{title}</h1>
        {note !== undefined && <p>{note}</p>}
      </div>
      {actions !== undefined && <div className="page-head-actions">{actions}</div>}
    </header>
  )
}

interface PanelProps {
  title?: ReactNode
  extra?: ReactNode
  /** Replaces title and extra while rows are selected. */
  batch?: ReactNode
  filters?: ReactNode
  flush?: boolean
  footer?: ReactNode
  children: ReactNode
}

/** One flat section: header bar, optional filter bar, and body. Panels never nest. */
export function Panel({ title, extra, batch, filters, flush = false, footer, children }: PanelProps): ReactNode {
  const hasBatch = batch !== undefined && batch !== null && batch !== false
  return (
    <section className={'panel' + (flush ? ' is-flush' : '')}>
      {hasBatch && <div className="panel-head is-batch">{batch}</div>}
      {!hasBatch && title !== undefined && (
        <div className="panel-head">
          <h2>{title}</h2>
          <div className="panel-extra">{extra}</div>
        </div>
      )}
      {filters !== undefined && <div className="panel-filters">{filters}</div>}
      <div className="panel-body">{children}</div>
      {footer !== undefined && <div className="panel-foot">{footer}</div>}
    </section>
  )
}

export interface Stat {
  label: string
  value: ReactNode
  total?: ReactNode
  badge?: ReactNode
  tone?: 'success' | 'warning' | 'error' | 'neutral'
  active?: boolean
  onClick: () => void
}

/** Full-width strip of clickable figures separated by thin dividers. */
export function StatStrip({ stats }: { stats: Stat[] }): ReactNode {
  return (
    <div className="stat-strip">
      {stats.map(stat => (
        <button key={stat.label} type="button" className={'stat' + (stat.active === true ? ' is-active' : '')} onClick={stat.onClick}>
          <span className="stat-label">{stat.label}</span>
          <span className="stat-value">
            {stat.value}
            {stat.total !== undefined && <small> / {stat.total}</small>}
          </span>
          <span className={'stat-badge tone-' + (stat.tone ?? 'neutral')}>{stat.badge}</span>
        </button>
      ))}
    </div>
  )
}

export function Mono({ children }: { children: ReactNode }): ReactNode {
  return <span className="mono">{children}</span>
}

export function KeyTail({ last4, present = true }: { last4: string | null; present?: boolean }): ReactNode {
  if (!present) return <Tag color="error">未配置</Tag>
  return <Mono>{'••••' + (last4 ?? '')}</Mono>
}

export function CopyButton({ text, label, primary = false }: { text: string; label: string; primary?: boolean }): ReactNode {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => { clearTimeout(timer.current) }, [])
  const run = async (): Promise<void> => {
    setState(await copyText(text) ? 'copied' : 'failed')
    clearTimeout(timer.current)
    timer.current = setTimeout(() => { setState('idle') }, 2000)
  }
  return (
    <Button type={primary ? 'primary' : 'default'} icon={<CopyOutlined />} disabled={text === ''} onClick={() => { void run() }}>
      {state === 'copied' ? '已复制' : state === 'failed' ? '复制失败，请手动选择' : label}
    </Button>
  )
}

/** Password form control with a strong random generator and a copy button. */
export function PasswordInput({ value = '', onChange, id }: {
  value?: string
  onChange?: (value: string) => void
  id?: string
}): ReactNode {
  const [visible, setVisible] = useState(false)
  return (
    <div className="password-input">
      <Input.Password
        {...(id === undefined ? {} : { id })}
        value={value} autoComplete="new-password" className="mono"
        visibilityToggle={{ visible, onVisibleChange: setVisible }}
        onChange={(event) => { onChange?.(event.target.value) }}
      />
      <Tooltip title="生成 16 位随机强密码">
        <Button icon={<ThunderboltOutlined />} onClick={() => { onChange?.(generatePassword()); setVisible(true) }}>随机生成</Button>
      </Tooltip>
      <CopyButton text={value} label="复制" />
    </div>
  )
}

export interface BatchResult<T> {
  done: number
  failures: { row: T; message: string }[]
}

/** Run one operation over many rows in order and report what succeeded. */
export async function runBatch<T>(rows: readonly T[], run: (row: T) => Promise<unknown>): Promise<BatchResult<T>> {
  const result: BatchResult<T> = { done: 0, failures: [] }
  for (const row of rows) {
    try {
      await run(row)
      result.done += 1
    } catch (error) {
      result.failures.push({ row, message: errorText(error) })
    }
  }
  return result
}
