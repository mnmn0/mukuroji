import type { TeamIssueActivityEvent } from '../api'
import type { IssueActivityGroup } from './activityGroups'
import { isSystemActivityEvent } from './activityGroups'

/** A comment thread placed on the Work Item timeline by its root comment's time. */
export type WorkItemTimelineThread<Thread> = {
  /** Entry discriminator. */
  kind: 'thread'
  /** Stable key of the entry. */
  key: string
  /** The thread as the conversation renders it. */
  thread: Thread
}

/** Activity rows placed on the Work Item timeline: one event, or consecutive system changes. */
export type WorkItemTimelineActivity = {
  /** Entry discriminator. */
  kind: 'activity'
  /** Stable key of the entry. */
  key: string
  /** The event or the group of system events. */
  group: IssueActivityGroup
}

/** One row of the Work Item timeline. */
export type WorkItemTimelineEntry<Thread> = WorkItemTimelineThread<Thread> | WorkItemTimelineActivity

/** Which source the timeline reads next to show older rows. */
export type WorkItemTimelineSource = 'comments' | 'activity'

/** Inputs of {@link createWorkItemTimeline}. */
export type WorkItemTimelineInput<Thread> = {
  /** Comment threads, newest first. */
  threads: readonly Thread[]
  /** Reads the time a thread is placed at (its root comment's creation time). */
  readThreadTime: (thread: Thread) => string
  /** Reads the stable key of a thread. */
  readThreadKey: (thread: Thread) => string
  /** Loaded activity events, newest first. */
  activity: readonly TeamIssueActivityEvent[]
  /** Whether older comment threads remain unread. */
  hasMoreComments: boolean
  /** Whether older activity events remain unread. */
  hasMoreActivity: boolean
  /** Activity event a link points at; it is shown even when it is older than the other source's rows. */
  pinnedActivityEventId?: string
  /**
   * Keys of threads that must stay on screen even when they are older than the other source's rows:
   * the thread a link points at, and threads with an open reply, edit, or resolution editor.
   */
  pinnedThreadKeys?: readonly string[]
}

/** The Work Item timeline and how to continue it. */
export type WorkItemTimeline<Thread> = {
  /** Rows, newest first. */
  entries: WorkItemTimelineEntry<Thread>[]
  /** Source to read next for older rows; absent when both sources are read in full. */
  nextSource?: WorkItemTimelineSource
}

/** One source row before system changes are folded. */
type TimelineRow<Thread> = {
  /** Time the row is placed at. */
  at: string
  /** Thread row, when the row is a thread. */
  thread?: WorkItemTimelineThread<Thread>
  /** Activity event, when the row is an event. */
  event?: TeamIssueActivityEvent
}

/**
 * Builds one newest-first timeline of comment threads and activity.
 *
 * Activity about comments is left out, because the threads already show it, unless a link names it. Both sources are read
 * in pages, so a row is shown only while it is newer than the oldest loaded row of every source that
 * still has older pages. That keeps the order true: no thread can later appear above an activity row
 * that is already shown. Consecutive system changes fold into one group.
 *
 * @param input - Threads, activity, and how far each was read.
 * @returns Rows to show and the source to read next.
 */
export function createWorkItemTimeline<Thread>(input: WorkItemTimelineInput<Thread>): WorkItemTimeline<Thread> {
  // A link that names one comment event keeps that event, so the link has a row to land on.
  const events = input.activity.filter((event) =>
    !event.eventType.startsWith('comment.') || event.eventId === input.pinnedActivityEventId)
  const commentCutoff = input.hasMoreComments ? readOldest(input.threads.map(input.readThreadTime)) : undefined
  const activityCutoff = input.hasMoreActivity ? readOldest(input.activity.map((event) => event.occurredAt)) : undefined
  const pinnedThreadKeys = new Set(input.pinnedThreadKeys ?? [])
  const cutoff = readNewest([commentCutoff, activityCutoff])

  const rows: TimelineRow<Thread>[] = [
    ...input.threads.map((thread): TimelineRow<Thread> => ({
      at: input.readThreadTime(thread),
      thread: { kind: 'thread', key: `thread:${input.readThreadKey(thread)}`, thread },
    })),
    ...events.map((event): TimelineRow<Thread> => ({ at: event.occurredAt, event })),
  ]
  const visible = rows
    .filter((row) => cutoff === undefined || row.at >= cutoff || isPinnedRow(row, pinnedThreadKeys, input))
    .sort((left, right) => right.at.localeCompare(left.at))

  const entries: WorkItemTimelineEntry<Thread>[] = []
  for (const row of visible) {
    if (row.thread) {
      entries.push(row.thread)
      continue
    }
    const entry = row.event
    if (!entry) continue
    const previous = entries.at(-1)
    if (isSystemActivityEvent(entry) && previous?.kind === 'activity' && isSystemGroup(previous.group)) {
      const events = previous.group.kind === 'event' ? [previous.group.event] : previous.group.events
      previous.group = { kind: 'system-group', id: `system-${events[0]?.eventId ?? entry.eventId}`, events: [...events, entry] }
      continue
    }
    entries.push({ kind: 'activity', key: `activity:${entry.eventId}`, group: { kind: 'event', event: entry } })
  }

  // A source that has older pages but no loaded row yet is read first, since its rows may be the newest.
  const nextSource = input.hasMoreComments && (commentCutoff === undefined || activityCutoff === undefined || commentCutoff >= activityCutoff)
    ? 'comments'
    : input.hasMoreActivity ? 'activity' : undefined
  return nextSource ? { entries, nextSource } : { entries }
}

/**
 * Says whether a row is pinned by a link or an open editor, so it stays on screen below the loaded range.
 *
 * Only the pinned row itself is kept; the loaded range for every other row does not move.
 *
 * @param row - Source row.
 * @param pinnedThreadKeys - Keys of pinned threads.
 * @param input - Timeline input, for the thread key reader and the pinned activity event.
 * @returns Whether the row is pinned.
 */
function isPinnedRow<Thread>(
  row: TimelineRow<Thread>,
  pinnedThreadKeys: ReadonlySet<string>,
  input: Pick<WorkItemTimelineInput<Thread>, 'pinnedActivityEventId' | 'readThreadKey'>,
): boolean {
  if (row.thread) return pinnedThreadKeys.has(input.readThreadKey(row.thread.thread))
  return row.event !== undefined && row.event.eventId === input.pinnedActivityEventId
}

/**
 * Says whether a timeline activity row holds only system changes, so a following system change can join it.
 *
 * @param group - Activity row.
 * @returns Whether the row is a system event or a group of them.
 */
function isSystemGroup(group: IssueActivityGroup): boolean {
  return group.kind === 'system-group' || isSystemActivityEvent(group.event)
}

/**
 * Picks the oldest ISO timestamp.
 *
 * @param values - ISO timestamps.
 * @returns The oldest one, or undefined when there is none.
 */
function readOldest(values: readonly string[]): string | undefined {
  return values.reduce<string | undefined>((oldest, value) => (oldest === undefined || value < oldest ? value : oldest), undefined)
}

/**
 * Picks the newest of the defined ISO timestamps.
 *
 * @param values - ISO timestamps, some undefined.
 * @returns The newest one, or undefined when none is defined.
 */
function readNewest(values: readonly (string | undefined)[]): string | undefined {
  return values.reduce<string | undefined>((newest, value) => (value !== undefined && (newest === undefined || value > newest) ? value : newest), undefined)
}

/**
 * Decides whether the timeline rows render while the comments could not be loaded. Activity that
 * did load still shows under the comment error; with nothing to show, the error stands alone.
 *
 * @param input - Whether comments failed, whether the timeline mixes in activity, and its row count.
 * @returns Whether to render the rows (or the loading and empty states).
 */
export function shouldRenderWorkItemTimelineRows(input: {
  /** Whether the comment request failed. */
  hasCommentLoadError: boolean
  /** Whether the timeline includes activity. */
  showsActivity: boolean
  /** Number of rows the timeline holds. */
  entryCount: number
}): boolean {
  if (!input.hasCommentLoadError) return true
  return input.showsActivity && input.entryCount > 0
}
