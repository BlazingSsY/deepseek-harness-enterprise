import { useCallback, useEffect, useMemo, useState } from 'react'
import { PortalContext, ToastHost, useToasts } from './ui.jsx'
import Header from './Header.jsx'
import Hero from './Hero.jsx'
import Features from './Features.jsx'
import Environment from './Environment.jsx'
import Downloads from './Downloads.jsx'
import Ecosystem from './Ecosystem.jsx'
import Manual from './Manual.jsx'

const HOME_TITLE = '机载Harness办公助手 · 企业内网门户'
const ECOSYSTEM_TITLE = '技能与插件生态 · 机载Harness办公助手'
const ECOSYSTEM_PATH_RE = /^\/ecosystem\/?$/

function isLocalViewMode(preview) {
  return preview || (typeof window !== 'undefined' && window.location && window.location.protocol === 'file:')
}

function resolveInitialView(preview, initialView) {
  if (initialView === 'ecosystem' || initialView === 'home') return initialView
  if (!isLocalViewMode(preview) && typeof window !== 'undefined' && window.location) {
    return ECOSYSTEM_PATH_RE.test(window.location.pathname) ? 'ecosystem' : 'home'
  }
  return 'home'
}

const KEYBOARD_NAV_KEYS = { Tab: 1, ArrowLeft: 1, ArrowRight: 1, ArrowUp: 1, ArrowDown: 1 }

/**
 * Keyboard-modality flag for Chromium 83 (no :focus-visible): `html.kb-nav` is set while the visitor
 * navigates with the keyboard, so focus rings appear for Tab / arrow keys but never after a mouse click.
 */
function useKeyboardModality() {
  useEffect(() => {
    const root = document.documentElement
    const onKey = event => { if (KEYBOARD_NAV_KEYS[event.key]) root.classList.add('kb-nav') }
    const onPointer = () => root.classList.remove('kb-nav')
    const pointerEvents = ['mousedown', 'pointerdown', 'touchstart']
    document.addEventListener('keydown', onKey, true)
    pointerEvents.forEach(name => document.addEventListener(name, onPointer, true))
    return () => {
      document.removeEventListener('keydown', onKey, true)
      pointerEvents.forEach(name => document.removeEventListener(name, onPointer, true))
    }
  }, [])
}

/**
 * Whole portal page (home at `/` or standalone ecosystem page at `/ecosystem`).
 * @param {{packages: object|null, serviceError: boolean, loading: boolean, detection: object, downloadBase?: string, preview?: boolean, view?: 'home'|'ecosystem', onViewChange?: function}} props
 */
export default function Portal({
  packages,
  serviceError,
  loading,
  detection,
  downloadBase = '',
  preview = false,
  previewSkills = null,
  previewPluginCount = null,
  view: controlledView = null,
  onViewChange = null,
}) {
  const [manualTab, setManualTab] = useState(detection.os === 'linux' && detection.platform ? 'deb' : 'windows')
  const [internalView, setInternalView] = useState(() => resolveInitialView(preview, controlledView))
  const [toasts, notify] = useToasts()
  useKeyboardModality()

  const localMode = isLocalViewMode(preview)
  const view = controlledView === 'ecosystem' || controlledView === 'home' ? controlledView : internalView

  useEffect(() => {
    document.title = view === 'ecosystem' ? ECOSYSTEM_TITLE : HOME_TITLE
  }, [view])

  useEffect(() => {
    if (localMode || controlledView) return undefined
    const onPopState = () => {
      setInternalView(ECOSYSTEM_PATH_RE.test(window.location.pathname) ? 'ecosystem' : 'home')
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [localMode, controlledView])

  const navigateView = useCallback((nextView, hash) => {
    if (!localMode) return false
    if (onViewChange) onViewChange(nextView)
    else setInternalView(nextView)
    if (hash) {
      setTimeout(() => {
        const el = document.getElementById(hash)
        if (el) el.scrollIntoView()
      }, 0)
    } else {
      window.scrollTo(0, 0)
    }
    return true
  }, [localMode, onViewChange])

  const value = useMemo(() => ({
    packages, serviceError, loading, detection, downloadBase, preview, view, navigateView, manualTab, setManualTab, notify,
  }), [packages, serviceError, loading, detection, downloadBase, preview, view, navigateView, manualTab, notify])

  return (
    <PortalContext.Provider value={value}>
      <div className="page">
        <Header />
        <main>
          {view === 'ecosystem' ? (
            <Ecosystem previewSkills={previewSkills} previewPluginCount={previewPluginCount} />
          ) : (
            <>
              <Hero />
              <Features />
              <Environment />
              <Downloads />
              <Manual />
            </>
          )}
        </main>
      </div>
      <ToastHost toasts={toasts} />
    </PortalContext.Provider>
  )
}
