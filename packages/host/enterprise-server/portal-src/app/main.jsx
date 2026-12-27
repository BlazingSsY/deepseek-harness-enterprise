/**
 * Production entry: /portal-assets/portal.js (classic deferred script, CSP `script-src 'self'`).
 * Reads the package manifest from GET /api/downloads and re-polls every 60 s while any package
 * (or its SHA-256) is still missing.
 */
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { CATALOG, detectPlatform, normalizeManifest, refineWithClientHints } from './catalog.js'
import Portal from './Portal.jsx'
import './portal.css'

const MANIFEST_URL = '/api/downloads'
const MANIFEST_TIMEOUT_MS = 8000
const REFRESH_WHEN_INCOMPLETE_MS = 60000
const ECOSYSTEM_PATH_RE = /^\/ecosystem\/?$/

function fetchManifest() {
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = setTimeout(() => { if (controller) controller.abort() }, MANIFEST_TIMEOUT_MS)
  return fetch(MANIFEST_URL, {
    method: 'GET', credentials: 'same-origin', cache: 'no-store',
    headers: { accept: 'application/json' }, signal: controller ? controller.signal : undefined,
  }).then(res => {
    clearTimeout(timer)
    if (!res.ok) throw new Error('HTTP ' + res.status)
    return res.json()
  }, err => {
    clearTimeout(timer)
    throw err
  })
}

function isComplete(packages) {
  return !!packages && CATALOG.every(e => packages[e.id].available && packages[e.id].sha256)
}

function LivePortal() {
  const isEcosystemPage = typeof window !== 'undefined' && window.location && ECOSYSTEM_PATH_RE.test(window.location.pathname)
  const [state, setState] = useState({ packages: null, serviceError: false, loading: !isEcosystemPage })
  const [detection, setDetection] = useState(() => detectPlatform(navigator.userAgent, navigator.platform))

  useEffect(() => {
    if (isEcosystemPage) return undefined
    let cancelled = false
    let timer = 0
    const load = () => {
      fetchManifest().then(raw => {
        if (cancelled) return
        const packages = normalizeManifest(raw)
        setState({ packages, serviceError: false, loading: false })
        if (!isComplete(packages)) timer = setTimeout(load, REFRESH_WHEN_INCOMPLETE_MS)
      }, () => {
        if (cancelled) return
        setState({ packages: null, serviceError: true, loading: false })
        timer = setTimeout(load, REFRESH_WHEN_INCOMPLETE_MS)
      })
    }
    load()
    refineWithClientHints(detection).then(refined => { if (!cancelled && refined !== detection) setDetection(refined) })
    return () => { cancelled = true; clearTimeout(timer) }
  }, [isEcosystemPage])

  return <Portal {...state} detection={detection} />
}

createRoot(document.getElementById('root')).render(<LivePortal />)
