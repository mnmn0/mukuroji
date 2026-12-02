import { formatNotificationMessage } from '@mukuroji/contracts'
import type { Locale, MessageKey } from '../../shared/i18n/i18n'
import type { InboxNotification } from '../api'

/** Event type of a scheduled Analytics report delivery to one recipient. */
const analyticsReportDeliveredEventType = 'analytics.report.delivered'

/**
 * Resolves the label of a notification's event type.
 *
 * @param eventType - Notification event type.
 * @returns Localized label key.
 */
export function resolveNotificationEventKey(eventType: string): MessageKey {
  const normalizedEventType = eventType.toLowerCase()

  if (normalizedEventType === analyticsReportDeliveredEventType) {
    return 'workspace.inbox.event.reportDelivered'
  }
  if (normalizedEventType.startsWith('request.requester.')) {
    return 'workspace.inbox.event.request'
  }
  if (normalizedEventType.startsWith('timesheet.')) {
    return 'workspace.inbox.event.timesheet'
  }
  if (normalizedEventType.startsWith('weekly-report.')) {
    return 'workspace.inbox.event.weeklyReport'
  }
  if (normalizedEventType === 'planning-entity.milestone-completed') {
    return 'workspace.inbox.event.milestoneCompleted'
  }
  if (normalizedEventType === 'planning-entity.milestone-rescheduled') {
    return 'workspace.inbox.event.milestoneRescheduled'
  }
  if (normalizedEventType.includes('mention')) {
    return 'workspace.inbox.event.mention'
  }
  if (normalizedEventType.includes('reply')) {
    return 'workspace.inbox.event.reply'
  }
  if (normalizedEventType.includes('comment')) {
    return 'workspace.inbox.event.comment'
  }
  if (normalizedEventType.includes('assign')) {
    return 'workspace.inbox.event.assignment'
  }
  if (normalizedEventType.includes('health-degraded')) {
    return 'workspace.inbox.event.healthDegraded'
  }
  if (normalizedEventType === 'planning-update.published') {
    return 'workspace.inbox.event.healthUpdate'
  }
  if (normalizedEventType.includes('escalation')) {
    return 'workspace.inbox.event.escalation'
  }
  if (normalizedEventType.includes('overdue-reminder')) {
    return 'workspace.inbox.event.overdueReminder'
  }
  if (normalizedEventType.includes('overdue')) {
    return 'workspace.inbox.event.overdue'
  }
  if (normalizedEventType.includes('due-soon')) {
    return 'workspace.inbox.event.dueSoon'
  }
  if (normalizedEventType.includes('due')) {
    return 'workspace.inbox.event.due'
  }
  if (normalizedEventType.includes('approval')) {
    return 'workspace.inbox.event.approval'
  }
  if (normalizedEventType.includes('automation')) {
    return 'workspace.inbox.event.automation'
  }
  if (normalizedEventType.includes('stale')) {
    return 'workspace.inbox.event.stale'
  }
  if (normalizedEventType === 'work-item.blocker-removed') {
    return 'workspace.inbox.event.blockerCleared'
  }
  if (normalizedEventType.includes('status') || normalizedEventType.includes('work-item')) {
    return 'workspace.inbox.event.status'
  }

  return 'workspace.inbox.event.update'
}

/**
 * Resolves the row summary in the reader's language: the fixed text of scheduled report deliveries
 * and cleared blockers, then the message code when the row has one, then the stored text.
 *
 * @param notification - Notification shown in the row.
 * @param eventLabel - Localized event label used by the fallback summary.
 * @param t - Message translator for the current locale.
 * @param locale - Reader's language.
 * @returns The summary text shown under the title.
 */
export function resolveNotificationSummary(
  notification: InboxNotification,
  eventLabel: string,
  t: (key: MessageKey) => string,
  locale: Locale,
) {
  if (notification.eventType === analyticsReportDeliveredEventType) {
    return t('workspace.inbox.summary.reportDelivered')
  }
  if (notification.eventType === 'work-item.blocker-removed') {
    return t('workspace.inbox.summary.blockerCleared')
  }
  // The API layer keeps only messages this client can read; others fall back to the stored text.
  if (notification.message) return formatNotificationMessage(notification.message, locale)
  return notification.summary?.trim() || createNotificationFallbackSummary(notification, eventLabel, t)
}

/**
 * Says who did what when the notification carries no summary.
 *
 * @param notification - Notification shown in the row.
 * @param eventLabel - Localized event label.
 * @param t - Message translator for the current locale.
 * @returns The fallback summary.
 */
function createNotificationFallbackSummary(
  notification: InboxNotification,
  eventLabel: string,
  t: (key: MessageKey) => string,
) {
  return notification.actorLabel
    ? t('workspace.inbox.fallbackSummary')
        .replace('{actor}', notification.actorLabel)
        .replace('{event}', eventLabel)
    : eventLabel
}
