import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { InboxNotification } from '../src/notifications/api'
import {
  blockerClearedNotificationFixture,
  notificationFixtures,
  notificationInboxControllerFixture,
  overdueMessageNotificationFixture,
  reportDeliveryNotificationFixture,
} from '../src/notifications/fixtures'
import type { NotificationInboxController } from '../src/notifications/mutations/useNotifications'
import { collapsedNotificationCount, resolveExpandedNotificationFocus } from '../src/notifications/model/homeNotifications'
import { HomeNotifications } from '../src/notifications/ui/HomeNotifications'
import { createTranslator, type Locale } from '../src/shared/i18n/i18n'

/**
 * Renders the Home notifications group.
 *
 * @param controller - Controller overrides.
 * @param locale - Reader's language.
 * @returns Static markup.
 */
function renderNotifications(controller: Partial<NotificationInboxController> = {}, locale: Locale = 'en'): string {
  return renderToStaticMarkup(
    <HomeNotifications
      controller={{ ...notificationInboxControllerFixture, ...controller }}
      locale={locale}
      onOpenPath={() => undefined}
      t={createTranslator(locale)}
    />,
  )
}

/**
 * Builds unread copies of a notification with distinct ids.
 *
 * @param count - Number of copies.
 * @returns The notifications.
 */
function unreadCopies(count: number): InboxNotification[] {
  return Array.from({ length: count }, (_, index) => ({
    ...overdueMessageNotificationFixture,
    id: `notification-copy-${index}`,
  }))
}

describe('Home notifications', () => {
  test('lists only unread notifications with their event, title, and summary', () => {
    const html = renderNotifications()
    expect(html).toContain('data-testid="home-group-notifications"')
    expect(html).toContain('data-testid="home-notification-notification-mention-1"')
    expect(html).toContain('data-testid="home-notification-notification-automation-1"')
    expect(html).not.toContain('notification-assignment-1')
    expect(html).toContain('Mention')
    expect(html).toContain('ログイン導線の文言を確認')
    expect(html).toContain('Mark all as read')
  })

  test('localizes fixed summaries instead of the stored English text', () => {
    const html = renderNotifications({ notifications: [blockerClearedNotificationFixture, reportDeliveryNotificationFixture] }, 'ja')
    expect(html).toContain('ブロック解除')
    expect(html).toContain('この Work Item をブロックしていた項目が解除されました。')
    expect(html).not.toContain('A blocker was removed.')
  })

  test('shows three rows first and offers the rest', () => {
    const html = renderNotifications({ notifications: unreadCopies(5), unreadCount: 12 })
    expect(html.match(/data-testid="home-notification-/g)?.length).toBe(3)
    expect(html).toContain('Show 9 more')
    expect(html).toContain('>12</span>')
  })

  test('says when marking a notification read failed', () => {
    expect(renderNotifications()).not.toContain('data-testid="home-notifications-mutation-error"')
    const html = renderNotifications({ hasMutationError: true })
    expect(html).toContain('data-testid="home-notifications-mutation-error"')
    expect(html).toContain('Could not update the notification')
  })

  test('is left out when nothing is unread, and says so when loading failed', () => {
    const read = notificationFixtures.filter((notification) => notification.state === 'read')
    expect(renderNotifications({ notifications: read, unreadCount: 0, hasMore: false })).toBe('')
    const nextPageOnly = renderNotifications({ notifications: [], unreadCount: 0, hasMore: true })
    expect(nextPageOnly).toContain('data-testid="home-group-notifications"')
    expect(nextPageOnly).toContain('Load earlier notifications')
    const failed = renderNotifications({ notifications: [], hasLoadError: true })
    expect(failed).toContain('data-testid="home-notifications-error"')
    expect(failed).toContain('Reload')

    const staleRows = renderNotifications({ hasLoadError: true })
    expect(staleRows).toContain('data-testid="home-group-notifications"')
    expect(staleRows).toContain('data-testid="home-notifications-error"')
    expect(staleRows).toContain('Reload')
  })
})

describe('resolveExpandedNotificationFocus', () => {
  test('moves focus to the first notification that was hidden', () => {
    expect(resolveExpandedNotificationFocus(5, false, false)).toBe(collapsedNotificationCount)
    expect(resolveExpandedNotificationFocus(5, true, true)).toBe(collapsedNotificationCount)
  })

  test('waits for the next page, then falls back to its button or the last row', () => {
    expect(resolveExpandedNotificationFocus(3, true, true)).toBe('wait')
    expect(resolveExpandedNotificationFocus(3, true, false)).toBe('load-more')
    expect(resolveExpandedNotificationFocus(3, false, false)).toBe(2)
    expect(resolveExpandedNotificationFocus(0, false, false)).toBe('wait')
  })
})
