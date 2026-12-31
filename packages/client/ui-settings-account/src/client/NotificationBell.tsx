/** Notification bell and anchored notification panel mounted in the shell trailing seat. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import {
  Button,
  IconBellOutlineMedium,
  IconBellOutlineRegular,
  IconCloseOutlineRegular,
  IconRefreshOutlineRegular,
  MenuSurface,
  Modal,
  Tag,
  Tooltip,
  useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { EnterpriseNotificationId } from '@deepseek-ai/dsh-identity-enterprise/types'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NotificationSnapshot, NotificationViewItem } from './notifications.ts'
import css from './NotificationBell.module.css'

/** Hidden measure frame used while the portaled panel resolves its anchor position. */
const MEASURE_STYLE: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }

/** Lightweight viewport-clamped anchor positioning compatible with Chromium 108. */
function useAnchoredPosition(options: {
  open: boolean
  anchorRef: RefObject<HTMLElement | null>
  panelRef: RefObject<HTMLElement | null>
  side: 'bottom' | 'top'
  align: 'start' | 'end'
  gap: number
  margin: number
}): CSSProperties | undefined {
  const { open, anchorRef, panelRef, side, align, gap, margin } = options
  const [style, setStyle] = useState<CSSProperties | undefined>(undefined)
  useLayoutEffect(() => {
    if (!open) { setStyle(undefined); return }
    const update = (event?: Event): void => {
      const anchor = anchorRef.current
      const panel = panelRef.current
      if (anchor === null || panel === null) return
      if (event?.type === 'scroll' && event.target instanceof Node && panel.contains(event.target)) return
      const ar = anchor.getBoundingClientRect()
      const pr = panel.getBoundingClientRect()
      const vw = window.innerWidth
      const vh = window.innerHeight
      let left = align === 'end' ? ar.right - pr.width : ar.left
      left = Math.max(margin, Math.min(left, vw - pr.width - margin))
      let top = side === 'bottom' ? ar.bottom + gap : ar.top - pr.height - gap
      if (side === 'bottom' && top + pr.height > vh - margin && ar.top - pr.height - gap >= margin) {
        top = ar.top - pr.height - gap
      }
      top = Math.max(margin, Math.min(top, vh - pr.height - margin))
      const nextLeft = `${Math.round(left)}px`
      const nextTop = `${Math.round(top)}px`
      setStyle(prev => (
        prev !== undefined
        && prev.position === 'fixed'
        && prev.left === nextLeft
        && prev.top === nextTop
        && prev.visibility === 'visible'
          ? prev
          : { position: 'fixed', left: nextLeft, top: nextTop, visibility: 'visible' }
      ))
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [open, anchorRef, panelRef, side, align, gap, margin])
  return style
}

/** Injected notification state and actions for the shell trailing seat. */
export interface NotificationBellInjected {
  hooks: {
    /** Live notification list, unread count, and refresh state. */
    notifications: HostObservable<NotificationSnapshot>
  }
  /** Pull the latest notifications immediately. */
  refreshNotifications: () => void
  /** Mark one notification read. */
  markNotificationRead: (id: EnterpriseNotificationId) => void
  /** Mark every currently unread notification read. */
  markAllNotificationsRead: () => void
  /** Notify the controller that the panel just opened. */
  notificationsOpened: () => void
}

/** Composed props of the shell trailing notification entry. */
export type NotificationBellProps =
  & PropsRuntime<'shell.trailing'>
  & PropsLocale<'settings.account'>
  & InjectFace<NotificationBellInjected>

function formatNotificationTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(timestamp)
}

/**
 * Render the notification bell, unread badge, and its anchored panel.
 * @param props - notification snapshot hook, actions, and localized copy seat.
 * @returns the bell control, or null while signed out.
 */
export function NotificationBell({
  useNotifications,
  refreshNotifications,
  markNotificationRead,
  markAllNotificationsRead,
  notificationsOpened,
  t,
}: NotificationBellProps) {
  const snapshot = useNotifications(value => value)
  const accountKey = snapshot.accountId ?? null
  const [open, setOpen] = useState(false)
  const [activeNotification, setActiveNotification] = useState<{
    readonly accountKey: string | null
    readonly item: NotificationViewItem
  } | null>(null)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const detailItem = snapshot.status === 'signed-out'
    || activeNotification === null
    || activeNotification.accountKey !== accountKey
    ? null
    : (snapshot.items.find(entry => entry.id === activeNotification.item.id) ?? activeNotification.item)
  const prevDetailOpen = useRef(false)
  const position = useAnchoredPosition({
    open,
    anchorRef: rootRef,
    panelRef,
    side: 'bottom',
    align: 'end',
    gap: 8,
    margin: 12,
  })
  useDismissOnOutsidePointer(rootRef, open, setOpen, panelRef)

  const restoreTriggerFocus = useCallback((): void => {
    const trigger = triggerRef.current
    if (trigger !== null && trigger.isConnected) trigger.focus()
  }, [])

  useEffect(() => {
    if (snapshot.status === 'signed-out') {
      setOpen(false)
      setActiveNotification(null)
      return
    }
    setActiveNotification(prev => (prev !== null && prev.accountKey !== accountKey ? null : prev))
  }, [snapshot.status, accountKey])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      const shouldRestoreFocus = panelRef.current?.contains(document.activeElement) === true
      setOpen(false)
      if (shouldRestoreFocus) restoreTriggerFocus()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [open, restoreTriggerFocus])

  useLayoutEffect(() => {
    const isDetailOpen = detailItem !== null
    if (prevDetailOpen.current && !isDetailOpen) restoreTriggerFocus()
    prevDetailOpen.current = isDetailOpen
  }, [detailItem, restoreTriggerFocus])

  const handleClose = useCallback((): void => {
    const shouldRestoreFocus = panelRef.current?.contains(document.activeElement) === true
    setOpen(false)
    if (shouldRestoreFocus) restoreTriggerFocus()
  }, [restoreTriggerFocus])
  const openNotificationDetail = useCallback((item: NotificationViewItem): void => {
    markNotificationRead(item.id)
    setActiveNotification({ accountKey, item })
    setOpen(false)
  }, [accountKey, markNotificationRead])
  const closeNotificationDetail = useCallback((): void => { setActiveNotification(null) }, [])

  if (snapshot.status === 'signed-out') return null

  const toggle = (): void => {
    const next = !open
    setOpen(next)
    if (next) notificationsOpened()
  }
  const showList = snapshot.items.length > 0
  const badge = snapshot.unreadCount > 99 ? '99+' : String(snapshot.unreadCount)
  const renderBodyContent = () => {
    if (showList) {
      return (
        <div className={css.list}>
          {snapshot.items.map(item => (
            <button
              key={item.id}
              type="button"
              className={css.card}
              data-notification-card=""
              data-unread={!item.read}
              onClick={() => { openNotificationDetail(item) }}
            >
              <span className={css.cardTop}>
                {!item.read && <span className={css.unreadDot} aria-hidden="true" />}
                <span className={css.cardTitle}>{item.title}</span>
                {item.versionTag !== '' && <Tag tone="info" className={css.versionTag}>{item.versionTag}</Tag>}
              </span>
              <span className={css.content} data-notification-summary="">{item.content}</span>
              <span className={css.cardFooter}>
                <time className={css.time} dateTime={new Date(item.publishedAt).toISOString()}>
                  {formatNotificationTime(item.publishedAt)}
                </time>
                <span className={css.readMore}>
                  {t('notificationsReadMore')}
                  <span aria-hidden="true"> ›</span>
                </span>
              </span>
            </button>
          ))}
        </div>
      )
    }
    if (snapshot.status === 'error') {
      return (
        <div className={css.state} role="alert">
          <p className={css.stateTitle}>{t('notificationsError')}</p>
          <Button size="sm" variant="outline" onClick={refreshNotifications}>{t('notificationsRetry')}</Button>
        </div>
      )
    }
    if (snapshot.status === 'loading') {
      return <div className={css.state} role="status">{t('loading')}</div>
    }
    return (
      <div className={css.state}>
        <IconBellOutlineRegular size={22} className={css.emptyIcon} />
        <p className={css.stateTitle}>{t('notificationsEmptyTitle')}</p>
        <p className={css.stateDescription}>{t('notificationsEmptyDescription')}</p>
      </div>
    )
  }

  return <span ref={rootRef} className={css.root} data-notification-bell-root="">
    <Tooltip label={t('notifications')} side="bottom" align="end" portal disabled={open || detailItem !== null}>
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        data-notification-bell=""
        aria-label={t('notifications')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={toggle}
      >
        <IconBellOutlineMedium size={18} />
        {snapshot.unreadCount > 0 && <span className={css.badge} aria-hidden="true">{badge}</span>}
      </button>
    </Tooltip>
    {open && createPortal(
      <MenuSurface
        ref={panelRef}
        className={css.panel}
        style={position ?? MEASURE_STYLE}
        role="dialog"
        data-notification-panel="true"
        aria-label={t('notificationsTitle')}
      >
        <div className={css.header}>
          <div className={css.heading}>
            <h2 className={css.title}>{t('notificationsTitle')}</h2>
            {snapshot.unreadCount > 0 && (
              <span className={css.unreadSummary}>{t('notificationsUnread', { count: snapshot.unreadCount })}</span>
            )}
          </div>
          <div className={css.actions}>
            <Tooltip label={t('notificationsRefresh')} side="bottom" align="end" portal>
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('notificationsRefresh')}
                disabled={snapshot.refreshing}
                icon={<IconRefreshOutlineRegular size={14} />}
                onClick={refreshNotifications}
              />
            </Tooltip>
            <Button
              size="sm"
              variant="ghost"
              disabled={snapshot.unreadCount === 0}
              onClick={markAllNotificationsRead}
            >
              {t('notificationsMarkAllRead')}
            </Button>
            <Tooltip label={t('close')} side="bottom" align="end" portal>
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('close')}
                icon={<IconCloseOutlineRegular size={14} />}
                onClick={handleClose}
              />
            </Tooltip>
          </div>
        </div>
        <div className={css.body} data-notification-dropdown-body="true">
          {renderBodyContent()}
        </div>
      </MenuSurface>,
      document.body,
    )}
    <Modal
      open={detailItem !== null}
      onClose={closeNotificationDetail}
      title={detailItem?.title ?? t('notificationsTitle')}
      headless
      rootClassName={css.detailModalRoot}
      className={css.detailModalCard}
      dialogAttributes={{ 'data-notification-detail-modal': 'true' }}
    >
      {detailItem !== null && (
        <>
          <div className={css.detailHeader}>
            <div className={css.detailHeading}>
              <span className={css.detailAccent} aria-hidden="true" />
              <div className={css.detailTitleGroup}>
                <h2 className={css.detailTitle}>{detailItem.title}</h2>
                <div className={css.detailMeta}>
                  {detailItem.versionTag !== '' && (
                    <Tag tone="info" className={css.versionTag}>{detailItem.versionTag}</Tag>
                  )}
                  <time className={css.detailTime} dateTime={new Date(detailItem.publishedAt).toISOString()}>
                    {formatNotificationTime(detailItem.publishedAt)}
                  </time>
                </div>
              </div>
            </div>
            <Button
              size="sm"
              variant="ghost"
              className={css.detailCloseIcon}
              data-notification-detail-close-icon=""
              aria-label={t('close')}
              icon={<IconCloseOutlineRegular size={14} />}
              onClick={closeNotificationDetail}
            />
          </div>
          <div className={css.detailBody} data-notification-detail-body="">
            <div className={css.detailContent} data-notification-detail-content="">
              {detailItem.content}
            </div>
          </div>
          <div className={css.detailFooter}>
            <Button
              size="sm"
              variant="primary"
              className={css.detailCloseButton}
              data-notification-detail-close=""
              onClick={closeNotificationDetail}
            >
              {t('close')}
            </Button>
          </div>
        </>
      )}
    </Modal>
  </span>
}
