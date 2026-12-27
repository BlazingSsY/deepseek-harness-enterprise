import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { copyText } from './clipboard.js'
import { packageUrl } from './catalog.js'
import Icon from './icons.jsx'

/**
 * Shared page state.
 * packages: normalized manifest map, or null while loading / when the service failed.
 */
export const PortalContext = createContext({
  packages: null,
  serviceError: false,
  loading: true,
  detection: { platform: null, os: 'unknown', label: '', note: '', browser: { id: 'other', name: '', engine: null } },
  downloadBase: '',
  preview: false,
  view: 'home',
  navigateView: () => false,
  manualTab: 'windows',
  setManualTab: () => {},
  notify: () => {},
})

export function usePortal() { return useContext(PortalContext) }

export function infoFor(ctx, id) {
  if (!ctx.packages) return { available: false, unknown: !ctx.loading }
  return ctx.packages[id] || { available: false }
}

/** Platform used for recommendations: the detected one, or Windows版 when the OS is not recognized. */
export function recommendedPlatform(detection) {
  return detection.platform || 'windows-x64'
}

/** Toast queue (one line, top-centre, aria-live). */
export function useToasts() {
  const [toasts, setToasts] = useState([])
  const seq = useRef(0)
  const notify = useCallback((text, tone) => {
    const id = ++seq.current
    setToasts(list => list.slice(-2).concat({ id, text, tone: tone || 'ok' }))
    setTimeout(() => setToasts(list => list.filter(t => t.id !== id)), 2400)
  }, [])
  return [toasts, notify]
}

export function ToastHost({ toasts }) {
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map(t => (
        <div key={t.id} className={'toast is-' + t.tone}>
          <Icon name={t.tone === 'error' ? 'alert' : 'check'} size={16} />
          <span>{t.text}</span>
        </div>
      ))}
    </div>
  )
}

export function SectionTitle({ children, aside, lead, as = 'h2' }) {
  const Heading = as === 'h1' ? 'h1' : 'h2'
  return (
    <div className="sec-head">
      <div className="sec-heading">
        <Heading className="sec-title">{children}</Heading>
        {lead ? <p className="sec-lead">{lead}</p> : null}
      </div>
      {aside ? <div className="sec-aside">{aside}</div> : null}
    </div>
  )
}

/**
 * Pill status badge with a leading 6px dot (state is never conveyed by color alone).
 * @param {{tone?: 'default'|'success'|'neutral'|'danger', children: any}} props
 */
export function StatusBadge({ tone = 'default', children }) {
  return (
    <span className={'badge is-' + tone}>
      <span className="badge-dot" aria-hidden="true" />
      <span>{children}</span>
    </span>
  )
}

/** Text copy button with inline "已复制" feedback. */
export function CopyButton({ text, label = '复制', doneLabel = '已复制', toast, className }) {
  const ctx = usePortal()
  const [done, setDone] = useState(false)
  const timer = useRef(0)
  useEffect(() => () => clearTimeout(timer.current), [])
  const onClick = () => {
    copyText(text).then(() => {
      setDone(true)
      if (toast) ctx.notify(toast, 'ok')
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setDone(false), 1800)
    }, () => ctx.notify('复制失败，请手动选择文本复制', 'error'))
  }
  return (
    <button type="button" className={'copy' + (done ? ' is-done' : '') + (className ? ' ' + className : '')} onClick={onClick}>
      {done ? doneLabel : label}
    </button>
  )
}

/** Single-line light command bar with a copy button. */
export function CommandBar({ command }) {
  return (
    <div className="cmd">
      <code className="cmd-text">{command}</code>
      <CopyButton text={command} label="复制命令" toast="已复制命令" />
    </div>
  )
}

/** Download link for a mounted package; in preview mode it only shows a toast. */
export function DownloadLink({ info, className, children }) {
  const ctx = usePortal()
  const href = packageUrl(info, ctx.downloadBase)
  const onClick = event => {
    if (!ctx.preview) return
    event.preventDefault()
    ctx.notify('设计预览：正式环境将直接下载 ' + info.filename, 'info')
  }
  return <a className={className} href={href} download={info.filename} title={info.filename} onClick={onClick}>{children}</a>
}
