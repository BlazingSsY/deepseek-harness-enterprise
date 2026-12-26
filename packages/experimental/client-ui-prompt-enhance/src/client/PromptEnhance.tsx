/** One-click composer control that rewrites the draft into a clearer prompt. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { EnhanceRequest, EnhanceSnapshot } from '../types.ts'
import { NS } from './locales.ts'
import { Button, IconEnhanceOutlineMedium, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './PromptEnhance.module.css'

/** Host calls injected without exposing a Cordis Context to React. */
export interface PromptEnhanceInjected {
  /** @returns the rewritten prompt, or a Remote failure carrying no draft text. */
  enhance: (request: EnhanceRequest, signal: AbortSignal) => Promise<RemoteResult<string>>
  /** @returns the draft bound enforced before a request is submitted. */
  limits: () => Promise<RemoteResult<EnhanceSnapshot>>
}

/**
 * Composer-owned draft actions plus the standard session kit; the button sits
 * before the submit action, so it never expands across the toolbar.
 */
export type PromptEnhanceProps = Pick<PropsRuntime<'conversation.input.right'>, 'sessionId' | 'inputActions' | 'useInput'>
  & PropsLocale<typeof NS> & InjectFace<PromptEnhanceInjected>

type Phase = 'idle' | 'working' | 'conflict'

function preventMouseDown(event: MouseEvent<HTMLButtonElement>): void {
  event.preventDefault()
}

/**
 * Render the enhance trigger, its in-flight state, and a conflict resolution.
 *
 * Enhancement rewrites the whole draft, so the editor revision captured at
 * click time is compared on return: an unchanged draft is replaced in one undo
 * step, while a draft edited during the call keeps the user's text and offers
 * an explicit apply, never a silent overwrite.
 * @param props - session kit, injected Host calls, and the locale seat.
 * @returns the compact control for the composer tool row.
 */
export function PromptEnhance({ sessionId, inputActions, useInput, enhance, limits, t }: PromptEnhanceProps) {
  const draft = useInput(state => state.draft)
  const draftRev = useInput(state => state.draftRev)
  // Latest draft and revision stay reachable from the async completion without
  // closing over a stale render; state holds only the visible phase.
  const draftRef = useRef(draft); draftRef.current = draft
  const revRef = useRef(draftRev); revRef.current = draftRev
  const maxChars = useRef<number | undefined>(undefined)
  const [phase, setPhase] = useState<Phase>('idle')
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const inflight = useRef<AbortController | undefined>(undefined)

  const clear = useCallback((): void => {
    inflight.current?.abort()
    inflight.current = undefined
    setPending(''); setError(''); setPhase('idle')
  }, [])

  useEffect(() => {
    // Switching Session abandons any in-flight call and its stale conflict copy.
    clear()
    return () => { inflight.current?.abort() }
  }, [clear, sessionId])

  useEffect(() => {
    let alive = true
    void limits().then((result) => { if (alive && result.ok) maxChars.current = result.value.maxInputChars })
    return () => { alive = false }
  }, [limits])

  // A lingering failure clears itself so the trigger returns to its resting label.
  useEffect(() => {
    if (error === '') return
    const timer = setTimeout(() => { setError('') }, 6000)
    return () => { clearTimeout(timer) }
  }, [error])

  const run = useCallback(async (): Promise<void> => {
    if (phase === 'working') return
    const text = draftRef.current.trim()
    if (text === '') { setError(t('emptyDraft')); return }
    const limit = maxChars.current
    if (limit !== undefined && text.length > limit) { setError(t('tooLong', { max: limit })); return }
    const startRev = revRef.current
    const controller = new AbortController()
    inflight.current = controller
    setError(''); setPending(''); setPhase('working')
    const result = await enhance({ sessionId, text }, controller.signal)
    if (inflight.current !== controller || controller.signal.aborted) return
    inflight.current = undefined
    if (!result.ok) { setError(t('failed', { message: result.error.message })); setPhase('idle'); return }
    const output = result.value.trim()
    if (output === '' || output === text) { setPhase('idle'); return }
    if (revRef.current !== startRev) { setPending(output); setPhase('conflict'); return }
    inputActions.setDraft(output)
    setPhase('idle')
  }, [enhance, inputActions, phase, sessionId, t])

  const handleApplyPending = useCallback((): void => {
    inputActions.setDraft(pending)
    clear()
  }, [clear, inputActions, pending])

  const handleRunClick = useCallback((): void => {
    void run()
  }, [run])

  if (phase === 'conflict') {
    return <div className={css.conflictRow}>
      <Button size="sm" variant="primary" onClick={handleApplyPending}>{t('applyAnyway')}</Button>
      <Button size="sm" onClick={clear}>{t('discard')}</Button>
    </div>
  }

  const label = error === '' ? t('enhance') : error
  return <Tooltip label={label} side="top" portal>
    <span className={css.triggerAnchor}>
      <Button className={css.trigger} size="sm" disabled={phase === 'working'}
        aria-label={t('enhance')} aria-busy={phase === 'working'}
        onMouseDown={preventMouseDown}
        onClick={handleRunClick}>
        <IconEnhanceOutlineMedium size={18} className={phase === 'working' ? css.working : undefined} />
      </Button>
    </span>
  </Tooltip>
}
