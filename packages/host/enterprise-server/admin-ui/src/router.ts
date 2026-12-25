import { useSyncExternalStore } from 'react'

type LeaveGuard = (proceed: () => void) => void

const listeners = new Set<() => void>()
let leaveGuard: LeaveGuard | undefined

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  window.addEventListener('popstate', listener)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('popstate', listener)
  }
}

/** Current path and query string; re-renders on every navigation. */
export function useLocation(): { path: string; search: string } {
  const href = useSyncExternalStore(subscribe, () => location.pathname + location.search)
  const split = href.indexOf('?')
  return split === -1 ? { path: href, search: '' } : { path: href.slice(0, split), search: href.slice(split) }
}

/** Register the page's unsaved-changes prompt, or clear it. */
export function setLeaveGuard(guard: LeaveGuard | undefined): void {
  leaveGuard = guard
}

/** Navigate inside the console, asking the active page first when it holds unsaved changes. */
export function navigate(to: string, options: { replace?: boolean } = {}): void {
  const go = (): void => {
    if (options.replace === true) history.replaceState(null, '', to)
    else history.pushState(null, '', to)
    emit()
  }
  if (leaveGuard === undefined) go()
  else leaveGuard(go)
}
