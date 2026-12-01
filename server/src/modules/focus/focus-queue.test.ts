import {
  FOCUS_SCHEMA_VERSION,
  PLANNING_SCHEMA_VERSION,
  WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
  WORK_ITEM_SCHEMA_VERSION,
  type ApprovalRequest,
  type CanonicalWorkItem,
  type FocusItem,
  type FocusPolicy,
  type FocusPolicyTarget,
  type FocusQueueResponse,
  type PlanningSnapshot,
} from '@mukuroji/contracts'
import { describe, expect, test } from 'bun:test'
import type { NotificationItem } from '../notifications'
import type { FocusSnoozeRecord } from './focus-state'
import {
  createFocusCauseFingerprint,
  createFocusQueue,
  createFocusUpdateReviewKey,
  focusQueueUsesApprovalSummary,
  focusQueueUsesScheduleBaseline,
  resolveFocusEffectivePolicies,
  type FocusRelationGraphSource,
  type FocusScheduleBaselineSource,
} from './focus-queue'

/** Optional canonical sources and recipient state used by test projections. */
type QueueFixture = {
  /** Canonical Work Items supplied to the projector. */
  workItems: readonly CanonicalWorkItem[]
  /** Optional ACL-filtered Planning snapshot. */
  planning?: PlanningSnapshot
  /** Optional authoritative semantic relation graphs. */
  relationGraphs?: readonly FocusRelationGraphSource[]
  /** Optional readable Project schedule baseline entries. */
  scheduleBaselines?: readonly FocusScheduleBaselineSource[]
  /** Optional current-reviewer approval requests. */
  approvals?: readonly ApprovalRequest[]
  /** Optional permission-filtered notification events. */
  notifications?: readonly NotificationItem[]
  /** Optional Team policy overrides. */
  teamPolicies?: readonly FocusPolicy[]
  /** Optional current-user policy override. */
  userPolicy?: FocusPolicy
  /** Optional persisted snooze or tombstone records. */
  snoozes?: readonly FocusSnoozeRecord[]
  /** Optional write-state replacements keyed by Team-qualified Work Item identity. */
  canWrite?: Readonly<Record<string, boolean>>
  /** Optional approval-decision permission replacements keyed by Work Item identity. */
  canApprove?: Readonly<Record<string, boolean>>
  /** Optional complete watch-permission map; omission grants fixtures permission by default. */
  canWatch?: Readonly<Record<string, boolean>>
  /** Optional watcher-state replacements keyed by Team-qualified Work Item identity. */
  watching?: Readonly<Record<string, boolean>>
  /** Optional evaluation instant. */
  now?: string
  /** Optional viewer key used to verify identity normalization. */
  viewerMemberKey?: string
}

describe('Focus queue projection', () => {
  test('uses real visible unresolved predecessors instead of a priority proxy', () => {
    const predecessor = createWorkItem('predecessor', 'other-member')
    const successor = createWorkItem('successor')
    const dependency: PlanningSnapshot['workItemDependencies'][number] = {
      id: 'dependency-1',
      predecessor: { teamId: 'team-a', workItemId: predecessor.id },
      successor: { teamId: 'team-a', workItemId: successor.id },
      type: 'finish-to-start',
      lagDays: 0,
      createdAt: '2026-08-09T09:00:00.000Z',
      updatedAt: '2026-08-09T09:00:00.000Z',
    }
    const queue = projectQueue({
      workItems: [predecessor, successor],
      planning: createPlanningSnapshot([predecessor, successor], [dependency]),
    })
    const blocked = findFocusItem(queue, successor.id)

    expect(blocked.section).toBe('waiting')
    expect(blocked.actionability).toEqual({ actionable: false, reasons: ['blocked'] })
    expect(blocked.signals.map((signal) => signal.type)).toEqual(['blocker'])
    expect(blocked.signals[0]?.source.id).toBe(
      'dependency-1:occurred-at:2026-08-09T09%3A00%3A00.000Z',
    )
    expect(queue.metrics.blocked).toBe(1)

    const completedPredecessor = createWorkItem(
      'predecessor',
      'other-member',
      'medium',
      'completed',
    )
    const unblockedQueue = projectQueue({
      workItems: [completedPredecessor, successor],
      planning: createPlanningSnapshot(
        [completedPredecessor, successor],
        [dependency],
      ),
    })
    expect(findFocusItem(unblockedQueue, successor.id).signals).toEqual([])
    expect(unblockedQueue.metrics.blocked).toBe(0)
  })

  test('lists open owned and contributed Work Items without a signal in Next for Home', () => {
    const owned = createWorkItem('owned-quiet')
    const contributed = withContributors(createWorkItem('contributed-quiet', 'other-member'), [
      { assignmentId: 'assignment-1', memberUserId: 'viewer', status: 'planned' },
    ])
    const unrelated = createWorkItem('unrelated-quiet', 'other-member')
    const queue = projectQueue({ workItems: [owned, contributed, unrelated] })

    for (const workItemId of [owned.id, contributed.id]) {
      const item = findFocusItem(queue, workItemId)
      expect(item.section).toBe('next')
      expect(item.signals).toEqual([])
    }
    expect(findFocusItem(queue, owned.id).involvement).toBe('owner')
    expect(findFocusItem(queue, contributed.id).involvement).toBe('contributor')
    expect(findOptionalFocusItem(queue, unrelated.id)).toBeUndefined()
  })

  test('keeps a Work Item without a signal in Next when the Now threshold is 0', () => {
    const owned = createWorkItem('owned-quiet')
    const userPolicy = createPolicy('user-policy', { type: 'user' }, 1, { nowScoreThreshold: 0 })
    const queue = projectQueue({ workItems: [owned], userPolicy })

    const item = findFocusItem(queue, owned.id)
    expect(item.signals).toEqual([])
    expect(item.section).toBe('next')
  })

  test('keeps review and mention actions available when a Work Item is blocked', () => {
    const predecessor = createWorkItem('review-predecessor', 'other-member')
    const successor = createWorkItem('blocked-review', 'viewer')
    const dependency: PlanningSnapshot['workItemDependencies'][number] = {
      id: 'review-blocker',
      predecessor: { teamId: 'team-a', workItemId: predecessor.id },
      successor: { teamId: 'team-a', workItemId: successor.id },
      type: 'finish-to-start',
      lagDays: 0,
      createdAt: '2026-08-09T09:00:00.000Z',
      updatedAt: '2026-08-09T09:00:00.000Z',
    }
    const item = findFocusItem(projectQueue({
      workItems: [predecessor, successor],
      planning: createPlanningSnapshot([predecessor, successor], [dependency]),
      notifications: [createMentionNotification(successor, 'blocked-mention')],
      canWrite: { [createTestWorkItemKey(successor)]: false },
    }), successor.id)

    expect(item.actionability).toEqual({ actionable: true, reasons: [] })
    expect(item.section).toBe('now')
  })

  test('deduplicates equivalent semantic and schedule blocker sources', () => {
    const predecessor = createWorkItem('semantic-predecessor', 'other-member')
    const baseSuccessor = createWorkItem('semantic-successor')
    const successor: CanonicalWorkItem = {
      ...baseSuccessor,
      relationIds: [`blockedBy:${predecessor.id}`],
    }
    const dependency: PlanningSnapshot['workItemDependencies'][number] = {
      id: 'schedule-copy-of-semantic-blocker',
      predecessor: { teamId: 'team-a', workItemId: predecessor.id },
      successor: { teamId: 'team-a', workItemId: successor.id },
      type: 'finish-to-start',
      lagDays: 0,
      createdAt: '2026-08-09T09:00:00.000Z',
      updatedAt: '2026-08-09T09:00:00.000Z',
    }
    const queue = projectQueue({
      workItems: [predecessor, successor],
      planning: createPlanningSnapshot([predecessor, successor], [dependency]),
      relationGraphs: [createRelationGraphSource(
        predecessor,
        successor,
        4,
        '2026-08-09T08:30:00.000Z',
      )],
    })
    const blockerSignals = findFocusItem(queue, successor.id).signals.filter((signal) =>
      signal.type === 'blocker'
    )

    expect(blockerSignals).toHaveLength(1)
    expect(blockerSignals[0]?.source.kind).toBe('work-item-relation')
    expect(blockerSignals[0]?.source.occurredAt).toBe('2026-08-09T08:30:00.000Z')
  })

  test('resurfaces a semantic blocker recreated after an exact-cause snooze', () => {
    const predecessor = createWorkItem('recurring-predecessor', 'other-member')
    const baseSuccessor = createWorkItem('recurring-successor')
    const successor: CanonicalWorkItem = {
      ...baseSuccessor,
      relationIds: [`blockedBy:${predecessor.id}`],
    }
    const firstGraph = createRelationGraphSource(
      predecessor,
      successor,
      1,
      '2026-08-09T08:30:00.000Z',
    )
    const initial = projectQueue({
      workItems: [predecessor, successor],
      relationGraphs: [firstGraph],
    })
    const initialItem = findFocusItem(initial, successor.id)
    const snooze: FocusSnoozeRecord = {
      teamId: successor.teamId,
      workItemId: successor.id,
      version: 2,
      causeFingerprint: createFocusCauseFingerprint(initialItem.signals),
      snoozedUntil: '2026-08-10T12:00:00.000Z',
      updatedAt: '2026-08-09T10:00:00.000Z',
    }

    expect(findFocusItem(projectQueue({
      workItems: [predecessor, successor],
      relationGraphs: [firstGraph],
      snoozes: [snooze],
    }), successor.id).section).toBe('snoozed')

    const recurrent = findFocusItem(projectQueue({
      workItems: [predecessor, successor],
      relationGraphs: [createRelationGraphSource(
        predecessor,
        successor,
        3,
        '2026-08-09T11:00:00.000Z',
      )],
      snoozes: [snooze],
    }), successor.id)
    expect(recurrent.section).toBe('waiting')
    expect(recurrent.snoozedUntil).toBeUndefined()
    expect(recurrent.signals[0]?.source.occurredAt).toBe('2026-08-09T11:00:00.000Z')
  })

  test('omits relation-only blockers when source occurrence evidence is unavailable', () => {
    const predecessor = createWorkItem('legacy-predecessor', 'other-member')
    const successor: CanonicalWorkItem = {
      ...createWorkItem('legacy-successor'),
      relationIds: [`blockedBy:${predecessor.id}`],
    }

    const queue = projectQueue({ workItems: [predecessor, successor] })

    expect(findFocusItem(queue, successor.id).signals).toEqual([])
  })

  test('deduplicates mention events and ranks overdue reviews transparently', () => {
    const workItem = createWorkItem(
      'review-me',
      'other-member',
      'medium',
      'started',
      '2026-08-08',
    )
    const approval: ApprovalRequest = {
      id: 'approval-1',
      teamId: 'team-a',
      issueId: workItem.id,
      revision: 4,
      status: 'pending',
      reviewers: [{ memberKey: ' Viewer ', status: 'pending' }],
      dueAt: '2026-08-08T12:00:00.000Z',
      requestedByMemberKey: 'requester',
      requestedByKind: 'member',
      createdAt: '2026-08-09T08:00:00.000Z',
      updatedAt: '2026-08-09T08:00:00.000Z',
      capabilities: { canDecide: true, canCancel: false },
      subjectType: 'work-item',
    }
    const notification: NotificationItem = {
      ...createMentionNotification(workItem, 'notification-1'),
      state: 'read',
    }
    const duplicateNotification: NotificationItem = {
      ...notification,
      id: 'notification-duplicate',
      state: 'read',
    }
    const archivedNotification: NotificationItem = {
      ...notification,
      id: 'notification-archived',
      state: 'archived',
    }
    const queue = projectQueue({
      workItems: [workItem],
      approvals: [approval],
      notifications: [notification, duplicateNotification, archivedNotification],
      canWrite: { [createTestWorkItemKey(workItem)]: false },
      viewerMemberKey: 'VIEWER',
    })
    const item = findFocusItem(queue, workItem.id)

    expect(item.section).toBe('now')
    expect(item.signals.map((signal) => signal.type)).toEqual([
      'overdue',
      'review-request',
      'mention',
    ])
    expect(item.signals.filter((signal) => signal.type === 'mention')).toHaveLength(1)
    expect(item.rank.score).toBe(220)
    expect(item.rank.components).toEqual([
      expect.objectContaining({ signalType: 'overdue', weight: 90, contribution: 90 }),
      expect.objectContaining({ signalType: 'review-request', weight: 85, contribution: 85 }),
      expect.objectContaining({ signalType: 'mention', weight: 45, contribution: 45 }),
    ])
    expect(item.actionability).toEqual({ actionable: true, reasons: [] })
    expect(queue.viewerMemberKey).toBe('viewer')
  })

  test('keeps mention attention after Inbox read or archive presentation changes', () => {
    const workItem = createWorkItem('archived-mention', 'other-member')
    const archivedNotification: NotificationItem = {
      ...createMentionNotification(workItem, 'archived-notification'),
      commentId: 'comment 1',
      deepLink: '/\\evil.example/hidden-source',
      state: 'archived',
    }
    const item = findFocusItem(projectQueue({
      workItems: [workItem],
      notifications: [archivedNotification],
      canWrite: { [createTestWorkItemKey(workItem)]: false },
    }), workItem.id)

    expect(item.signals.map((signal) => signal.type)).toEqual(['mention'])
    expect(item.signals[0]?.source.eventId).toBe(archivedNotification.eventId)
    expect(item.signals[0]?.permission.canOpenSource).toBe(true)
    expect(item.signals[0]?.source.deepLink).toBe(
      '/teams/team-a/issues?issueId=archived-mention&commentId=comment+1',
    )
    expect(item.signals[0]?.resolution.condition).toBe('source-removed')
  })

  test('does not make a reviewer request actionable without approval permission', () => {
    const workItem = createWorkItem('approval-permission-required', 'other-member')
    const approval: ApprovalRequest = {
      id: 'approval-permission-required-1',
      teamId: workItem.teamId,
      issueId: workItem.id,
      revision: 1,
      status: 'pending',
      reviewers: [{ memberKey: 'viewer', status: 'pending' }],
      dueAt: '2026-08-12T12:00:00.000Z',
      requestedByMemberKey: 'requester',
      requestedByKind: 'member',
      createdAt: '2026-08-09T08:00:00.000Z',
      updatedAt: '2026-08-09T08:00:00.000Z',
      capabilities: { canDecide: true, canCancel: false },
      subjectType: 'work-item',
    }
    const item = findFocusItem(projectQueue({
      workItems: [workItem],
      approvals: [approval],
      canApprove: { [createTestWorkItemKey(workItem)]: false },
      canWrite: { [createTestWorkItemKey(workItem)]: false },
    }), workItem.id)

    expect(item.signals.map((signal) => signal.type)).toEqual(['review-request'])
    expect(item.actionability).toEqual({
      actionable: false,
      reasons: ['no-permitted-primary-action'],
    })
    expect(item.section).toBe('waiting')
  })

  test('projects an owned pending approval aggregate as external waiting work', () => {
    const baseWorkItem = createWorkItem('awaiting-approval')
    const workItem: CanonicalWorkItem = {
      ...baseWorkItem,
      approvalSummary: {
        pendingCount: 2,
        overdueCount: 0,
        approvedCount: 0,
        rejectedCount: 0,
        changesRequestedCount: 0,
        nextDueAt: '2026-08-10T12:00:00.000Z',
        updatedAt: '2026-08-09T10:30:00.000Z',
      },
    }
    const item = findFocusItem(projectQueue({ workItems: [workItem] }), workItem.id)

    expect(item.signals.map((signal) => signal.type)).toEqual(['approval'])
    expect(item.rank.score).toBe(60)
    expect(item.section).toBe('waiting')
    expect(item.actionability).toEqual({
      actionable: false,
      reasons: ['awaiting-external-action'],
    })
    expect(item.capabilities.assign).toBe(false)
    expect(item.signals[0]?.source.occurredAt).toBe('2026-08-09T10:30:00.000Z')
    expect(item.signals[0]?.freshness.sourceVersion).toBeUndefined()
  })

  test('preserves unrelated approval aggregate beside the viewer review request', () => {
    const baseWorkItem = createWorkItem('mixed-approval-ownership')
    const workItem: CanonicalWorkItem = {
      ...baseWorkItem,
      approvalSummary: {
        pendingCount: 2,
        overdueCount: 0,
        approvedCount: 0,
        rejectedCount: 0,
        changesRequestedCount: 0,
        nextDueAt: '2026-08-11T12:00:00.000Z',
        pendingDueAt: [
          '2026-08-10T12:00:00.000Z',
          '2026-08-11T12:00:00.000Z',
        ],
        updatedAt: '2026-08-09T10:30:00.000Z',
      },
    }
    const approval: ApprovalRequest = {
      id: 'viewer-approval-1',
      teamId: workItem.teamId,
      issueId: workItem.id,
      revision: 1,
      status: 'pending',
      reviewers: [{ memberKey: 'viewer', status: 'pending' }],
      dueAt: '2026-08-10T12:00:00.000Z',
      requestedByMemberKey: 'requester',
      requestedByKind: 'member',
      createdAt: '2026-08-09T08:00:00.000Z',
      updatedAt: '2026-08-09T08:00:00.000Z',
      capabilities: { canDecide: true, canCancel: false },
      subjectType: 'work-item',
    }

    const item = findFocusItem(projectQueue({
      workItems: [workItem],
      approvals: [approval],
    }), workItem.id)

    expect(item.signals.map((signal) => signal.type)).toEqual([
      'approval',
      'review-request',
    ])
    expect(item.signals[0]?.freshness.validUntil).toBe('2026-08-11T12:00:00.000Z')
    expect(item.rank.score).toBe(145)
  })

  test('preserves the remaining approval deadline after excluding a review request', () => {
    const baseWorkItem = createWorkItem('remaining-approval-deadline')
    const viewerDueAt = '2026-08-10T12:00:00.000Z'
    const remainingDueAt = '2026-08-11T12:00:00.000Z'
    const workItem: CanonicalWorkItem = {
      ...baseWorkItem,
      approvalSummary: {
        pendingCount: 2,
        overdueCount: 0,
        approvedCount: 0,
        rejectedCount: 0,
        changesRequestedCount: 0,
        nextDueAt: viewerDueAt,
        pendingDueAt: [viewerDueAt, remainingDueAt],
        updatedAt: '2026-08-09T10:30:00.000Z',
      },
    }
    const approval: ApprovalRequest = {
      id: 'viewer-approval-remaining-deadline',
      teamId: workItem.teamId,
      issueId: workItem.id,
      revision: 1,
      status: 'pending',
      reviewers: [{ memberKey: 'viewer', status: 'pending' }],
      dueAt: viewerDueAt,
      requestedByMemberKey: 'requester',
      requestedByKind: 'member',
      createdAt: '2026-08-09T08:00:00.000Z',
      updatedAt: '2026-08-09T08:00:00.000Z',
      capabilities: { canDecide: true, canCancel: false },
      subjectType: 'work-item',
    }

    const item = findFocusItem(projectQueue({
      workItems: [workItem],
      approvals: [approval],
    }), workItem.id)

    expect(item.signals[0]?.freshness.validUntil).toBe(remainingDueAt)
  })

  test('preserves a shared deadline for an unrelated approval', () => {
    const baseWorkItem = createWorkItem('shared-approval-deadline')
    const sharedDueAt = '2026-08-10T12:00:00.000Z'
    const workItem: CanonicalWorkItem = {
      ...baseWorkItem,
      approvalSummary: {
        pendingCount: 2,
        overdueCount: 0,
        approvedCount: 0,
        rejectedCount: 0,
        changesRequestedCount: 0,
        nextDueAt: sharedDueAt,
        pendingDueAt: [sharedDueAt, sharedDueAt],
        updatedAt: '2026-08-09T10:30:00.000Z',
      },
    }
    const approval: ApprovalRequest = {
      id: 'viewer-approval-shared-deadline',
      teamId: workItem.teamId,
      issueId: workItem.id,
      revision: 1,
      status: 'pending',
      reviewers: [{ memberKey: 'viewer', status: 'pending' }],
      dueAt: sharedDueAt,
      requestedByMemberKey: 'requester',
      requestedByKind: 'member',
      createdAt: '2026-08-09T08:00:00.000Z',
      updatedAt: '2026-08-09T08:00:00.000Z',
      capabilities: { canDecide: true, canCancel: false },
      subjectType: 'work-item',
    }

    const item = findFocusItem(projectQueue({
      workItems: [workItem],
      approvals: [approval],
    }), workItem.id)

    expect(item.signals[0]?.freshness.validUntil).toBe(sharedDueAt)
  })

  test('projects SLA breaches and near active cycle boundaries from effective policy', () => {
    const workItem = createWorkItem(
      'cycle-item',
      'viewer',
      'medium',
      'started',
      '',
      2,
      '2026-08-09T08:00:00.000Z',
      '2026-08-05T08:00:00.000Z',
    )
    const cycle: PlanningSnapshot['entities'][number] = {
      id: 'cycle-1',
      type: 'cycle',
      title: 'Current cycle',
      ownerMemberKey: 'viewer',
      status: 'active',
      health: 'on-track',
      rollupHealth: 'on-track',
      risk: 'none',
      progressMode: 'automatic',
      progress: 50,
      linkedWorkItemCount: 1,
      baseline: { startDate: '2026-08-01', endDate: '2026-08-10' },
      forecast: { startDate: '2026-08-01', endDate: '2026-08-10' },
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-09T00:00:00.000Z',
    }
    const planning = createPlanningSnapshot([workItem], [], [{
      teamId: 'team-a',
      workItemId: workItem.id,
      cycleId: cycle.id,
      goalIds: [],
      createdAt: '2026-08-01T00:00:00.000Z',
    }], [cycle])
    const queue = projectQueue({
      workItems: [workItem],
      planning,
      userPolicy: createPolicy('user-policy', { type: 'user' }, 1, { slaAnchor: 'created' }),
    })
    const item = findFocusItem(queue, workItem.id)

    expect(item.signals.map((signal) => signal.type)).toEqual(['sla', 'cycle'])
    expect(item.rank.score).toBe(100)
    expect(item.section).toBe('now')
    expect(item.signals.find((signal) => signal.type === 'sla')?.source.occurredAt)
      .toBe('2026-08-08T08:00:00.000Z')
    const slaSignal = item.signals.find((signal) => signal.type === 'sla')
    const effectivePolicy = queue.effectivePolicies.find((policy) =>
      policy.id === item.effectivePolicyId
    )
    if (!effectivePolicy) throw new Error('Expected an effective Focus policy.')
    expect(slaSignal?.source.id).not.toContain(effectivePolicy.fingerprint)
    expect(slaSignal?.freshness.sourceVersion).toBeUndefined()
  })

  test('keeps an SLA snooze across unrelated policy revisions', () => {
    const workItem = createWorkItem(
      'sla-snoozed',
      'viewer',
      'medium',
      'started',
      '',
      1,
      '2026-08-09T09:00:00.000Z',
      '2026-08-05T08:00:00.000Z',
    )
    const firstPolicy = createPolicy(
      'user-policy',
      { type: 'user' },
      1,
      { weights: { mention: 45 }, slaAnchor: 'created' },
    )
    const initial = findFocusItem(projectQueue({
      workItems: [workItem],
      userPolicy: firstPolicy,
    }), workItem.id)
    const firstSla = initial.signals.find((signal) => signal.type === 'sla')
    if (!firstSla) throw new Error('Expected an SLA signal.')
    const snooze: FocusSnoozeRecord = {
      teamId: workItem.teamId,
      workItemId: workItem.id,
      version: 1,
      causeFingerprint: createFocusCauseFingerprint(initial.signals),
      snoozedUntil: '2026-08-10T12:00:00.000Z',
      updatedAt: '2026-08-09T10:00:00.000Z',
    }
    const secondPolicy = createPolicy(
      'user-policy',
      { type: 'user' },
      2,
      { weights: { mention: 46 }, slaAnchor: 'created' },
    )
    const revised = findFocusItem(projectQueue({
      workItems: [workItem],
      userPolicy: secondPolicy,
      snoozes: [snooze],
    }), workItem.id)
    const secondSla = revised.signals.find((signal) => signal.type === 'sla')

    expect(secondSla?.source.id).toBe(firstSla.source.id)
    expect(revised.section).toBe('snoozed')
    expect(revised.snoozedUntil).toBe(snooze.snoozedUntil)
  })

  test('measures SLA from the planned start date so planned future work carries no SLA', () => {
    const tokyoPolicy = {
      timeZone: 'Asia/Tokyo',
      workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
      holidays: [],
    } satisfies CanonicalWorkItem['schedule']['calendarPolicy']
    const longAgo = '2026-07-01T00:00:00.000Z'
    const future: CanonicalWorkItem = {
      ...createWorkItem('planned-future', 'viewer', 'medium', 'unstarted', '', 1, longAgo, longAgo),
      dueDate: '2026-09-30',
      schedule: {
        mode: 'date-range',
        startDate: '2026-09-01',
        endDate: '2026-09-30',
        durationDays: 22,
        calendarPolicy: tokyoPolicy,
      },
    }
    const pastStart: CanonicalWorkItem = {
      ...future,
      id: 'planned-past',
      title: 'planned-past',
      schedule: { ...future.schedule, mode: 'date-range', startDate: '2026-08-05', endDate: '2026-09-30', durationDays: 41 },
    }
    const notStartedDueOnly = createWorkItem(
      'due-only',
      'viewer',
      'medium',
      'unstarted',
      '2026-09-30',
      1,
      longAgo,
      longAgo,
    )
    const startedDueOnly: CanonicalWorkItem = {
      ...createWorkItem('started-due-only', 'viewer', 'medium', 'started', '2026-09-30', 1, longAgo, longAgo),
      actualStartDate: '2026-08-06',
    }
    const queue = projectQueue({
      workItems: [future, pastStart, notStartedDueOnly, startedDueOnly],
    })
    const slaOf = (workItemId: string) => findOptionalFocusItem(queue, workItemId)?.signals
      .find((signal) => signal.type === 'sla')

    expect(slaOf(future.id)).toBeUndefined()
    expect(slaOf(notStartedDueOnly.id)).toBeUndefined()
    // 2026-08-05 00:00 in Asia/Tokyo is 2026-08-04T15:00Z; plus the default 72 hours.
    expect(slaOf(pastStart.id)?.source.occurredAt).toBe('2026-08-07T15:00:00.000Z')
    // Without a planned start the actual start date is used.
    expect(slaOf(startedDueOnly.id)?.source.occurredAt).toBe('2026-08-09T00:00:00.000Z')

    const createdAnchorQueue = projectQueue({
      workItems: [future],
      userPolicy: createPolicy('user-policy', { type: 'user' }, 1, { slaAnchor: 'created' }),
    })
    expect(findFocusItem(createdAnchorQueue, future.id).signals.map((signal) => signal.type))
      .toEqual(['sla'])
  })

  test('limits SLA to targeted Work Item Types and lets a Team turn it off', () => {
    const createdAt = '2026-08-01T00:00:00.000Z'
    const request: CanonicalWorkItem = {
      ...createWorkItem('request-item', 'viewer', 'medium', 'started', '', 1, createdAt, createdAt),
      workItemTypeId: 'request',
    }
    const task = createWorkItem('legacy-task', 'viewer', 'medium', 'started', '', 1, createdAt, createdAt)
    const teamPolicy = createPolicy(
      'team-policy',
      { type: 'team', teamId: 'team-a' },
      1,
      { slaAnchor: 'created', slaWorkItemTypeIds: ['request'] },
    )
    const queue = projectQueue({ workItems: [request, task], teamPolicies: [teamPolicy] })

    expect(findFocusItem(queue, request.id).signals.map((signal) => signal.type)).toEqual(['sla'])
    expect(findFocusItem(queue, task.id).signals).toEqual([])
    expect(queue.effectivePolicies[0]?.settings).toMatchObject({
      slaEnabled: true,
      slaAnchor: 'created',
      slaWorkItemTypeIds: ['request'],
    })

    const defaultTypeQueue = projectQueue({
      workItems: [request, task],
      teamPolicies: [createPolicy(
        'team-policy',
        { type: 'team', teamId: 'team-a' },
        2,
        { slaAnchor: 'created', slaWorkItemTypeIds: ['default'] },
      )],
    })
    expect(findFocusItem(defaultTypeQueue, request.id).signals).toEqual([])
    expect(findFocusItem(defaultTypeQueue, task.id).signals.map((signal) => signal.type))
      .toEqual(['sla'])

    const disabledQueue = projectQueue({
      workItems: [request, task],
      teamPolicies: [createPolicy(
        'team-policy',
        { type: 'team', teamId: 'team-a' },
        3,
        { slaAnchor: 'created', slaEnabled: false },
      )],
    })
    expect(findFocusItem(disabledQueue, request.id).signals).toEqual([])
    expect(findFocusItem(disabledQueue, task.id).signals).toEqual([])
  })

  test('shows health update deadlines that are near or past to the update owner only', () => {
    const initiative: PlanningSnapshot['entities'][number] = {
      id: 'initiative-1',
      type: 'initiative',
      title: 'Launch initiative',
      ownerMemberKey: 'viewer',
      status: 'active',
      health: 'on-track',
      rollupHealth: 'on-track',
      risk: 'none',
      progressMode: 'automatic',
      progress: 0,
      linkedWorkItemCount: 0,
      baseline: { startDate: '2026-08-01', endDate: '2026-09-30' },
      forecast: { startDate: '2026-08-01', endDate: '2026-09-30' },
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
    }
    const cadence = (
      nextDueAt: string,
      updateOwnerMemberKey = 'Viewer',
    ): NonNullable<PlanningSnapshot['updateTargets'][number]['cadence']> => ({
      updateOwnerMemberKey,
      cadence: { unit: 'week', count: 1 },
      timeZone: 'UTC',
      nextDueAt,
      reminderHoursBefore: 24,
    })
    const planning: PlanningSnapshot = {
      ...createPlanningSnapshot([], [], [], [initiative]),
      updateTargets: [
        {
          target: { type: 'project', teamId: 'team-a', projectId: 'project-due-soon' },
          cadence: cadence('2026-08-10T09:00:00.000Z'),
          updateState: 'stale',
          latestVersion: 1,
          updatedAt: '2026-08-01T00:00:00.000Z',
        },
        {
          target: { type: 'initiative', entityId: initiative.id },
          cadence: cadence('2026-08-09T09:00:00.000Z'),
          updateState: 'overdue',
          latestVersion: 0,
          updatedAt: '2026-08-01T00:00:00.000Z',
        },
        {
          target: { type: 'project', teamId: 'team-a', projectId: 'project-current' },
          cadence: cadence('2026-08-14T09:00:00.000Z'),
          updateState: 'current',
          latestVersion: 1,
          updatedAt: '2026-08-01T00:00:00.000Z',
        },
        {
          target: { type: 'project', teamId: 'team-a', projectId: 'project-other-owner' },
          cadence: cadence('2026-08-09T09:00:00.000Z', 'someone-else'),
          updateState: 'overdue',
          latestVersion: 0,
          updatedAt: '2026-08-01T00:00:00.000Z',
        },
        {
          target: { type: 'project', teamId: 'team-a', projectId: 'project-archived' },
          cadence: cadence('2026-08-09T09:00:00.000Z'),
          updateState: 'overdue',
          latestVersion: 0,
          archivedAt: '2026-08-02T00:00:00.000Z',
          updatedAt: '2026-08-02T00:00:00.000Z',
        },
      ],
    }
    const queue = createFocusQueue({
      now: '2026-08-09T12:00:00.000Z',
      viewerMemberKey: 'viewer',
      workItems: [],
      planning,
      projectTitlesByKey: new Map([['team-a\0project-due-soon', 'Due soon project']]),
      reviewerApprovals: [],
      notifications: [],
      teamPolicies: [],
      snoozeRecords: [],
      canApproveByWorkItemKey: {},
      canWriteByWorkItemKey: {},
      canWatchByWorkItemKey: {},
      watchingByWorkItemKey: {},
    })

    expect(queue.updateDeadlines).toEqual([
      {
        id: 'update-due:initiative:initiative-1:2026-08-09T09%3A00%3A00.000Z',
        target: { type: 'initiative', entityId: 'initiative-1' },
        title: 'Launch initiative',
        state: 'overdue',
        dueAt: '2026-08-09T09:00:00.000Z',
        deepLink: '/planning/portfolio?targetType=initiative&entityId=initiative-1',
      },
      {
        id: 'update-due:project:team-a:project-due-soon:2026-08-10T09%3A00%3A00.000Z',
        target: { type: 'project', teamId: 'team-a', projectId: 'project-due-soon' },
        title: 'Due soon project',
        state: 'due-soon',
        dueAt: '2026-08-10T09:00:00.000Z',
        deepLink: '/planning/portfolio?targetType=project&teamId=team-a&projectId=project-due-soon',
      },
    ])

    // Publishing an update moves the cadence to its next deadline, which clears the entry.
    const published = createFocusQueue({
      now: '2026-08-09T12:00:00.000Z',
      viewerMemberKey: 'viewer',
      workItems: [],
      planning: {
        ...planning,
        updateTargets: planning.updateTargets.map((summary) =>
          summary.target.type === 'initiative'
            ? { ...summary, cadence: cadence('2026-08-16T09:00:00.000Z'), latestVersion: 1 }
            : summary
        ),
      },
      reviewerApprovals: [],
      notifications: [],
      teamPolicies: [],
      snoozeRecords: [],
      canApproveByWorkItemKey: {},
      canWriteByWorkItemKey: {},
      canWatchByWorkItemKey: {},
      watchingByWorkItemKey: {},
    })
    expect(published.updateDeadlines?.map((deadline) => deadline.target)).toEqual([
      { type: 'project', teamId: 'team-a', projectId: 'project-due-soon' },
    ])
    expect(published.updateDeadlines?.[0]?.title).toBeUndefined()
  })

  test('shows unacknowledged latest updates to the cadence reviewer only', () => {
    const latest = (
      version: number,
      authorMemberKey: string,
      createdAt: string,
    ): NonNullable<PlanningSnapshot['updateTargets'][number]['latestUpdate']> => ({
      id: `update-${version}`,
      version,
      health: 'at-risk',
      risk: 'medium',
      summary: 'Weekly report',
      progressSnapshot: { percent: 40, linkedWorkItemCount: 2 },
      authorMemberKey,
      coveredDueAt: '2026-08-07T00:00:00.000Z',
      createdAt,
    })
    const cadence = (
      reviewerMemberKey?: string,
    ): NonNullable<PlanningSnapshot['updateTargets'][number]['cadence']> => ({
      updateOwnerMemberKey: 'author',
      cadence: { unit: 'week', count: 1 },
      timeZone: 'UTC',
      nextDueAt: '2026-08-14T00:00:00.000Z',
      reminderHoursBefore: 24,
      ...(reviewerMemberKey ? { reviewerMemberKey } : {}),
    })
    const planning: PlanningSnapshot = {
      ...createPlanningSnapshot([], [], [], []),
      updateTargets: [
        {
          target: { type: 'team', teamId: 'team-a' },
          cadence: cadence('Viewer'),
          updateState: 'current',
          latestVersion: 2,
          latestUpdate: latest(2, 'author', '2026-08-07T10:00:00.000Z'),
          updatedAt: '2026-08-07T10:00:00.000Z',
        },
        {
          target: { type: 'project', teamId: 'team-a', projectId: 'project-acknowledged' },
          cadence: cadence('viewer'),
          updateState: 'current',
          latestVersion: 1,
          latestUpdate: latest(1, 'author', '2026-08-06T10:00:00.000Z'),
          updatedAt: '2026-08-06T10:00:00.000Z',
        },
        {
          target: { type: 'project', teamId: 'team-a', projectId: 'project-other-reviewer' },
          cadence: cadence('someone-else'),
          updateState: 'current',
          latestVersion: 1,
          latestUpdate: latest(1, 'author', '2026-08-05T10:00:00.000Z'),
          updatedAt: '2026-08-05T10:00:00.000Z',
        },
        {
          target: { type: 'project', teamId: 'team-a', projectId: 'project-own-update' },
          cadence: cadence('viewer'),
          updateState: 'current',
          latestVersion: 1,
          latestUpdate: latest(1, 'viewer', '2026-08-04T10:00:00.000Z'),
          updatedAt: '2026-08-04T10:00:00.000Z',
        },
        {
          // Without an explicit reviewer, the escalation member reviews the update.
          target: { type: 'project', teamId: 'team-a', projectId: 'project-escalation-reviewer' },
          cadence: { ...cadence(), escalationMemberKey: 'viewer' },
          updateState: 'current',
          latestVersion: 1,
          latestUpdate: latest(1, 'author', '2026-08-03T10:00:00.000Z'),
          updatedAt: '2026-08-03T10:00:00.000Z',
        },
        {
          // An explicit reviewer replaces the escalation member as reviewer.
          target: { type: 'project', teamId: 'team-a', projectId: 'project-explicit-reviewer' },
          cadence: { ...cadence('someone-else'), escalationMemberKey: 'viewer' },
          updateState: 'current',
          latestVersion: 1,
          latestUpdate: latest(1, 'author', '2026-08-02T10:00:00.000Z'),
          updatedAt: '2026-08-02T10:00:00.000Z',
        },
        {
          target: { type: 'project', teamId: 'team-a', projectId: 'project-no-update' },
          cadence: cadence('viewer'),
          updateState: 'missing',
          latestVersion: 0,
          updatedAt: '2026-08-04T10:00:00.000Z',
        },
      ],
    }
    const input = {
      now: '2026-08-09T12:00:00.000Z',
      viewerMemberKey: 'viewer',
      workItems: [],
      planning,
      reviewerApprovals: [],
      notifications: [],
      teamPolicies: [],
      snoozeRecords: [],
      canApproveByWorkItemKey: {},
      canWriteByWorkItemKey: {},
      canWatchByWorkItemKey: {},
      watchingByWorkItemKey: {},
    }
    const queue = createFocusQueue({
      ...input,
      acknowledgedUpdateKeys: new Set([
        createFocusUpdateReviewKey(
          { type: 'project', teamId: 'team-a', projectId: 'project-acknowledged' },
          1,
        ),
        // An acknowledgement of an older version does not hide the latest one.
        createFocusUpdateReviewKey({ type: 'team', teamId: 'team-a' }, 1),
      ]),
    })

    expect(queue.updateReviews?.map((review) => review.target)).toEqual([
      { type: 'project', teamId: 'team-a', projectId: 'project-escalation-reviewer' },
      { type: 'team', teamId: 'team-a' },
    ])
    expect(queue.updateReviews?.slice(1)).toEqual([{
      id: `update-review:${encodeURIComponent(JSON.stringify(['team', 'team-a', 2]))}`,
      target: { type: 'team', teamId: 'team-a' },
      version: 2,
      health: 'at-risk',
      summary: 'Weekly report',
      authorMemberKey: 'author',
      publishedAt: '2026-08-07T10:00:00.000Z',
      deepLink: '/planning/portfolio?targetType=team&teamId=team-a',
    }])
    expect(createFocusQueue(input).updateReviews).toEqual([])
  })

  test('applies Team overrides before user overrides and preserves deterministic Team order', () => {
    const teamPolicy = createPolicy(
      'team-policy',
      { type: 'team', teamId: 'team-a' },
      2,
      { weights: { urgent: 120 }, dueSoonDays: 8 },
    )
    const userPolicy = createPolicy(
      'user-policy',
      { type: 'user' },
      3,
      { weights: { urgent: 130 }, dueSoonDays: 5 },
    )
    const policies = resolveFocusEffectivePolicies({
      teamIds: ['team-b', 'team-a', 'team-a'],
      teamPolicies: [teamPolicy],
      userPolicy,
    })

    expect(policies.map((policy) => policy.teamId)).toEqual(['team-a', 'team-b'])
    expect(policies[0]?.settings.weights.urgent).toBe(130)
    expect(policies[0]?.settings.dueSoonDays).toBe(5)
    expect(policies[0]?.provenance.map((entry) => entry.source)).toEqual([
      'default',
      'team',
      'user',
    ])
    expect(policies[1]?.settings.weights.urgent).toBe(130)
    expect(policies[1]?.provenance.map((entry) => entry.source)).toEqual([
      'default',
      'user',
    ])
  })

  test('keeps snooze across unrelated revisions and wakes for a changed cause set', () => {
    const original: CanonicalWorkItem = {
      ...createWorkItem('snoozed', 'viewer', 'high'),
      priorityUpdatedAt: '2026-08-09T08:30:00.000Z',
    }
    const initial = projectQueue({ workItems: [original] })
    const initialItem = findFocusItem(initial, original.id)
    const fingerprint = createFocusCauseFingerprint(initialItem.signals)
    const refreshedItem = findFocusItem(projectQueue({
      workItems: [original],
      now: '2026-08-09T12:01:00.000Z',
    }), original.id)
    expect(refreshedItem.version).toBe(initialItem.version)
    expect(fingerprint).toMatch(/^focus-cause-v2-[0-9a-f]{64}$/u)
    const snooze: FocusSnoozeRecord = {
      teamId: original.teamId,
      workItemId: original.id,
      version: 7,
      causeFingerprint: fingerprint,
      snoozedUntil: '2026-08-10T12:00:00.000Z',
      updatedAt: '2026-08-09T10:00:00.000Z',
    }
    const snoozedQueue = projectQueue({ workItems: [original], snoozes: [snooze] })
    const snoozedItem = findFocusItem(snoozedQueue, original.id)

    expect(snoozedItem.section).toBe('snoozed')
    expect(snoozedItem.snoozeRevision).toBe(7)
    expect(snoozedItem.snoozedUntil).toBe(snooze.snoozedUntil)

    const unrelatedRevision: CanonicalWorkItem = {
      ...original,
      revision: 2,
      title: 'Unrelated title edit',
      updatedAt: '2026-08-09T11:00:00.000Z',
    }
    const revisedQueue = projectQueue({ workItems: [unrelatedRevision], snoozes: [snooze] })
    const revisedItem = findFocusItem(revisedQueue, unrelatedRevision.id)
    expect(revisedItem.section).toBe('snoozed')
    expect(revisedItem.snoozeRevision).toBe(7)
    expect(revisedItem.version).not.toBe(snoozedItem.version)

    const recurrent: CanonicalWorkItem = {
      ...unrelatedRevision,
      revision: 3,
      priorityUpdatedAt: '2026-08-09T11:30:00.000Z',
      updatedAt: '2026-08-09T11:30:00.000Z',
    }
    const recurrentItem = findFocusItem(projectQueue({
      workItems: [recurrent],
      snoozes: [snooze],
    }), recurrent.id)
    expect(recurrentItem.section).toBe('now')
    expect(recurrentItem.snoozedUntil).toBeUndefined()

    const changedCause = createWorkItem(
      'snoozed',
      'viewer',
      'high',
      'started',
      '2026-08-10',
      4,
      '2026-08-09T11:30:00.000Z',
    )
    changedCause.dueDateUpdatedAt = '2026-08-09T11:30:00.000Z'
    const changedQueue = projectQueue({ workItems: [changedCause], snoozes: [snooze] })
    const changedItem = findFocusItem(changedQueue, changedCause.id)
    expect(changedItem.section).toBe('now')
    expect(changedItem.snoozedUntil).toBeUndefined()

    const expiredQueue = projectQueue({
      workItems: [original],
      snoozes: [snooze],
      now: '2026-08-11T12:00:00.000Z',
    })
    expect(findFocusItem(expiredQueue, original.id).section).toBe('now')
  })

  test('versions the full Work Item snapshot with canonical object ordering', () => {
    const base: CanonicalWorkItem = {
      ...createWorkItem('aggregate-version', 'viewer', 'high'),
      priorityUpdatedAt: '2026-08-09T08:30:00.000Z',
      customFieldValues: { beta: 2, alpha: 1 },
      approvalSummary: {
        pendingCount: 1,
        overdueCount: 0,
        approvedCount: 0,
        rejectedCount: 0,
        changesRequestedCount: 0,
        updatedAt: '2026-08-09T09:30:00.000Z',
      },
    }
    const initial = findFocusItem(projectQueue({ workItems: [base] }), base.id)
    const reordered: CanonicalWorkItem = {
      ...base,
      customFieldValues: { alpha: 1, beta: 2 },
    }
    const reorderedItem = findFocusItem(
      projectQueue({ workItems: [reordered] }),
      reordered.id,
    )
    expect(reorderedItem.version).toBe(initial.version)

    const currentSummary = reordered.approvalSummary
    if (currentSummary === undefined) throw new Error('Expected approval summary fixture.')
    const changedDerivedSnapshot: CanonicalWorkItem = {
      ...reordered,
      approvalSummary: {
        ...currentSummary,
        approvedCount: 1,
      },
    }
    const changedItem = findFocusItem(
      projectQueue({ workItems: [changedDerivedSnapshot] }),
      changedDerivedSnapshot.id,
    )
    expect(changedItem.version).not.toBe(initial.version)
  })

  test('places read-only active work in Waiting and terminal owned work in Done', () => {
    const readOnly = createWorkItem('read-only', 'viewer', 'high')
    const completed = createWorkItem('completed', 'viewer', 'medium', 'completed')
    const queue = projectQueue({
      workItems: [readOnly, completed],
      canWrite: { [createTestWorkItemKey(readOnly)]: false },
      canWatch: {},
    })

    expect(findFocusItem(queue, readOnly.id).actionability).toEqual({
      actionable: false,
      reasons: ['no-permitted-primary-action'],
    })
    expect(findFocusItem(queue, completed.id).capabilities.changeStatus).toBe(true)
    expect(findFocusItem(queue, readOnly.id).capabilities.watch).toBe(false)
    expect(findFocusItem(queue, readOnly.id).section).toBe('waiting')
    expect(findFocusItem(queue, completed.id).section).toBe('done')
    expect(queue.sections.map((section) => section.section)).toEqual([
      'now',
      'next',
      'waiting',
      'snoozed',
      'done',
    ])
  })

  test('retains Done inclusively for 30 days without aging active signals out', () => {
    const recentTerminal = createWorkItem(
      'recent-terminal',
      'viewer',
      'medium',
      'completed',
      '',
      1,
      '2026-07-20T12:00:00.000Z',
      '2026-07-01T12:00:00.000Z',
    )
    const boundaryTerminal = createWorkItem(
      'boundary-terminal',
      'viewer',
      'medium',
      'canceled',
      '',
      1,
      '2026-07-10T12:00:00.000Z',
      '2026-07-01T12:00:00.000Z',
    )
    const oldTerminal = createWorkItem(
      'old-terminal',
      'viewer',
      'medium',
      'completed',
      '',
      1,
      '2026-07-10T11:59:59.999Z',
      '2026-07-01T12:00:00.000Z',
    )
    const oldActive: CanonicalWorkItem = {
      ...createWorkItem(
        'old-active',
        'viewer',
        'high',
        'started',
        '',
        1,
        '2025-01-01T12:00:00.000Z',
        '2025-01-01T12:00:00.000Z',
      ),
      priorityUpdatedAt: '2025-01-01T12:00:00.000Z',
    }
    const queue = projectQueue({
      workItems: [recentTerminal, boundaryTerminal, oldTerminal, oldActive],
      now: '2026-08-09T12:00:00.000Z',
    })

    expect(findFocusItem(queue, recentTerminal.id).section).toBe('done')
    expect(findFocusItem(queue, boundaryTerminal.id).section).toBe('done')
    expect(findOptionalFocusItem(queue, oldTerminal.id)).toBeUndefined()
    expect(findFocusItem(queue, oldActive.id).section).toBe('now')
  })

  test('separates accountable ownership from contribution and mention relevance', () => {
    const owned = createWorkItem('owned', 'viewer', 'high')
    const contributed = withContributors(
      createWorkItem(
        'contributed',
        'owner-member',
        'high',
        'started',
        '',
        1,
        '2026-08-09T09:00:00.000Z',
        '2026-08-01T08:00:00.000Z',
      ),
      [{ assignmentId: 'a'.repeat(32), memberUserId: 'viewer', status: 'in-progress' }],
    )
    const mentioned = createWorkItem('mentioned', 'other-member')
    const queue = projectQueue({
      workItems: [owned, contributed, mentioned],
      notifications: [createMentionNotification(mentioned, 'mention-notification')],
      viewerMemberKey: ' Viewer ',
    })

    expect(findFocusItem(queue, owned.id).involvement).toBe('owner')
    const contributor = findFocusItem(queue, contributed.id)
    expect(contributor.involvement).toBe('contributor')
    expect(contributor.signals.map((signal) => signal.type)).toEqual(['urgent'])
    expect(contributor.capabilities.assign).toBe(false)
    expect(contributor.capabilities.complete).toBe(true)
    expect(contributor.section).toBe('now')
    expect(findFocusItem(queue, owned.id).capabilities.assign).toBe(false)
    const related = findFocusItem(queue, mentioned.id)
    expect(related.involvement).toBe('related')
    expect(related.capabilities.assign).toBe(true)
  })

  test('keeps the owner accountable and gives contributors the execution signals only', () => {
    const ownerAlsoListed = withContributors(
      createWorkItem('owner-listed', 'viewer', 'high'),
      [{ assignmentId: 'b'.repeat(32), memberUserId: 'viewer', status: 'planned' }],
    )
    const overdueContribution = withContributors(
      createWorkItem(
        'overdue-contribution',
        'owner-member',
        'medium',
        'started',
        '2026-08-01',
        1,
        '2026-08-09T09:00:00.000Z',
        '2026-08-01T08:00:00.000Z',
      ),
      [{ assignmentId: 'c'.repeat(32), memberUserId: 'viewer', status: 'planned' }],
    )
    const queue = projectQueue({ workItems: [ownerAlsoListed, overdueContribution] })

    expect(findFocusItem(queue, ownerAlsoListed.id).involvement).toBe('owner')
    const contributor = findFocusItem(queue, overdueContribution.id)
    expect(contributor.involvement).toBe('contributor')
    expect(contributor.signals.map((signal) => signal.type)).toEqual(['overdue'])
  })

  test('leaves the approval aggregate to the owner and keeps a contributor review request', () => {
    const workItem: CanonicalWorkItem = {
      ...withContributors(
        createWorkItem('contributor-approval', 'owner-member'),
        [{ assignmentId: '1'.repeat(32), memberUserId: 'viewer', status: 'in-progress' }],
      ),
      approvalSummary: {
        pendingCount: 2,
        overdueCount: 0,
        approvedCount: 0,
        rejectedCount: 0,
        changesRequestedCount: 0,
        nextDueAt: '2026-08-11T12:00:00.000Z',
        updatedAt: '2026-08-09T10:30:00.000Z',
      },
    }
    const approval: ApprovalRequest = {
      id: 'contributor-review-1',
      teamId: workItem.teamId,
      issueId: workItem.id,
      revision: 1,
      status: 'pending',
      reviewers: [{ memberKey: 'viewer', status: 'pending' }],
      dueAt: '2026-08-11T12:00:00.000Z',
      requestedByMemberKey: 'requester',
      requestedByKind: 'member',
      createdAt: '2026-08-09T08:00:00.000Z',
      updatedAt: '2026-08-09T08:00:00.000Z',
      capabilities: { canDecide: true, canCancel: false },
      subjectType: 'work-item',
    }

    const item = findFocusItem(projectQueue({
      workItems: [workItem],
      approvals: [approval],
    }), workItem.id)

    expect(item.involvement).toBe('contributor')
    expect(item.signals.map((signal) => signal.type)).toEqual(['review-request'])
  })

  test('drops a finished or role-only contribution from active work but keeps completed work in Done', () => {
    const finishedShare = withContributors(
      createWorkItem('finished-share', 'owner-member', 'high'),
      [{ assignmentId: 'd'.repeat(32), memberUserId: 'viewer', status: 'done' }],
    )
    const roleOnly = withContributors(
      createWorkItem('role-only', 'owner-member', 'high'),
      [{ assignmentId: 'e'.repeat(32), jobRoleId: 'designer', status: 'planned' }],
    )
    const otherMember = withContributors(
      createWorkItem('other-member-share', 'owner-member', 'high'),
      [{ assignmentId: 'f'.repeat(32), memberUserId: 'someone-else', status: 'planned' }],
    )
    const completedWork = withContributors(
      createWorkItem('completed-work', 'owner-member', 'medium', 'completed'),
      [{ assignmentId: '0'.repeat(32), memberUserId: 'viewer', status: 'done' }],
    )
    const queue = projectQueue({
      workItems: [finishedShare, roleOnly, otherMember, completedWork],
    })

    expect(findOptionalFocusItem(queue, finishedShare.id)).toBeUndefined()
    expect(findOptionalFocusItem(queue, roleOnly.id)).toBeUndefined()
    expect(findOptionalFocusItem(queue, otherMember.id)).toBeUndefined()
    const done = findFocusItem(queue, completedWork.id)
    expect(done.section).toBe('done')
    expect(done.involvement).toBe('contributor')
  })

  test('orders equal-rank items by stable tie evidence', () => {
    const later = createWorkItem(
      'z-item',
      'viewer',
      'high',
      'started',
      '',
      1,
      '2026-08-09T10:00:00.000Z',
    )
    const earlier = createWorkItem(
      'a-item',
      'viewer',
      'high',
      'started',
      '',
      1,
      '2026-08-09T09:00:00.000Z',
    )
    const first = projectQueue({ workItems: [later, earlier] })
    const second = projectQueue({ workItems: [earlier, later] })
    const firstOrder = first.sections
      .find((section) => section.section === 'now')
      ?.items.map((item) => item.workItem.id)
    const secondOrder = second.sections
      .find((section) => section.section === 'now')
      ?.items.map((item) => item.workItem.id)

    expect(firstOrder).toEqual(['a-item', 'z-item'])
    expect(secondOrder).toEqual(firstOrder)
  })

  test('reads approval summaries only for active Work Items the viewer owns', () => {
    expect(focusQueueUsesApprovalSummary(createWorkItem('owned', ' Viewer '), 'viewer')).toBeTrue()
    expect(focusQueueUsesApprovalSummary(createWorkItem('other', 'someone-else'), 'viewer'))
      .toBeFalse()
    expect(focusQueueUsesApprovalSummary(
      withContributors(createWorkItem('contributed', 'someone-else'), [{
        assignmentId: 'b'.repeat(32),
        memberUserId: 'viewer',
        status: 'in-progress',
      }]),
      'viewer',
    )).toBeFalse()
    expect(focusQueueUsesApprovalSummary(
      createWorkItem('done', 'viewer', 'medium', 'completed'),
      'viewer',
    )).toBeFalse()
    expect(focusQueueUsesApprovalSummary(
      { ...createWorkItem('archived', 'viewer'), archivedAt: '2026-08-09T10:00:00.000Z' },
      'viewer',
    )).toBeFalse()
  })

  describe('baseline slip', () => {
    /**
     * Builds an unfinished Project Work Item due on the given date.
     *
     * @param id - Work Item ID.
     * @param dueDate - Current planned end.
     * @param overrides - Fields replacing the fixture's.
     * @returns Canonical Work Item assigned to Project `project-a`.
     */
    const createProjectItem = (
      id: string,
      dueDate: string,
      overrides: Partial<CanonicalWorkItem> = {},
    ): CanonicalWorkItem => ({
      ...createWorkItem(id, 'viewer', 'medium', 'started', dueDate),
      assignedProjectId: 'project-a',
      dueDateUpdatedAt: '2026-08-07T10:00:00.000Z',
      ...overrides,
    })
    /**
     * Builds a baseline entry of Project `project-a`.
     *
     * @param workItemId - Work Item ID.
     * @param endDate - Planned end frozen by the baseline.
     * @param revision - Baseline revision.
     * @returns Baseline source.
     */
    const createBaseline = (
      workItemId: string,
      endDate: string,
      revision = 1,
    ): FocusScheduleBaselineSource => ({
      teamId: 'team-a',
      projectId: 'project-a',
      revision,
      capturedAt: '2026-08-05T00:00:00.000Z',
      entry: { workItemId, endDate },
    })

    test('raises slipped once the planned end is the threshold behind the baseline', () => {
      const late = createProjectItem('late', '2026-08-20')
      const slightlyLate = createProjectItem('slightly-late', '2026-08-17')
      const queue = projectQueue({
        workItems: [late, slightlyLate],
        scheduleBaselines: [
          createBaseline('late', '2026-08-15'),
          createBaseline('slightly-late', '2026-08-15'),
        ],
      })
      const item = findFocusItem(queue, 'late')
      expect(item.signals.map((signal) => signal.type)).toEqual(['slipped'])
      const [signal] = item.signals
      expect(signal?.source.kind).toBe('schedule-baseline')
      expect(signal?.resolution.condition).toBe('baseline-recovered')
      expect(signal?.source.occurredAt).toBe('2026-08-07T10:00:00.000Z')
      expect(signal?.source.deepLink).toBeDefined()
      expect(item.rank.score).toBe(60)
      expect(item.section).toBe('next')
      // Two days behind is under the default three-day threshold.
      expect(findFocusItem(queue, 'slightly-late').signals).toEqual([])
    })

    test('uses the Team threshold and the slipped weight', () => {
      const slightlyLate = createProjectItem('slightly-late', '2026-08-17')
      const queue = projectQueue({
        workItems: [slightlyLate],
        scheduleBaselines: [createBaseline('slightly-late', '2026-08-15')],
        teamPolicies: [createPolicy('team-policy', { type: 'team', teamId: 'team-a' }, 1, {
          slippedThresholdDays: 2,
          weights: { slipped: 80 },
        })],
      })
      const item = findFocusItem(queue, 'slightly-late')
      expect(item.signals.map((signal) => signal.type)).toEqual(['slipped'])
      expect(item.rank.score).toBe(80)
      expect(item.section).toBe('now')
      const policy = queue.effectivePolicies.find((candidate) => candidate.id === item.effectivePolicyId)
      expect(policy?.settings.slippedThresholdDays).toBe(2)
      expect(policy?.baseSettings.slippedThresholdDays).toBe(3)
    })

    test('dates the slip from the baseline when the end moved before it', () => {
      const late = createProjectItem('late', '2026-08-20', { dueDateUpdatedAt: '2026-08-01T00:00:00.000Z' })
      const queue = projectQueue({
        workItems: [late],
        scheduleBaselines: [createBaseline('late', '2026-08-15')],
      })
      expect(findFocusItem(queue, 'late').signals[0]?.source.occurredAt).toBe('2026-08-05T00:00:00.000Z')
    })

    test('changes the cause when the baseline is captured again', () => {
      const late = createProjectItem('late', '2026-08-20')
      const first = findFocusItem(projectQueue({
        workItems: [late],
        scheduleBaselines: [createBaseline('late', '2026-08-15', 1)],
      }), 'late')
      const second = findFocusItem(projectQueue({
        workItems: [late],
        scheduleBaselines: [createBaseline('late', '2026-08-14', 2)],
      }), 'late')
      expect(first.signals[0]?.id).not.toBe(second.signals[0]?.id)
    })

    test('omits slipped for other Projects, finished work, and unrelated viewers', () => {
      const moved = createProjectItem('moved', '2026-08-20', { assignedProjectId: 'project-b' })
      const done = createProjectItem('done', '2026-08-20', {
        statusCategory: 'completed',
        workflowStatusId: 'completed',
        actualEndDate: '2026-08-20',
      })
      const someoneElse = createProjectItem('someone-else', '2026-08-20', { assigneeUserId: 'other' })
      const contributor = withContributors(
        createProjectItem('contributor', '2026-08-20', { assigneeUserId: 'other' }),
        [{ assignmentId: 'c'.repeat(32), memberUserId: 'viewer', status: 'in-progress' }],
      )
      const queue = projectQueue({
        workItems: [moved, done, someoneElse, contributor],
        scheduleBaselines: ['moved', 'done', 'someone-else', 'contributor']
          .map((id) => createBaseline(id, '2026-08-10')),
      })
      expect(findFocusItem(queue, 'moved').signals).toEqual([])
      expect(findFocusItem(queue, 'done').signals).toEqual([])
      expect(findOptionalFocusItem(queue, 'someone-else')).toBeUndefined()
      expect(findFocusItem(queue, 'contributor').signals.map((signal) => signal.type)).toEqual(['slipped'])
      expect(focusQueueUsesScheduleBaseline(contributor, 'VIEWER')).toBe(true)
      expect(focusQueueUsesScheduleBaseline(someoneElse, 'viewer')).toBe(false)
      expect(focusQueueUsesScheduleBaseline(done, 'viewer')).toBe(false)
      expect(focusQueueUsesScheduleBaseline({ ...moved, assignedProjectId: undefined }, 'viewer')).toBe(false)
    })
  })
})

/**
 * Projects a queue fixture with stable defaults.
 *
 * @param fixture - Canonical sources and optional recipient state.
 * @returns Focus queue response.
 */
function projectQueue(fixture: QueueFixture): FocusQueueResponse {
  const canWriteByWorkItemKey = Object.fromEntries(
    fixture.workItems.map((workItem) => [createTestWorkItemKey(workItem), true]),
  )
  const canWatchByWorkItemKey = Object.fromEntries(
    fixture.workItems.map((workItem) => [createTestWorkItemKey(workItem), true]),
  )
  const canApproveByWorkItemKey = Object.fromEntries(
    fixture.workItems.map((workItem) => [createTestWorkItemKey(workItem), true]),
  )
  return createFocusQueue({
    now: fixture.now ?? '2026-08-09T12:00:00.000Z',
    viewerMemberKey: fixture.viewerMemberKey ?? 'viewer',
    workItems: fixture.workItems,
    planning: fixture.planning ?? createPlanningSnapshot(fixture.workItems),
    ...(fixture.relationGraphs === undefined
      ? {}
      : { relationGraphs: fixture.relationGraphs }),
    ...(fixture.scheduleBaselines === undefined
      ? {}
      : { scheduleBaselines: fixture.scheduleBaselines }),
    reviewerApprovals: fixture.approvals ?? [],
    notifications: fixture.notifications ?? [],
    teamPolicies: fixture.teamPolicies ?? [],
    ...(fixture.userPolicy === undefined ? {} : { userPolicy: fixture.userPolicy }),
    snoozeRecords: fixture.snoozes ?? [],
    canApproveByWorkItemKey: {
      ...canApproveByWorkItemKey,
      ...fixture.canApprove,
    },
    canWriteByWorkItemKey: {
      ...canWriteByWorkItemKey,
      ...fixture.canWrite,
    },
    canWatchByWorkItemKey: fixture.canWatch ?? canWatchByWorkItemKey,
    watchingByWorkItemKey: fixture.watching ?? {},
  })
}

/**
 * Creates one authoritative semantic blocker graph for a Team.
 *
 * @param predecessor - Visible blocking Work Item.
 * @param successor - Visible blocked Work Item.
 * @param graphRevision - Monotonic relation graph generation.
 * @param createdAt - Canonical relation occurrence time.
 * @returns Permission-filtered semantic relation graph source.
 */
function createRelationGraphSource(
  predecessor: CanonicalWorkItem,
  successor: CanonicalWorkItem,
  graphRevision: number,
  createdAt: string,
): FocusRelationGraphSource {
  return {
    teamId: successor.teamId,
    graphRevision,
    relations: [{
      sourceWorkItemId: successor.id,
      targetWorkItemId: predecessor.id,
      type: 'blockedBy',
      createdAt,
    }],
  }
}

/**
 * Creates a canonical Work Item fixture.
 *
 * @param id - Team-local identifier.
 * @param assigneeUserId - Assigned member key.
 * @param priority - Canonical priority.
 * @param statusCategory - Canonical workflow category.
 * @param dueDate - Optional local deadline.
 * @param revision - Canonical revision.
 * @param updatedAt - Last update timestamp.
 * @param createdAt - Creation timestamp.
 * @returns Canonical Work Item.
 */
function createWorkItem(
  id: string,
  assigneeUserId = 'viewer',
  priority: CanonicalWorkItem['priority'] = 'medium',
  statusCategory: CanonicalWorkItem['statusCategory'] = 'started',
  dueDate = '',
  revision = 1,
  updatedAt = '2026-08-09T09:00:00.000Z',
  createdAt = '2026-08-09T08:00:00.000Z',
): CanonicalWorkItem {
  return {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision,
    id,
    teamId: 'team-a',
    title: id,
    assigneeUserId,
    creatorMemberKey: 'creator',
    dueDate,
    schedule: dueDate === ''
      ? {
          mode: 'unscheduled',
          calendarPolicy: {
            timeZone: 'UTC',
            workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
            holidays: [],
          },
        }
      : {
          mode: 'due-date',
          dueDate,
          calendarPolicy: {
            timeZone: 'UTC',
            workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
            holidays: [],
          },
        },
    priority,
    workflowStatusId: statusCategory,
    statusCategory,
    workflowSchemaVersion: WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
    customFieldValues: {},
    relationIds: [],
    createdAt,
    updatedAt,
    source: 'dynamodb',
  }
}

/**
 * Returns a Work Item fixture carrying the given contributor assignments.
 *
 * @param workItem - Base canonical Work Item.
 * @param contributorAssignments - Contributors to attach.
 * @returns Canonical Work Item with contributors.
 */
function withContributors(
  workItem: CanonicalWorkItem,
  contributorAssignments: NonNullable<CanonicalWorkItem['contributorAssignments']>,
): CanonicalWorkItem {
  return { ...workItem, contributorAssignments }
}

/**
 * Creates a Planning snapshot consistent enough for Focus projection tests.
 *
 * @param workItems - Canonical Work Items projected into Planning.
 * @param dependencies - Visible Work Item schedule dependencies.
 * @param links - Visible Work Item planning links.
 * @param entities - Visible Planning entities.
 * @returns ACL-filtered Planning snapshot.
 */
function createPlanningSnapshot(
  workItems: readonly CanonicalWorkItem[],
  dependencies: PlanningSnapshot['workItemDependencies'] = [],
  links: PlanningSnapshot['workItemLinks'] = [],
  entities: PlanningSnapshot['entities'] = [],
): PlanningSnapshot {
  const planningWorkItems = workItems.map((workItem) => ({
    id: workItem.id,
    revision: workItem.revision,
    teamId: workItem.teamId,
    title: workItem.title,
    statusCategory: workItem.statusCategory,
    dueDate: workItem.dueDate,
    schedule: workItem.schedule,
  }))
  const unresolvedBlockerCount = dependencies.filter((dependency) => {
    const predecessor = planningWorkItems.find((workItem) =>
      workItem.teamId === dependency.predecessor.teamId &&
      workItem.id === dependency.predecessor.workItemId
    )
    return predecessor !== undefined &&
      predecessor.statusCategory !== 'completed' &&
      predecessor.statusCategory !== 'canceled'
  }).length
  return {
    schemaVersion: PLANNING_SCHEMA_VERSION,
    revision: 3,
    entities: [...entities],
    dependencies: [],
    workItemDependencies: [...dependencies],
    workItemLinks: [...links],
    workItems: planningWorkItems,
    updateTargets: [],
    criticalPath: { entityIds: [], totalDurationDays: 0, slackByEntityId: {} },
    workItemDependencySummary: {
      criticalPath: { workItems: [], totalDurationDays: 0, slackByWorkItemKey: {} },
      conflicts: [],
      unresolvedBlockerCount,
      affectedProjects: [],
      affectedMilestoneIds: [],
    },
    capacity: {
      level: 'normal',
      liveRowCount: entities.length + dependencies.length + links.length,
      liveRowCapacity: 20_000,
      warningRowCount: 16_000,
      liveByteCount: 12_000,
      liveByteCapacity: 24_000_000,
      warningByteCount: 19_200_000,
    },
    updatedAt: '2026-08-09T09:00:00.000Z',
  }
}

/**
 * Creates one durable mention notification fixture.
 *
 * @param workItem - Mentioned Work Item.
 * @param id - Notification row identifier.
 * @returns Visible mention notification.
 */
function createMentionNotification(
  workItem: CanonicalWorkItem,
  id: string,
): NotificationItem {
  return {
    id,
    eventId: 'mention-event-1',
    eventType: 'comment.created',
    reasons: ['mention'],
    teamId: workItem.teamId,
    issueId: workItem.id,
    occurredAt: '2026-08-09T09:30:00.000Z',
    state: 'unread',
    deepLink: `/teams/${workItem.teamId}/issues?issueId=${workItem.id}`,
  }
}

/**
 * Creates a valid stored Focus policy fixture.
 *
 * @param id - Stable policy identifier.
 * @param target - User or Team target.
 * @param version - Stored policy version.
 * @param overrides - Complete override replacement.
 * @returns Focus policy fixture.
 */
function createPolicy(
  id: string,
  target: FocusPolicyTarget,
  version: number,
  overrides: FocusPolicy['overrides'],
): FocusPolicy {
  return {
    schemaVersion: FOCUS_SCHEMA_VERSION,
    id,
    target,
    version,
    overrides,
    updatedAt: '2026-08-09T09:00:00.000Z',
  }
}

/**
 * Returns one projected item or fails the test with a precise error.
 *
 * @param queue - Projected Focus response.
 * @param workItemId - Team-local Work Item identifier.
 * @returns Matching Focus item.
 */
function findFocusItem(queue: FocusQueueResponse, workItemId: string): FocusItem {
  const item = findOptionalFocusItem(queue, workItemId)
  if (item !== undefined) return item
  throw new Error(`Focus item ${workItemId} was not projected.`)
}

/**
 * Finds a projected item without requiring its presence.
 *
 * @param queue - Projected Focus response.
 * @param workItemId - Team-local Work Item identifier.
 * @returns Matching item or undefined when the source has no active reason.
 */
function findOptionalFocusItem(
  queue: FocusQueueResponse,
  workItemId: string,
): FocusItem | undefined {
  for (const section of queue.sections) {
    const item = section.items.find((candidate) => candidate.workItem.id === workItemId)
    if (item !== undefined) return item
  }
  return undefined
}

/**
 * Creates the in-memory map key documented by the queue input contract.
 *
 * @param workItem - Canonical Work Item.
 * @returns Team-qualified state key.
 */
function createTestWorkItemKey(workItem: CanonicalWorkItem): string {
  return `${workItem.teamId}\0${workItem.id}`
}
