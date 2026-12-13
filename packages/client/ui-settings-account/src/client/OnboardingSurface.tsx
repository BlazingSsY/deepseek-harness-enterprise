/** Body-portaled introduction with shared background interaction ownership. */
import { acquireOverlayInert } from './overlay-inert.ts'
import { useLayoutEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import css from './OnboardingSurface.module.css'

/**
 * Render a body-portaled onboarding stage and keep the application root inert
 * while mounted. Completion reveals the root beneath a fading stage;
 * native titlebar controls, dialogs, and account pages remain above the stage.
 * @param props.children - the step's page content, centered on the stage.
 * @param props.exiting - reveal the application while the owner retains the stage for its 180ms exit.
 * @param props.variant - `enterprise-login` paints the offline aviation canvas behind a right-floating card.
 * @param props.banner - full-width row rendered below the drag band and above the stage.
 * @returns the body-portaled overlay tree.
 */
export function OnboardingSurface({ children, exiting = false, variant, banner }: {
  children: ReactNode
  exiting?: boolean
  variant?: 'enterprise-login'
  banner?: ReactNode
}) {
  const rootState = useRef<{ element: HTMLElement; opacity: string } | null>(null)
  useLayoutEffect(() => {
    const appRoot = document.getElementById('root')
    if (appRoot === null) return
    const releaseInert = acquireOverlayInert(appRoot)
    const previousOpacity = appRoot.style.opacity
    rootState.current = { element: appRoot, opacity: previousOpacity }
    appRoot.style.opacity = '0'
    return () => {
      releaseInert()
      appRoot.style.opacity = previousOpacity
      rootState.current = null
    }
  }, [])
  useLayoutEffect(() => {
    const root = rootState.current
    if (root !== null) root.element.style.opacity = exiting ? root.opacity : '0'
  }, [exiting])

  return createPortal((
    <div className={css.onboardingOverlay} data-exiting={exiting || undefined} data-variant={variant} role="presentation">
      <div className={css.dragBand} data-window-drag aria-hidden="true" />
      {banner}
      <div className={css.onboardingStage}>{children}</div>
    </div>
  ), document.body)
}
