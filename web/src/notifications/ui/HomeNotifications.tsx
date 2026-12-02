import { useEffect, useId, useRef, useState } from 'react'
import type { Locale, MessageKey } from '../../shared/i18n/i18n'
import type { InboxNotification } from '../api'
import { resolveNotificationPath } from '../model/paths'
import { resolveNotificationEventKey, resolveNotificationSummary } from '../model/notificationLabels'
import { collapsedNotificationCount, resolveExpandedNotificationFocus } from '../model/homeNotifications'
import type { NotificationInboxController } from '../mutations/useNotifications'

/** Props of {@link HomeNotifications}. */
export type HomeNotificationsProps = {
  /** Unread notifications and the actions on them. */
  controller: NotificationInboxController
  /** Reader's language. */
  locale: Locale
  /** Opens an application path. */
  onOpenPath: (path: string) => void
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/**
 * The notifications group at the bottom of Home: unread notifications, newest first.
 * Opening one marks it read, and moves to what it is about only once that is saved. While more
 * pages remain after expanding, or when the loaded pages hold no unread notification, a button loads
 * the next one. The group is left out while nothing is unread and no page remains.
 *
 * @param props - Unread notifications and their actions.
 * @returns The group, or nothing.
 */
export function HomeNotifications({ controller, locale, onOpenPath, t }: HomeNotificationsProps) {
  const titleId = useId()
  const [expanded, setExpanded] = useState(false)
  // Set when "show more" is pressed, so focus moves on instead of falling back to the page.
  const focusAfterExpand = useRef(false)
  const groupRef = useRef<HTMLElement>(null)
  const notifications = controller.notifications.filter((notification) => notification.state === 'unread')
  const shownCount = expanded ? notifications.length : Math.min(notifications.length, collapsedNotificationCount)
  useEffect(() => {
    if (!focusAfterExpand.current) return
    const target = resolveExpandedNotificationFocus(shownCount, controller.hasMore, controller.isLoadingMore)
    if (target === 'wait') return
    focusAfterExpand.current = false
    const group = groupRef.current
    if (!group) return
    const selector = target === 'load-more'
      ? '[data-home-notifications-load-more]'
      : `[data-home-notification-index="${target}"]`
    const element = group.querySelector(selector)
    if (element instanceof HTMLElement) element.focus()
  }, [controller.hasMore, controller.isLoadingMore, expanded, shownCount])
  if (controller.hasLoadError && notifications.length === 0) {
    return <HomeNotificationsLoadError onRetry={() => void controller.refresh()} t={t} />
  }
  if (notifications.length === 0 && !controller.hasMore) return null
  const shown = expanded ? notifications : notifications.slice(0, collapsedNotificationCount)
  const hiddenCount = Math.max(controller.unreadCount, notifications.length) - shown.length

  return (
    <section aria-labelledby={titleId} className="grid gap-2" data-testid="home-group-notifications" ref={groupRef}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-app-body font-semibold text-[var(--workbench-text)]" id={titleId}>
          {t('workspace.home.group.notifications')}
          <span className="text-app-meta font-semibold tabular-nums text-[var(--workbench-muted)]">
            {Math.max(controller.unreadCount, notifications.length)}
          </span>
        </h2>
        <button
          className="min-h-[44px] rounded-md px-3 text-app-meta font-semibold text-[var(--workbench-muted)] hover:bg-[var(--workbench-surface-muted)] disabled:opacity-50"
          disabled={controller.pendingNotificationId !== undefined}
          onClick={() => void controller.markAllRead()}
          type="button"
        >
          {t('workspace.inbox.markAllRead')}
        </button>
      </div>
      {controller.hasMutationError ? (
        <p
          className="rounded-lg border border-[var(--workbench-danger-border)] bg-[var(--workbench-danger-surface)] px-4 py-2 text-app-meta text-[var(--workbench-danger)]"
          data-testid="home-notifications-mutation-error"
          role="alert"
        >
          {t('workspace.inbox.mutationError')}
        </p>
      ) : null}
      {controller.hasLoadError ? (
        // A failed refresh keeps the rows already read, but they may be out of date.
        <HomeNotificationsLoadError onRetry={() => void controller.refresh()} t={t} />
      ) : null}
      <div className="overflow-hidden rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)]">
        <ul className="divide-y divide-[var(--workbench-border)]">
          {shown.map((notification, index) => (
            <HomeNotificationRow
              key={notification.id}
              index={index}
              disabled={controller.pendingNotificationId === notification.id}
              locale={locale}
              notification={notification}
              onOpen={() => {
                const path = resolveNotificationPath(notification)
                void controller.markRead(notification).then((saved) => {
                  if (saved && path) onOpenPath(path)
                })
              }}
              t={t}
            />
          ))}
        </ul>
        {hiddenCount > 0 && !expanded && shown.length > 0 ? (
          <button
            className="block min-h-[44px] w-full border-t border-[var(--workbench-border)] px-4 text-left text-app-meta font-semibold text-[var(--workbench-primary-text)] hover:bg-[var(--workbench-surface-muted)]"
            onClick={() => {
              setExpanded(true)
              focusAfterExpand.current = true
              if (controller.hasMore) void controller.loadMore()
            }}
            type="button"
          >
            {t('workspace.home.notifications.showMore').replace('{count}', String(hiddenCount))}
          </button>
        ) : null}
        {(expanded || shown.length === 0) && controller.hasMore ? (
          <button
            className="block min-h-[44px] w-full border-t border-[var(--workbench-border)] px-4 text-left text-app-meta font-semibold text-[var(--workbench-primary-text)] hover:bg-[var(--workbench-surface-muted)] disabled:opacity-50"
            data-home-notifications-load-more=""
            disabled={controller.isLoadingMore}
            onClick={() => void controller.loadMore()}
            type="button"
          >
            {t('workspace.inbox.loadMore')}
          </button>
        ) : null}
      </div>
    </section>
  )
}

/**
 * One unread notification: what happened and where.
 *
 * @param props - Notification, its open action, and labels.
 * @returns The list item.
 */
function HomeNotificationRow({ disabled, index, locale, notification, onOpen, t }: {
  /** Whether the row's update is in flight. */
  disabled: boolean
  /** Position of the row in the shown list, used to move focus after expanding. */
  index: number
  /** Reader's language. */
  locale: Locale
  /** Notification shown in the row. */
  notification: InboxNotification
  /** Marks the notification read and opens what it is about. */
  onOpen: () => void
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}) {
  const eventLabel = t(resolveNotificationEventKey(notification.eventType))
  const title = [notification.workItemKey, notification.title?.trim()].filter(Boolean).join(' ') || eventLabel
  const summary = resolveNotificationSummary(notification, eventLabel, t, locale)
  return (
    <li data-testid={`home-notification-${notification.id.replaceAll(/[^a-z0-9-]+/gi, '-').toLowerCase()}`}>
      <button
        className="grid w-full gap-0.5 px-4 py-3 text-left hover:bg-[var(--workbench-surface-muted)] disabled:opacity-60"
        data-home-notification-index={index}
        disabled={disabled}
        onClick={onOpen}
        type="button"
      >
        <span className="flex flex-wrap items-center gap-x-2 text-app-caption">
          <span className="font-semibold text-[var(--workbench-primary-text)]">{eventLabel}</span>
          <time className="text-[var(--workbench-muted)]" dateTime={notification.occurredAt}>
            {formatNotificationTime(notification.occurredAt, locale)}
          </time>
        </span>
        <span className="truncate text-app-body font-semibold text-[var(--workbench-text)]">{title}</span>
        {summary && summary !== title ? (
          <span className="truncate text-app-caption text-[var(--workbench-muted)]">{summary}</span>
        ) : null}
      </button>
    </li>
  )
}

/**
 * Formats when a notification arrived, as month, day, and time.
 *
 * @param value - ISO timestamp.
 * @param locale - Reader's language.
 * @returns Short local time, or the raw value when it is not a date.
 */
function formatNotificationTime(value: string, locale: Locale): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(locale === 'ja' ? 'ja-JP' : 'en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

/**
 * Says the notifications could not be loaded and offers to load them again.
 *
 * @param props - Retry action and message resolver.
 * @returns The failure notice.
 */
function HomeNotificationsLoadError({ onRetry, t }: {
  /** Loads the notifications again. */
  onRetry: () => void
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}) {
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 text-app-meta text-[var(--workbench-muted)]"
      data-testid="home-notifications-error"
      role="status"
    >
      <span>{t('workspace.inbox.loadError')}</span>
      <button
        className="min-h-[44px] rounded-md px-3 font-semibold text-[var(--workbench-primary-text)] hover:bg-[var(--workbench-surface-muted)]"
        onClick={onRetry}
        type="button"
      >
        {t('workspace.inbox.retry')}
      </button>
    </div>
  )
}
