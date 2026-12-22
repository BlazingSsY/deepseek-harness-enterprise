/** Notification bell and anchored notification panel mounted in the shell trailing seat. */
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import {
  Button,
  IconBellOutlineMedium,
  IconBellOutlineRegular,
  IconCloseOutlineRegular,
  IconRefreshOutlineRegular,
  MenuSurface,
  Tag,
  Tooltip,
  useAnchoredPosition,
  useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { EnterpriseNotificationId } from '@deepseek-ai/dsh-identity-enterprise/types'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { NotificationSnapshot } from './notifications.ts'
import css from './NotificationBell.module.css'

/** Hidden measure frame used while the portaled panel resolves its anchor position. */
const MEASURE_STYLE: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }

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
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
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

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [open])

  if (snapshot.status === 'signed-out') return null

  const toggle = (): void => {
    const next = !open
    setOpen(next)
    if (next) notificationsOpened()
  }
  const showList = snapshot.items.length > 0
  const badge = snapshot.unreadCount > 99 ? '99+' : String(snapshot.unreadCount)

  return <span ref={rootRef} className={css.root}>
    <Tooltip label={t('notifications')} side="bottom" align="end" portal disabled={open}>
      <button
        type="button"
        className={css.trigger}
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
                onClick={() => { setOpen(false) }}
              />
            </Tooltip>
          </div>
        </div>
        <div className={css.body}>
          {showList
            ? (
              <div className={css.list}>
                {snapshot.items.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    className={css.card}
                    data-unread={!item.read}
                    onClick={() => { markNotificationRead(item.id) }}
                  >
                    <span className={css.cardMeta}>
                      {!item.read && <span className={css.unreadDot} aria-hidden="true" />}
                      <span className={css.cardTitle}>{item.title}</span>
                      {item.versionTag !== '' && <Tag tone="info" className={css.versionTag}>{item.versionTag}</Tag>}
                    </span>
                    <time className={css.time} dateTime={new Date(item.publishedAt).toISOString()}>
                      {formatNotificationTime(item.publishedAt)}
                    </time>
                    <span className={css.content}>{item.content}</span>
                  </button>
                ))}
              </div>
            )
            : snapshot.status === 'error'
              ? (
                <div className={css.state} role="alert">
                  <p className={css.stateTitle}>{t('notificationsError')}</p>
                  <Button size="sm" variant="outline" onClick={refreshNotifications}>{t('notificationsRetry')}</Button>
                </div>
              )
              : snapshot.status === 'loading'
                ? <div className={css.state} role="status">{t('loading')}</div>
                : (
                  <div className={css.state}>
                    <IconBellOutlineRegular size={22} className={css.emptyIcon} />
                    <p className={css.stateTitle}>{t('notificationsEmptyTitle')}</p>
                    <p className={css.stateDescription}>{t('notificationsEmptyDescription')}</p>
                  </div>
                )}
        </div>
      </MenuSurface>,
      document.body,
    )}
  </span>
}
