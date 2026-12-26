/** Explicit, cancellable report collection with local preview and export. */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import { Button, JsonBlock, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './IntranetSection.module.css'

type ReportResult = Awaited<ReturnType<ClientRemote['intranetDiagnostics']['report']>>
type Report = Extract<ReportResult, { ok: true }>['value']

/** Narrow Host operation supplied by the plugin registration. */
export interface IntranetSectionInjected {
  collect: ClientRemote['intranetDiagnostics']['report']
}

/** Settings section props derived from the owner slot and generated Remote. */
export type IntranetSectionProps = PropsRuntime<'settings.section'> & PropsLocale<'settings.intranet'> & InjectFace<IntranetSectionInjected>

/**
 * Render local facts and a separately requested gateway check.
 * @param props - generated report operation and the settings locale seat.
 * @returns a settings section that cancels outstanding work when unmounted.
 */
export function IntranetSection({ collect, t }: IntranetSectionProps) {
  const [report, setReport] = useState<Report | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null)
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => { active.current?.abort() }, [])
  useEffect(() => {
    if (report === null) { setDownloadUrl(null); return }
    const url = URL.createObjectURL(new Blob([`${JSON.stringify(report, null, 2)}\n`], { type: 'application/json' }))
    setDownloadUrl(url)
    return () => { URL.revokeObjectURL(url) }
  }, [report])
  const run = useCallback(async (probe: boolean): Promise<void> => {
    if (active.current !== null) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setFailed(false)
    setReport(null)
    try {
      const result = await collect(probe, controller.signal)
      if (controller.signal.aborted) return
      if (result.ok) setReport(result.value)
      else setFailed(true)
    } catch (_error) {
      // Transport exceptions have no safe deployment text to display here.
      if (!controller.signal.aborted) setFailed(true)
    } finally {
      if (!controller.signal.aborted) { active.current = null; setBusy(false) }
    }
  }, [collect])
  const runLocal = useCallback((): void => { void run(false) }, [run])
  const runProbe = useCallback((): void => { void run(true) }, [run])
  const cancel = useCallback((): void => { active.current?.abort(); active.current = null; setBusy(false) }, [])
  const truncatedLabel = useCallback((): string => t('truncated'), [t])
  return <section className={css.section} aria-busy={busy}>
    <h2 className={css.title}>{t('title')}</h2>
    <p className={css.description}>{t('intro')}</p>
    <div className={css.actions}>
      <Button variant="outline" disabled={busy} onClick={runLocal}>{t('local')}</Button>
      <Button variant="primary" disabled={busy} onClick={runProbe}>{t('probe')}</Button>
      {busy && <Button onClick={cancel}>{t('cancel')}</Button>}
    </div>
    {busy && <p className={css.description} role="status">{t('busy')}</p>}
    {failed && <p className={css.error} role="alert">{t('error')}</p>}
    <p className={css.description}>{t('scope')}</p>
    {report !== null && <>
      <div className={css.card}>
        <h3 className={css.subtitle}>{t('environment')}</h3>
        <dl className={css.facts}>{(['platform', 'architecture', 'osRelease', 'nodeVersion', 'glibcVersion'] as const).map(key =>
          <div className={css.fact} key={key}><dt>{t(key)}</dt><dd>{report.environment[key] ?? t('unavailable')}</dd></div>)}</dl>
      </div>
      <div className={css.card}>
        <h3 className={css.subtitle}>{t('network')}</h3>
        <dl className={css.facts}>{(['httpProxyConfigured', 'httpsProxyConfigured', 'allProxyConfigured', 'noProxyConfigured', 'extraCaConfigured'] as const).map(key =>
          <div className={css.fact} key={key}><dt>{t(key)}</dt><dd>{t(report.network[key] ? 'configured' : 'absent')}</dd></div>)}</dl>
        <p className={css.description}>{t('configurationHint')}</p>
      </div>
      <div className={css.card}>
        <h3 className={css.subtitle}>{t('sandbox')}</h3>
        <dl className={css.facts}>
          <div className={css.fact}>
            <dt>{t('sandboxBackend')}</dt>
            <dd>
              {report.sandbox.backend === 'unavailable'
                ? <Tag tone="warning">{t(`sandboxBackend.${report.sandbox.backend}`)}</Tag>
                : t(`sandboxBackend.${report.sandbox.backend}`)}
            </dd>
          </div>
        </dl>
        {report.sandbox.backend === 'unavailable' && (
          <p className={css.warning} role="status">{t('sandboxUnavailableWarning')}</p>
        )}
      </div>
      <div className={css.card}>
        <h3 className={css.subtitle}>{t('gateway')}</h3>
        <p className={css.advice} role="status">{t(`diagnosis.${report.gateway.diagnosis}`)}</p>
        <dl className={css.facts}>
          {report.gateway.modelCount !== null && <div className={css.fact}><dt>{t('modelCount')}</dt><dd>{report.gateway.modelCount}</dd></div>}
          {report.gateway.httpStatus !== null && <div className={css.fact}><dt>{t('httpStatus')}</dt><dd>{report.gateway.httpStatus}</dd></div>}
          <div className={css.fact}><dt>{t('generatedAt')}</dt><dd>{report.generatedAt}</dd></div>
        </dl>
      </div>
      <p className={css.description}>{t('privacy')}</p>
      <JsonBlock label={t('preview')} payload={report} defaultOpen truncatedLabel={truncatedLabel} />
      {downloadUrl !== null && <a className={css.download} href={downloadUrl} download="intranet-diagnostics.json">{t('export')}</a>}
    </>}
  </section>
}
