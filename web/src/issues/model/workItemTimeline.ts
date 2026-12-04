import type { AgentRunView, CuratedContextItem, TimeEntry } from '@mukuroji/contracts'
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

/** A curated decision, action, risk, or context item placed by its creation time. */
export type WorkItemTimelineDecision = {
  /** Entry discriminator. */
  kind: 'decision'
  /** Stable key of the entry. */
  key: string
  /** The curated item. */
  item: CuratedContextItem
}

/** The start or the end of one Agent Run. */
export type WorkItemTimelineRun = {
  /** Entry discriminator. */
  kind: 'run'
  /** Stable key of the entry. */
  key: string
  /** Whether the row marks the start or the end of the run. */
  phase: 'started' | 'finished'
  /** The run. */
  run: AgentRunView
}

/** One recorded time entry placed by the end of the work it records. */
export type WorkItemTimelineTime = {
  /** Entry discriminator. */
  kind: 'time'
  /** Stable key of the entry. */
  key: string
  /** The time entry. */
  entry: TimeEntry
}

/** One row of the Work Item timeline. */
export type WorkItemTimelineEntry<Thread> =
  | WorkItemTimelineThread<Thread>
  | WorkItemTimelineActivity
  | WorkItemTimelineDecision
  | WorkItemTimelineRun
  | WorkItemTimelineTime

/** Which paged source the timeline reads next to show older rows. */
export type WorkItemTimelineSource = 'comments' | 'activity' | 'decisions'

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
  /**
   * Loaded curated items, newest first. When given, they replace the `context-item.created` activity,
   * which says only that an item was made.
   */
  decisions?: readonly CuratedContextItem[]
  /** Whether older curated items remain unread. */
  hasMoreDecisions?: boolean
  /** The newest Agent Runs; older runs are not paged into the timeline. */
  runs?: readonly AgentRunView[]
  /** Time entries recorded on the Work Item over the read window. */
  timeEntries?: readonly TimeEntry[]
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
  /** Source to read next for older rows; absent when every paged source is read in full. */
  nextSource?: WorkItemTimelineSource
}

/** One source row before system changes are folded. */
type TimelineRow<Thread> = {
  /** Time the row is placed at. */
  at: string
  /** Row ready to show, for every kind but activity. */
  entry?: Exclude<WorkItemTimelineEntry<Thread>, WorkItemTimelineActivity>
  /** Activity event, when the row is an event. */
  event?: TeamIssueActivityEvent
}

/** Read state of one paged source. */
type PagedSource = {
  /** Source name. */
  source: WorkItemTimelineSource
  /** Whether older pages remain unread. */
  hasMore: boolean
  /** Times of the loaded rows. */
  times: readonly string[]
}

/**
 * Builds one newest-first timeline of comment threads, activity, curated items, Agent Runs, and time.
 *
 * Activity about comments is left out, because the threads already show it, unless a link names it.
 * Comments, activity, and curated items are read in pages, so a row is shown only while it is newer
 * than the oldest loaded row of every paged source that still has older pages. That keeps the order
 * true: no row can later appear above a row that is already shown. Runs and time entries are read
 * whole and follow the same rule. Consecutive system changes fold into one group.
 *
 * @param input - Rows of every source and how far each paged source was read.
 * @returns Rows to show and the source to read next.
 */
export function createWorkItemTimeline<Thread>(input: WorkItemTimelineInput<Thread>): WorkItemTimeline<Thread> {
  const showsDecisions = input.decisions !== undefined
  const decisions = input.decisions ?? []
  // A link that names one comment event keeps that event, so the link has a row to land on.
  const events = input.activity.filter((event) =>
    event.eventId === input.pinnedActivityEventId ||
    (!event.eventType.startsWith('comment.') && !(showsDecisions && event.eventType === 'context-item.created')))
  const paged: PagedSource[] = [
    { source: 'comments', hasMore: input.hasMoreComments, times: input.threads.map(input.readThreadTime) },
    { source: 'activity', hasMore: input.hasMoreActivity, times: input.activity.map((event) => event.occurredAt) },
    { source: 'decisions', hasMore: showsDecisions && (input.hasMoreDecisions ?? false), times: decisions.map((item) => item.createdAt) },
  ]
  const cutoff = readNewest(paged.filter((source) => source.hasMore).map((source) => readOldest(source.times)))
  const pinnedThreadKeys = new Set(input.pinnedThreadKeys ?? [])

  const rows: TimelineRow<Thread>[] = [
    ...input.threads.map((thread): TimelineRow<Thread> => ({
      at: input.readThreadTime(thread),
      entry: { kind: 'thread', key: `thread:${input.readThreadKey(thread)}`, thread },
    })),
    ...events.map((event): TimelineRow<Thread> => ({ at: event.occurredAt, event })),
    ...decisions.map((item): TimelineRow<Thread> => ({
      at: item.createdAt,
      entry: { kind: 'decision', key: `decision:${item.id}`, item },
    })),
    ...(input.runs ?? []).flatMap((run): TimelineRow<Thread>[] => [
      { at: run.startedAt, entry: { kind: 'run', key: `run:${run.runId}:started`, phase: 'started', run } },
      ...(run.finishedAt
        ? [{ at: run.finishedAt, entry: { kind: 'run', key: `run:${run.runId}:finished`, phase: 'finished', run } } satisfies TimelineRow<Thread>]
        : []),
    ]),
    ...(input.timeEntries ?? []).map((entry): TimelineRow<Thread> => ({
      // A full-day duration ends at the next midnight; its start keeps it on its own day.
      at: entry.durationOnly ? entry.startAt : entry.endAt,
      entry: { kind: 'time', key: `time:${entry.id}`, entry },
    })),
  ]
  const visible = rows
    .filter((row) => cutoff === undefined || row.at >= cutoff || isPinnedRow(row, pinnedThreadKeys, input))
    .sort((left, right) => right.at.localeCompare(left.at))

  const entries: WorkItemTimelineEntry<Thread>[] = []
  for (const row of visible) {
    if (row.entry) {
      entries.push(row.entry)
      continue
    }
    const entry = row.event
    if (!entry) continue
    const previous = entries.at(-1)
    if (isSystemActivityEvent(entry) && previous?.kind === 'activity' && isSystemGroup(previous.group)) {
      const groupEvents = previous.group.kind === 'event' ? [previous.group.event] : previous.group.events
      previous.group = { kind: 'system-group', id: `system-${groupEvents[0]?.eventId ?? entry.eventId}`, events: [...groupEvents, entry] }
      continue
    }
    entries.push({ kind: 'activity', key: `activity:${entry.eventId}`, group: { kind: 'event', event: entry } })
  }

  const nextSource = readNextSource(paged)
  return nextSource ? { entries, nextSource } : { entries }
}

/**
 * Picks the paged source to read next.
 *
 * A source that has older pages but no loaded row yet is read first, since its rows may be the newest.
 * Otherwise the source whose oldest loaded row is the newest is read, since its next page holds the
 * rows that come right below the shown ones.
 *
 * @param paged - Paged sources in reading priority.
 * @returns Source to read, or undefined when every source is read in full.
 */
function readNextSource(paged: readonly PagedSource[]): WorkItemTimelineSource | undefined {
  const open = paged.filter((source) => source.hasMore)
  const unread = open.find((source) => source.times.length === 0)
  if (unread) return unread.source
  let next: { source: WorkItemTimelineSource, oldest: string } | undefined
  for (const source of open) {
    const oldest = readOldest(source.times)
    if (oldest !== undefined && (next === undefined || oldest > next.oldest)) next = { source: source.source, oldest }
  }
  return next?.source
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
  if (row.entry?.kind === 'thread') return pinnedThreadKeys.has(input.readThreadKey(row.entry.thread))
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
