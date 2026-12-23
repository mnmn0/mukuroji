import { describe, expect, test } from 'bun:test'
import {
  resolveNotificationPath,
} from '../src/notifications/model/paths'
import type { InboxNotification } from '../src/notifications/api'
import { isSafeApplicationPath } from '../src/shared/routing/applicationPath'

describe('notification deep links', () => {
  test('prefers a structured Team Triage target over a generic deep link', () => {
    expect(resolveNotificationPath({
      deepLink: '/inbox',
      eventType: 'triage.assigned',
      id: 'notification-triage-1',
      occurredAt: '2026-07-12T00:00:00.000Z',
      reasons: ['assigned'],
      state: 'unread',
      teamId: 'design/team',
      triageEntryId: 'entry/42',
    })).toBe('/teams/design%2Fteam/triage?entryId=entry%2F42')
  })

  test('uses structured team, project, Work Item, and comment scope', () => {
    expect(resolveNotificationPath({
      commentId: 'comment/1',
      eventType: 'comment.mentioned',
      id: 'notification-1',
      issueId: 'issue/1',
      occurredAt: '2026-07-12T00:00:00.000Z',
      projectId: 'shared launch',
      reasons: ['mention'],
      rootCommentId: 'root/1',
      state: 'unread',
      teamId: 'design/team',
    })).toBe(
      '/projects/shared%20launch/plan?teamId=design%2Fteam&issueId=issue%2F1&commentId=comment%2F1&rootCommentId=root%2F1&mode=list',
    )
  })

  test('opens a delivered report snapshot on a Team report notification', () => {
    expect(resolveNotificationPath({
      deepLink: '/reports?v=1&report=weekly-report&snapshot=snapshot-1',
      eventType: 'analytics.report.delivered',
      id: 'notification-report-1',
      occurredAt: '2026-07-12T00:00:00.000Z',
      reasons: ['report-recipient'],
      state: 'unread',
      teamId: 'core-team',
    })).toBe('/reports?v=1&report=weekly-report&snapshot=snapshot-1')
  })

  test('opens the member week for a time reminder sent before it moved to /time', () => {
    const reminder: InboxNotification = {
      eventType: 'timesheet.submission-reminder',
      id: 'notification-timesheet-1',
      occurredAt: '2026-11-30T00:00:00.000Z',
      reasons: ['timesheet'],
      state: 'unread',
      teamId: 'core-team',
    }
    expect(resolveNotificationPath({ ...reminder, deepLink: '/teams/core-team/timesheet?week=2026-11-23T01%3A00%3A00.000Z' }))
      .toBe('/time?week=2026-11-23T01%3A00%3A00.000Z')
    expect(resolveNotificationPath({ ...reminder, deepLink: '/time?week=2026-11-23T01%3A00%3A00.000Z' }))
      .toBe('/time?week=2026-11-23T01%3A00%3A00.000Z')
    // A manager's link keeps its Team view.
    expect(resolveNotificationPath({ ...reminder, eventType: 'weekly-report.submission-escalation', deepLink: '/teams/core-team/timesheet?view=team-weekly-reports&week=2026-11-23' }))
      .toBe('/teams/core-team/timesheet?view=team-weekly-reports&week=2026-11-23')
  })

  test('rejects the removed path-parameter Team Issue deep link', () => {
    expect(resolveNotificationPath({
      commentId: 'comment-1',
      deepLink: '/teams/core-team/issues/issue-1',
      eventType: 'comment.created',
      id: 'notification-1',
      occurredAt: '2026-07-12T00:00:00.000Z',
      reasons: ['watcher'],
      state: 'unread',
    })).toBeUndefined()
  })

  test('rejects external and protocol-relative deep links', () => {
    expect(isSafeApplicationPath('/focus?workItemId=work-item-1')).toBe(true)
    expect(isSafeApplicationPath('https://example.com/steal-session')).toBe(false)
    expect(isSafeApplicationPath('//example.com/steal-session')).toBe(false)
    expect(isSafeApplicationPath('/focus\\attacker.example')).toBe(false)
    expect(isSafeApplicationPath('/\n/attacker.example')).toBe(false)
    expect(isSafeApplicationPath('/\t/attacker.example')).toBe(false)
    expect(resolveNotificationPath({
      deepLink: '//example.com/steal-session',
      eventType: 'automation.failed',
      id: 'notification-1',
      occurredAt: '2026-07-12T00:00:00.000Z',
      reasons: ['watcher'],
      state: 'unread',
    })).toBeUndefined()
  })
})
