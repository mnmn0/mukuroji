import { describe, expect, test } from 'bun:test'
import {
  AGENT_RUN_SCHEMA_VERSION,
  COLLABORATION_CONTEXT_SCHEMA_VERSION,
  TIME_TRACKING_SCHEMA_VERSION,
  type AgentRunView,
  type CuratedContextItem,
  type TimeEntry,
} from '@mukuroji/contracts'
import type { TeamIssueActivityEvent } from '../src/issues/api'
import { createWorkItemTimeline, shouldRenderWorkItemTimelineRows, type WorkItemTimelineInput } from '../src/issues/model/workItemTimeline'

/** A thread stand-in: its id and the time of its root comment. */
type Thread = {
  /** Root comment id. */
  id: string
  /** Root comment creation time. */
  at: string
}

/**
 * Creates one activity event at a minute of the test day.
 *
 * @param id - Event id.
 * @param minute - Minute of the event.
 * @param eventType - Audit event type.
 * @param actorUserId - Actor of the event.
 * @returns Activity event.
 */
function event(id: string, minute: number, eventType = 'work-item.updated', actorUserId = 'demo@example.com'): TeamIssueActivityEvent {
  return { actorUserId, eventId: id, eventType, occurredAt: at(minute) }
}

/**
 * Formats a minute of the test day as an ISO timestamp.
 *
 * @param minute - Minute of the day.
 * @returns ISO timestamp.
 */
function at(minute: number): string {
  return `2026-08-09T10:${String(minute).padStart(2, '0')}:00.000Z`
}

/**
 * Builds a timeline from threads and activity with the test readers.
 *
 * @param input - Threads, activity, and paging state.
 * @returns The timeline.
 */
function build(input: Omit<WorkItemTimelineInput<Thread>, 'readThreadKey' | 'readThreadTime'>) {
  return createWorkItemTimeline({ ...input, readThreadKey: (thread) => thread.id, readThreadTime: (thread) => thread.at })
}

describe('Work Item timeline', () => {
  test('places threads and activity newest first and leaves out activity about comments', () => {
    const timeline = build({
      activity: [event('updated', 30), event('commented', 25, 'comment.created'), event('created', 10, 'work-item.created')],
      hasMoreActivity: false,
      hasMoreComments: false,
      threads: [{ id: 'c2', at: at(40) }, { id: 'c1', at: at(20) }],
    })

    expect(timeline.entries.map((entry) => entry.key)).toEqual([
      'thread:c2', 'activity:updated', 'thread:c1', 'activity:created',
    ])
    expect(timeline.nextSource).toBeUndefined()
  })

  test('hides rows older than a source that still has older pages, and reads that source next', () => {
    const timeline = build({
      activity: [event('recent', 50), event('old', 5)],
      hasMoreActivity: false,
      hasMoreComments: true,
      threads: [{ id: 'c1', at: at(30) }],
    })

    expect(timeline.entries.map((entry) => entry.key)).toEqual(['activity:recent', 'thread:c1'])
    expect(timeline.nextSource).toBe('comments')
  })

  test('reads the source whose oldest loaded row is newer first', () => {
    const timeline = build({
      activity: [event('a', 40)],
      hasMoreActivity: true,
      hasMoreComments: true,
      threads: [{ id: 'c1', at: at(20) }],
    })

    expect(timeline.entries.map((entry) => entry.key)).toEqual(['activity:a'])
    expect(timeline.nextSource).toBe('activity')
  })

  test('shows a linked activity event even when it is older than the loaded threads', () => {
    const timeline = build({
      activity: [event('linked', 5)],
      hasMoreActivity: false,
      hasMoreComments: true,
      pinnedActivityEventId: 'linked',
      threads: [{ id: 'c1', at: at(30) }],
    })

    expect(timeline.entries.map((entry) => entry.key)).toEqual(['thread:c1', 'activity:linked'])
  })

  test('keeps a comment event that a link names, so the link has a row to land on', () => {
    const timeline = build({
      activity: [event('commented', 25, 'comment.created'), event('other-comment', 20, 'comment.created')],
      hasMoreActivity: false,
      hasMoreComments: false,
      pinnedActivityEventId: 'commented',
      threads: [],
    })

    expect(timeline.entries.map((entry) => entry.key)).toEqual(['activity:commented'])
  })

  test('folds consecutive system changes, and a thread between them splits the fold', () => {
    const timeline = build({
      activity: [
        event('s1', 50, 'work-item.updated', 'system:workflow'),
        event('s2', 49, 'work-item.updated', 'system:workflow'),
        event('s3', 30, 'work-item.updated', 'system:workflow'),
        event('human', 29),
      ],
      hasMoreActivity: false,
      hasMoreComments: false,
      threads: [{ id: 'c1', at: at(40) }],
    })

    expect(timeline.entries.map((entry) => entry.kind === 'activity'
      ? entry.group.kind === 'system-group' ? `group:${entry.group.events.length}` : entry.group.event.eventId
      : entry.key)).toEqual(['group:2', 'thread:c1', 's3', 'human'])
  })
})

describe('Work Item timeline paging edges', () => {
  test('shows a linked thread even when it is older than the loaded activity', () => {
    const timeline = build({
      activity: [event('a', 40)],
      hasMoreActivity: true,
      hasMoreComments: false,
      pinnedThreadKeys: ['c1'],
      threads: [{ id: 'c1', at: at(10) }],
    })

    expect(timeline.entries.map((entry) => entry.key)).toEqual(['activity:a', 'thread:c1'])
  })

  test('reads comments first while none is loaded yet', () => {
    const timeline = build({
      activity: [event('a', 40)],
      hasMoreActivity: true,
      hasMoreComments: true,
      threads: [],
    })

    expect(timeline.nextSource).toBe('comments')
  })

  test('keeps every pinned thread, such as one with an open editor, on screen', () => {
    const timeline = build({
      activity: [event('a', 40)],
      hasMoreActivity: true,
      hasMoreComments: false,
      pinnedThreadKeys: ['c1', 'c2'],
      threads: [{ id: 'c2', at: at(20) }, { id: 'c1', at: at(10) }, { id: 'c0', at: at(5) }],
    })

    expect(timeline.entries.map((entry) => entry.key)).toEqual(['activity:a', 'thread:c2', 'thread:c1'])
  })

  test('keeps the loaded range for other rows when a pinned row is older', () => {
    const timeline = build({
      activity: [event('a', 40)],
      hasMoreActivity: true,
      hasMoreComments: false,
      pinnedThreadKeys: ['c1'],
      threads: [{ id: 'c3', at: at(30) }, { id: 'c1', at: at(10) }],
    })

    expect(timeline.entries.map((entry) => entry.key)).toEqual(['activity:a', 'thread:c1'])
  })

  test('keeps a linked activity event below the loaded range without moving the range', () => {
    const timeline = build({
      activity: [event('linked', 5)],
      hasMoreActivity: false,
      hasMoreComments: true,
      pinnedActivityEventId: 'linked',
      threads: [{ id: 'c2', at: at(40) }, { id: 'c1', at: at(30) }],
    })

    expect(timeline.entries.map((entry) => entry.key)).toEqual(['thread:c2', 'thread:c1', 'activity:linked'])
  })
})

describe('shouldRenderWorkItemTimelineRows', () => {
  test('keeps loaded activity on screen when only the comments failed', () => {
    expect(shouldRenderWorkItemTimelineRows({ hasCommentLoadError: false, showsActivity: false, entryCount: 0 })).toBe(true)
    expect(shouldRenderWorkItemTimelineRows({ hasCommentLoadError: true, showsActivity: true, entryCount: 2 })).toBe(true)
    expect(shouldRenderWorkItemTimelineRows({ hasCommentLoadError: true, showsActivity: true, entryCount: 0 })).toBe(false)
    expect(shouldRenderWorkItemTimelineRows({ hasCommentLoadError: true, showsActivity: false, entryCount: 2 })).toBe(false)
  })
})

/**
 * Creates one curated item made at a minute of the test day.
 *
 * @param id - Item id.
 * @param minute - Minute the item was made.
 * @returns Curated item.
 */
function decision(id: string, minute: number): CuratedContextItem {
  const actor = { id: 'demo@example.com', displayName: 'Demo User' }
  return {
    schemaVersion: COLLABORATION_CONTEXT_SCHEMA_VERSION,
    id,
    teamId: 'core',
    workItemId: 'wi-1',
    kind: 'decision',
    state: 'active',
    title: `Decision ${id}`,
    body: '',
    mentionMemberKeys: [],
    createdBy: actor,
    createdAt: at(minute),
    updatedBy: actor,
    updatedAt: at(minute),
    revision: 1,
  }
}

/**
 * Creates one Agent Run that started, and optionally finished, at minutes of the test day.
 *
 * @param id - Run id.
 * @param started - Minute the run started.
 * @param finished - Minute the run finished; absent for an active run.
 * @returns Agent Run.
 */
function run(id: string, started: number, finished?: number): AgentRunView {
  return {
    schemaVersion: AGENT_RUN_SCHEMA_VERSION,
    runId: id,
    teamId: 'core',
    workItemId: 'wi-1',
    assigneeUserId: 'demo@example.com',
    runtime: 'claude-code',
    agentName: 'Claude Code',
    state: finished === undefined ? 'active' : 'finished',
    ...(finished === undefined ? {} : { outcome: 'completed' as const, finishedAt: at(finished) }),
    startRevision: 1,
    leaseMinutes: 30,
    startedAt: at(started),
    lastHeartbeatAt: at(finished ?? started),
    leaseExpiresAt: at(59),
    stalled: false,
    reportCount: 0,
    canRelease: false,
  }
}

/**
 * Creates one time entry whose work ends at a minute of the test day.
 *
 * @param id - Entry id.
 * @param end - Minute the work ended.
 * @returns Time entry.
 */
function timeEntry(id: string, end: number): TimeEntry {
  return {
    schemaVersion: TIME_TRACKING_SCHEMA_VERSION,
    id,
    workspaceId: 'workspace',
    teamId: 'core',
    workItemId: 'wi-1',
    userId: 'demo@example.com',
    startAt: at(end - 1),
    endAt: at(end),
    durationMinutes: 1,
    billable: false,
    currency: 'JPY',
    status: 'draft',
    source: 'manual',
    revision: 1,
    createdAt: at(end),
    updatedAt: at(end),
  }
}

describe('Work Item timeline records', () => {
  test('places curated items, run starts and ends, and time entries by time among the threads', () => {
    const timeline = build({
      activity: [event('created', 5, 'work-item.created')],
      decisions: [decision('d1', 35)],
      hasMoreActivity: false,
      hasMoreComments: false,
      runs: [run('r2', 45), run('r1', 10, 30)],
      threads: [{ id: 'c1', at: at(20) }],
      timeEntries: [timeEntry('t1', 40)],
    })

    expect(timeline.entries.map((entry) => entry.key)).toEqual([
      'run:r2:started',
      'time:t1',
      'decision:d1',
      'run:r1:finished',
      'thread:c1',
      'run:r1:started',
      'activity:created',
    ])
  })

  test('places a date-only time entry at the start of its day, not at the next midnight', () => {
    const timeline = build({
      activity: [],
      hasMoreActivity: false,
      hasMoreComments: false,
      threads: [{ id: 'c1', at: at(20) }],
      timeEntries: [{ ...timeEntry('t1', 40), startAt: at(10), durationOnly: true }],
    })

    expect(timeline.entries.map((entry) => entry.key)).toEqual(['thread:c1', 'time:t1'])
  })

  test('leaves out the activity that only says a curated item was made, but keeps its updates', () => {
    const timeline = build({
      activity: [event('updated', 40, 'context-item.updated'), event('made', 30, 'context-item.created')],
      decisions: [decision('d1', 30)],
      hasMoreActivity: false,
      hasMoreComments: false,
      threads: [],
    })

    expect(timeline.entries.map((entry) => entry.key)).toEqual(['activity:updated', 'decision:d1'])
  })

  test('keeps the curated item activity when curated items are not on the timeline', () => {
    const timeline = build({
      activity: [event('made', 30, 'context-item.created')],
      hasMoreActivity: false,
      hasMoreComments: false,
      threads: [],
    })

    expect(timeline.entries.map((entry) => entry.key)).toEqual(['activity:made'])
  })

  test('pages curated items like the other sources and hides records below the loaded range', () => {
    const timeline = build({
      activity: [event('a', 10)],
      decisions: [decision('d1', 40)],
      hasMoreActivity: false,
      hasMoreComments: false,
      hasMoreDecisions: true,
      runs: [run('r1', 20)],
      threads: [{ id: 'c1', at: at(50) }],
    })

    expect(timeline.entries.map((entry) => entry.key)).toEqual(['thread:c1', 'decision:d1'])
    expect(timeline.nextSource).toBe('decisions')
  })
})
