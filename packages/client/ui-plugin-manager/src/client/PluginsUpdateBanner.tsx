/**
 * Top update banner shown on the Plugins management page (visible across Installed and Discover tabs).
 * Displays a concise summary of available updates, triggers sequential "update all", tracks real-time
 * per-package progress, and surfaces partial-failure diagnostics.
 */

import type { ReactNode } from 'react'
import type { Translate } from './presentation.ts'
import type { UpdateCheckerState } from './update-checker.ts'
import css from './PluginManagerPage.module.css'

/** Maximum number of package summaries displayed inline in the banner. */
const SUMMARY_LIMIT = 3

/** Props for {@link PluginsUpdateBanner}. */
export interface PluginsUpdateBannerProps {
  /** Current reactive update checker snapshot. */
  readonly state: UpdateCheckerState
  /** Plugin manager dictionary translator. */
  readonly t: Translate
  /** Start sequential batch update for all currently detected updates. */
  readonly onUpdateAll: () => void
  /** Dismiss the banner until the set of available updates changes. */
  readonly onDismiss: () => void
  /** Whether a single-package management write is currently in flight. */
  readonly externalBusy?: boolean
}

/**
 * Render the top update notification and sequential batch-update banner.
 * Returns `null` when there are no visible updates and no active or completed batch summary.
 * @param props - reactive update checker state, translator, and action callbacks.
 * @returns banner element or `null`.
 */
export function PluginsUpdateBanner({ state, t, onUpdateAll, onDismiss, externalBusy = false }: PluginsUpdateBannerProps): ReactNode {
  const { updates, dismissed, batch } = state
  const hasBatchOutcome = batch.finished && (batch.failed.length > 0 || batch.succeeded.length > 0)
  const visible = (updates.length > 0 && !dismissed) || batch.running || hasBatchOutcome
  if (!visible) return null

  const currentStep = Math.min(batch.completed + 1, Math.max(1, batch.total))
  const progressPercent = batch.total > 0 ? Math.min(100, Math.round((batch.completed / batch.total) * 100)) : 0

  let title: string
  let summary: string | undefined
  if (batch.running) {
    title = t('updateBannerProgress', {
      current: String(currentStep),
      total: String(batch.total),
      name: batch.current?.title ?? batch.current?.packageName ?? '',
      version: batch.current?.targetVersion ?? '',
    })
  } else if (hasBatchOutcome) {
    if (batch.failed.length === 0) {
      title = batch.restartRequiredCount > 0
        ? t('updateBannerAllDoneRestart', { count: String(batch.succeeded.length) })
        : t('updateBannerDoneAll', { count: String(batch.succeeded.length) })
    } else if (batch.succeeded.length > 0) {
      title = t('updateBannerDonePartial', {
        succeeded: String(batch.succeeded.length),
        failed: String(batch.failed.length),
      })
    } else {
      title = t('updateBannerDoneFailed', { failed: String(batch.failed.length) })
    }
  } else {
    title = updates.length === 1
      ? t('updateBannerTitleSingle')
      : t('updateBannerTitle', { count: String(updates.length) })
    const head = updates
      .slice(0, SUMMARY_LIMIT)
      .map(item => t('updateBannerSummaryItem', {
        name: item.title,
        from: item.installedVersion,
        to: item.targetVersion,
      }))
      .join(' · ')
    summary = updates.length > SUMMARY_LIMIT
      ? `${head} · ${t('updateBannerMore', { count: String(updates.length - SUMMARY_LIMIT) })}`
      : head
  }

  const showPrimaryAction = batch.running || updates.length > 0
  let primaryLabel: string
  if (batch.running) {
    primaryLabel = t('updateBannerUpdatingButton', { current: String(currentStep), total: String(batch.total) })
  } else if (hasBatchOutcome && batch.failed.length > 0) {
    primaryLabel = t('updateBannerRetryAll')
  } else {
    primaryLabel = t('updateBannerAction')
  }
  const dismissLabel = hasBatchOutcome && !batch.running ? t('close') : t('updateBannerDismiss')

  let batchState: 'running' | 'partial' | 'done' | 'available' = 'available'
  if (batch.running) {
    batchState = 'running'
  } else if (hasBatchOutcome) {
    batchState = batch.failed.length > 0 ? 'partial' : 'done'
  }

  return (
    <section
      className={css.updateBanner}
      role="status"
      aria-live="polite"
      data-testid="plugins-update-banner"
      data-batch-state={batchState}
    >
      <div className={css.updateBannerRow}>
        <div className={css.updateBannerContent}>
          <p className={css.updateBannerTitle}>{title}</p>
          {summary === undefined ? null : <p className={css.updateBannerSummary}>{summary}</p>}
          {batch.running ? (
            <div className={css.updateBannerProgressTrack} aria-hidden="true">
              <div className={css.updateBannerProgressFill} style={{ width: `${String(progressPercent)}%` }} />
            </div>
          ) : null}
        </div>
        <div className={css.updateBannerActions}>
          {showPrimaryAction ? (
            <button
              type="button"
              className={css.updateBannerPrimary}
              data-testid="plugins-update-all-button"
              disabled={batch.running || externalBusy}
              onClick={onUpdateAll}
            >
              {primaryLabel}
            </button>
          ) : null}
          <button
            type="button"
            className={css.updateBannerDismiss}
            data-testid="plugins-update-banner-dismiss"
            disabled={batch.running}
            onClick={onDismiss}
          >
            {dismissLabel}
          </button>
        </div>
      </div>
      {!batch.running && batch.failed.length > 0 ? (
        <details open className={css.updateBannerDetails}>
          <summary className={css.updateBannerDetailsSummary}>
            {t('updateBannerFailedDetails', { count: String(batch.failed.length) })}
          </summary>
          <ul className={css.updateBannerFailureList}>
            {batch.failed.map(item => (
              <li key={item.packageName} className={css.updateBannerFailureItem}>
                <span className={css.updateBannerFailureName}>{item.title}</span>
                <span className={css.updateBannerFailureVersion}>{t('versionTag', { version: item.targetVersion })}</span>
                <span className={css.updateBannerFailureMessage}>
                  {item.message !== undefined && item.message.length > 0
                    ? item.message
                    : t('updateBannerItemFailedFallback')}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  )
}
