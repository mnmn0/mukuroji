import { describe, expect, test } from 'bun:test'
import type { NotificationCategory } from '@mukuroji/contracts'
import { NotificationError } from './notification-error'
import {
  classifyNotificationCategory,
  normalizeNotificationCategoryChannels,
  normalizeNotificationMutes,
  resolveNotificationRouting,
} from './notification-routing'

const allChannels = { inApp: true, email: true, push: true, slack: true }

/** Event types and reasons with the category each must get. */
const classificationCases: Array<[{ eventType: string, reasons: string[] }, NotificationCategory]> = [
    [{ eventType: 'approval.requested', reasons: ['approval-requested', 'mention'] }, 'action'],
    [{ eventType: 'approval.requested', reasons: [] }, 'action'],
    [{ eventType: 'pull-request.review-requested', reasons: ['review-requested'] }, 'action'],
    [{ eventType: 'agent-run.reported', reasons: ['agent-run-blocker'] }, 'action'],
    [{ eventType: 'agent-run.stalled', reasons: ['agent-run-stalled'] }, 'action'],
    [{ eventType: 'agent-run.cost-limit-reached', reasons: ['agent-run-cost-limit'] }, 'action'],
    [{ eventType: 'work-item.overdue-escalation', reasons: ['escalation'] }, 'action'],
    [{ eventType: 'work-item.due-soon', reasons: ['due-soon'] }, 'action'],
    [{ eventType: 'work-item.stale', reasons: [] }, 'action'],
    [{ eventType: 'planning-update.escalation', reasons: ['escalation'] }, 'action'],
    [{ eventType: 'timesheet.submission-reminder', reasons: ['timesheet'] }, 'action'],
    [{ eventType: 'weekly-report.submission-escalation', reasons: ['weekly-report-escalation'] }, 'action'],
    [{ eventType: 'workload.overloaded', reasons: ['workload-overload'] }, 'action'],
    [{ eventType: 'comment.created', reasons: ['mention', 'watcher'] }, 'direct'],
    [{ eventType: 'comment.replied', reasons: ['reply'] }, 'direct'],
    [{ eventType: 'comment.created', reasons: ['assignee', 'watcher'] }, 'direct'],
    [{ eventType: 'work-item.updated', reasons: ['assignment', 'status-change'] }, 'direct'],
    [{ eventType: 'triage.assigned', reasons: ['triage-assignment'] }, 'direct'],
    [{ eventType: 'workload.assignment.confirmed', reasons: ['workload-assignment'] }, 'direct'],
    [{ eventType: 'work-item.updated', reasons: ['contributor'] }, 'direct'],
    [{ eventType: 'approval.completed', reasons: ['requester'] }, 'direct'],
    [{ eventType: 'approval.completed', reasons: ['creator'] }, 'info'],
    [{ eventType: 'work-item.updated', reasons: ['creator', 'status-change'] }, 'info'],
    [{ eventType: 'work-item.blocker-removed', reasons: ['watcher'] }, 'info'],
    [{ eventType: 'work-item.updated', reasons: ['schedule-change'] }, 'info'],
    [{ eventType: 'document.comment.created', reasons: ['watcher'] }, 'info'],
    [{ eventType: 'planning-update.health-degraded', reasons: ['update-owner'] }, 'info'],
    [{ eventType: 'analytics.report.delivered', reasons: ['recipient'] }, 'info'],
]

describe('classifyNotificationCategory', () => {
  test.each(classificationCases)('classifies %o as %s', (subject, category) => {
    expect(classifyNotificationCategory(subject)).toBe(category)
  })
})

describe('resolveNotificationRouting', () => {
  test('turns off only the channels a category turned off, and never turns on a switched-off channel', () => {
    const preferences = {
      channels: { ...allChannels, push: false },
      categoryChannels: { info: { slack: false as const, email: false as const } },
    }
    const info = resolveNotificationRouting(preferences, { eventType: 'work-item.updated', reasons: ['status-change'] })
    expect(info.channels).toEqual({ inApp: true, email: false, push: false, slack: false })
    const due = resolveNotificationRouting(preferences, { eventType: 'work-item.due', reasons: ['due'] })
    expect(due.channels).toEqual({ inApp: true, email: true, push: false, slack: true })
  })

  test('mutes a Project or Team but keeps direct and action notifications when the member chose to', () => {
    const mutes = { projectKeys: ['dev#noisy'], teamIds: ['ops'], keepAction: false, keepDirect: true }
    const preferences = { channels: allChannels, mutes }
    const muted = resolveNotificationRouting(preferences, {
      eventType: 'work-item.updated', reasons: ['status-change'], projectId: 'noisy', teamId: 'dev',
    })
    expect(muted.muted).toBe(true)
    expect(Object.values(muted.channels).some(Boolean)).toBe(false)
    expect(resolveNotificationRouting(preferences, {
      eventType: 'comment.created', reasons: ['mention'], teamId: 'ops',
    }).muted).toBe(false)
    expect(resolveNotificationRouting(preferences, {
      eventType: 'approval.requested', reasons: ['approval-requested'], teamId: 'ops',
    }).muted).toBe(true)
    expect(resolveNotificationRouting(preferences, {
      eventType: 'work-item.updated', reasons: ['status-change'], projectId: 'quiet', teamId: 'dev',
    }).muted).toBe(false)
    // Project IDs are unique only inside a Team, so another Team's `noisy` is not muted.
    expect(resolveNotificationRouting(preferences, {
      eventType: 'work-item.updated', reasons: ['status-change'], projectId: 'noisy', teamId: 'qa',
    }).muted).toBe(false)
    expect(resolveNotificationRouting(preferences, {
      eventType: 'work-item.updated', reasons: ['status-change'], projectId: 'noisy',
    }).muted).toBe(false)
  })
})

describe('routing setting validation', () => {
  test('keeps only channels turned off and rejects unknown names', () => {
    expect(normalizeNotificationCategoryChannels({
      info: { slack: false, inApp: true, email: null }, action: {}, direct: null,
    })).toEqual({ info: { slack: false } })
    for (const value of [[], { mention: {} }, { info: { fax: false } }, { info: { slack: 'off' } }, { info: [] }]) {
      expect(() => normalizeNotificationCategoryChannels(value)).toThrow(NotificationError)
    }
  })

  test('sorts and de-duplicates muted IDs and rejects malformed mutes', () => {
    expect(normalizeNotificationMutes({ projectKeys: [' t#b ', 't#a', 't#b'] })).toEqual({
      projectKeys: ['t#a', 't#b'], teamIds: [], keepAction: true, keepDirect: true,
    })
    const tooMany = Array.from({ length: 101 }, (_, index) => `team#project-${index}`)
    for (const value of [
      null, { projectKeys: 't#a' }, { teamIds: [1] }, { teamIds: [''] }, { teamIds: ['a#b'] },
      { projectKeys: ['a'] }, { projectKeys: ['t#'] }, { projectKeys: ['#a'] }, { projectKeys: ['t#a#b'] },
      { projectIds: ['a'] }, { projectKeys: tooMany }, { keepAction: 'yes' }, { keepMentions: true }, { other: true },
    ]) {
      expect(() => normalizeNotificationMutes(value)).toThrow(NotificationError)
    }
  })
})
