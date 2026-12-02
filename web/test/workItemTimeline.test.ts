import { describe, expect, test } from 'bun:test'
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
