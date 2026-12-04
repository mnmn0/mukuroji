import type { Locale, MessageKey } from '../../shared/i18n/i18n'
import type { WorkspaceMember } from '../../workspace/api'
import type { WorkItemRelationActivityEndpoint } from '@mukuroji/contracts'
import { formatMinutes } from '../../features/time-tracking/model/timePeriod'
import { readAgentRunDisplayState } from '../../work-items/model/agentRunDisplay'
import { createWorkItemAgentRunsLabels } from '../../work-items/ui/agentRunLabels'
import type { WorkItemTimelineDecision, WorkItemTimelineRun, WorkItemTimelineTime } from '../model/workItemTimeline'
import type { TeamIssueActivityEvent } from '../api'
import type { IssueActivityGroup } from '../model/activityGroups'
import { createActivityAnchorId } from '../model/activityAnchor'
import { ChevronIcon } from '../../shared/ui/icons'
import { createTeamIssuesPath, createWorkItemKeyPath } from '../../shared/routing/paths'

const activityLabelKeys: Record<string, MessageKey> = {
  'comment.created': 'collaboration.activity.commentCreated',
  'comment.replied': 'collaboration.activity.replyCreated',
  'comment.updated': 'collaboration.activity.commentEdited',
  'comment.edited': 'collaboration.activity.commentEdited',
  'comment.deleted': 'collaboration.activity.commentDeleted',
  'comment.resolved': 'collaboration.activity.commentResolved',
  'comment.reopened': 'collaboration.activity.commentReopened',
  'comment.reaction.added': 'collaboration.activity.reactionAdded',
  'comment.reaction.removed': 'collaboration.activity.reactionRemoved',
  'watch.subscribed': 'collaboration.activity.watchSubscribed',
  'watch.unsubscribed': 'collaboration.activity.watchUnsubscribed',
  'work-item.created': 'collaboration.activity.workItemCreated',
  'work-item.updated': 'collaboration.activity.workItemUpdated',
  'work-item.parent-changed': 'collaboration.activity.parentChanged',
  'work-item.child-added': 'collaboration.activity.childAdded',
  'work-item.child-removed': 'collaboration.activity.childRemoved',
  'work-item.blocker-added': 'collaboration.activity.blockerAdded',
  'work-item.blocker-removed': 'collaboration.activity.blockerRemoved',
  'work-item.blocking-added': 'collaboration.activity.blockingAdded',
  'work-item.blocking-removed': 'collaboration.activity.blockingRemoved',
  'work-item.relation-added': 'collaboration.activity.relationAdded',
  'work-item.relation-removed': 'collaboration.activity.relationRemoved',
  'work-item.sibling-order-changed': 'collaboration.activity.siblingOrderChanged',
  'context-item.created': 'collaboration.activity.contextItemCreated',
  'context-item.updated': 'collaboration.activity.contextItemUpdated',
  'context-item.superseded': 'collaboration.activity.contextItemSuperseded',
  'accepted-resolution.selected': 'collaboration.activity.acceptedResolutionSelected',
  'accepted-resolution.replaced': 'collaboration.activity.acceptedResolutionReplaced',
  'accepted-resolution.edited': 'collaboration.activity.acceptedResolutionEdited',
  'file.created': 'collaboration.activity.fileCreated',
  'file.version-created': 'collaboration.activity.fileVersionCreated',
  'file.upload-completed': 'collaboration.activity.fileUploadCompleted',
  'file.deleted': 'collaboration.activity.fileDeleted',
  'file.download-accessed': 'collaboration.activity.fileDownloaded',
  'file.preview-accessed': 'collaboration.activity.filePreviewed',
  'annotation.created': 'collaboration.activity.annotationCreated',
  'approval.requested': 'collaboration.activity.approvalRequested',
  'approval.approved': 'collaboration.activity.approvalApproved',
  'approval.completed': 'collaboration.activity.approvalCompleted',
  'approval.cancelled': 'collaboration.activity.approvalCancelled',
  'approval.rejected': 'collaboration.activity.approvalRejected',
  'approval.changes-requested': 'collaboration.activity.approvalChangesRequested',
}

/** Props of {@link IssueActivityGroupRow}. */
export type IssueActivityGroupRowProps = {
  /** One event, or consecutive system changes. */
  group: IssueActivityGroup
  /** Locale used for timestamps. */
  locale: Locale
  /** Workspace members used to resolve actor names. */
  members: WorkspaceMember[]
  /** Optional action that promotes an activity event into curated context. */
  onPromote?: (event: TeamIssueActivityEvent) => void
  /** Collaboration translator. */
  t: (key: MessageKey) => string
}

/**
 * Renders one activity row of the Work Item timeline: an event, or a folded group of system changes.
 *
 * @param props - Row content and the promote action.
 * @returns One list item.
 */
export function IssueActivityGroupRow({ group, locale, members, onPromote, t }: IssueActivityGroupRowProps) {
  if (group.kind === 'system-group' && group.events.length > 1) {
    return (
      <li>
        <details className="group py-1" data-testid="activity-system-group">
          <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-3 py-2 text-sm font-semibold text-[var(--workbench-text)] marker:hidden">
            <span>
              {t('collaboration.activity.systemGroup')
                .replace('{count}', String(group.events.length))}
            </span>
            <span className="flex items-center gap-1 whitespace-nowrap text-[0.68rem] font-medium text-[var(--workbench-muted)]">
              {formatActivityTimeRange(group.events, locale)}
              <ChevronIcon className="h-4 w-4 fill-none stroke-current stroke-2 motion-safe:transition-transform group-open:rotate-180 motion-reduce:transition-none" />
            </span>
          </summary>
          <ol className="border-t border-[var(--workbench-border)] bg-[var(--workbench-surface-muted)] px-3">
            {group.events.map((event) => (
              <ActivityEventRow
                event={event}
                key={event.eventId}
                locale={locale}
                members={members}
                nested
                onPromote={onPromote}
                t={t}
              />
            ))}
          </ol>
        </details>
      </li>
    )
  }
  return (
    <ActivityEventRow
      event={group.kind === 'event' ? group.event : group.events[0]}
      locale={locale}
      members={members}
      onPromote={onPromote}
      t={t}
    />
  )
}

/** Props of {@link WorkItemTimelineRecordRow}. */
export type WorkItemTimelineRecordRowProps = {
  /** Curated item, Agent Run moment, or time entry to show. */
  record: WorkItemTimelineDecision | WorkItemTimelineRun | WorkItemTimelineTime
  /** Locale used for timestamps and run states. */
  locale: Locale
  /** Workspace members used to resolve who recorded time. */
  members: WorkspaceMember[]
  /** Opens a curated item in the Decisions tab; absent hides the action. */
  onOpenDecision?: (itemId: string) => void
  /** Collaboration translator. */
  t: (key: MessageKey) => string
}

/**
 * Renders one curated item, Agent Run start or end, or time entry on the Work Item timeline.
 *
 * Agent rows carry the agent color, so they stand apart from what people did.
 *
 * @param props - Record and actions.
 * @returns One list item.
 */
export function WorkItemTimelineRecordRow({ locale, members, onOpenDecision, record, t }: WorkItemTimelineRecordRowProps) {
  const content = describeTimelineRecord(record, locale, members, t)
  return (
    <li
      className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-3 py-3 text-sm"
      data-record-kind={record.kind}
    >
      <span
        aria-hidden="true"
        className={`mt-1.5 h-2.5 w-2.5 rounded-full ${record.kind === 'run'
          ? 'bg-[var(--workbench-agent)]'
          : 'border-2 border-[var(--workbench-muted-soft)] bg-surface'}`}
      />
      <div className="min-w-0">
        <p className="font-medium leading-5 text-[var(--workbench-text)]">{content.label}</p>
        {content.detail ? (
          <p className="mt-0.5 text-xs leading-5 text-[var(--workbench-muted)] [overflow-wrap:anywhere]">{content.detail}</p>
        ) : null}
        <time
          className="mt-1 block text-[0.68rem] text-[var(--workbench-muted-soft)]"
          dateTime={content.at}
          title={formatActivityDate(content.at, locale, true)}
        >
          {content.workDate ? formatActivityDay(content.workDate, locale) : formatActivityDate(content.at, locale, false)}
        </time>
      </div>
      {record.kind === 'decision' && onOpenDecision ? (
        <button
          aria-label={t('collaboration.timeline.openDecisionLabel').replace('{title}', record.item.title)}
          className="min-h-[44px] whitespace-nowrap px-1 text-xs font-semibold text-[var(--workbench-primary-text)]"
          onClick={() => onOpenDecision(record.item.id)}
          type="button"
        >
          {t('collaboration.timeline.openDecision')}
        </button>
      ) : null}
    </li>
  )
}

/** Text of one timeline record. */
type TimelineRecordContent = {
  /** Sentence naming who did what. */
  label: string
  /** Title, note, or other detail under the sentence. */
  detail?: string
  /** Time the row is placed at. */
  at: string
  /** Start of the work day, for time recorded as a duration, whose times of day carry no meaning. */
  workDate?: string
}

/**
 * Describes one timeline record in words.
 *
 * @param record - Record to describe.
 * @param locale - Display locale.
 * @param members - Workspace members used to resolve who recorded time.
 * @param t - Collaboration translator.
 * @returns Sentence, detail, and placement time.
 */
function describeTimelineRecord(
  record: WorkItemTimelineDecision | WorkItemTimelineRun | WorkItemTimelineTime,
  locale: Locale,
  members: WorkspaceMember[],
  t: (key: MessageKey) => string,
): TimelineRecordContent {
  switch (record.kind) {
    case 'decision':
      return {
        label: t('collaboration.timeline.decisionCreated')
          .replace('{actor}', record.item.createdBy.displayName)
          .replace('{kind}', t(`collaboration.decisions.kind.${record.item.kind}`)),
        detail: record.item.title,
        at: record.item.createdAt,
      }
    case 'run': {
      const labels = createWorkItemAgentRunsLabels(locale)
      if (record.phase === 'started' || !record.run.finishedAt) {
        return {
          label: t('collaboration.timeline.runStarted').replace('{agent}', record.run.agentName),
          at: record.run.startedAt,
        }
      }
      return {
        label: t('collaboration.timeline.runFinished')
          .replace('{agent}', record.run.agentName)
          .replace('{state}', labels.states[readAgentRunDisplayState(record.run)]),
        at: record.run.finishedAt,
      }
    }
    case 'time': {
      const { entry } = record
      const member = formatMemberName(
        members.find((candidate) => candidate.memberKey === entry.userId || candidate.id === entry.userId || candidate.email === entry.userId),
        entry.userId,
      )
      const detail = entry.description?.trim()
      return {
        label: t('collaboration.timeline.timeRecorded')
          .replace('{member}', member)
          .replace('{duration}', formatMinutes(entry.durationMinutes)),
        ...(detail ? { detail } : {}),
        // A full-day duration ends at the next midnight, so it sits and reads at the start of its day.
        at: entry.durationOnly ? entry.startAt : entry.endAt,
        ...(entry.durationOnly ? { workDate: entry.startAt } : {}),
      }
    }
  }
}

/**
 * Props for one activity event row.
 */
type ActivityEventRowProps = {
  /** Event rendered by the row. */
  event?: TeamIssueActivityEvent
  /** Locale used for timestamps. */
  locale: Locale
  /** Workspace members used to resolve the actor. */
  members: WorkspaceMember[]
  /** Whether the row is nested within a system disclosure. */
  nested?: boolean
  /** Optional context promotion action. */
  onPromote?: (event: TeamIssueActivityEvent) => void
  /** Collaboration translator. */
  t: (key: MessageKey) => string
}

/**
 * Renders one audit event without duplicating conversation content.
 *
 * @param props - Event presentation inputs.
 * @returns One activity list row, or null when no event exists.
 */
function ActivityEventRow({
  event,
  locale,
  members,
  nested = false,
  onPromote,
  t,
}: ActivityEventRowProps) {
  if (!event) return null

  return (
    <li
      className={`grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-3 py-3 outline-none focus-visible:ring-2 focus-visible:ring-[var(--workbench-primary)] focus-visible:ring-offset-2 ${nested ? 'text-xs' : 'text-sm'}`}
      data-event-type={event.eventType}
      id={createActivityAnchorId(event.eventId)}
      tabIndex={-1}
    >
      <div className="min-w-0">
        <p className="font-medium leading-5 text-[var(--workbench-text)]">
          {formatActivityLabel(event, members, t)}
        </p>
        <ActivityRelationWorkItems event={event} t={t} />
        <time
          className="mt-1 block text-[0.68rem] text-[var(--workbench-muted-soft)]"
          dateTime={event.occurredAt}
          title={formatActivityDate(event.occurredAt, locale, true)}
        >
          {formatActivityDate(event.occurredAt, locale, false)}
        </time>
      </div>
      {onPromote ? (
        <button
          aria-label={t('collaboration.activity.promoteLabel').replace(
            '{event}',
            formatActivityLabel(event, members, t),
          )}
          className="min-h-[44px] whitespace-nowrap px-1 text-xs font-semibold text-[var(--workbench-primary-text)]"
          onClick={() => onPromote(event)}
          type="button"
        >
          {t('collaboration.activity.promote')}
        </button>
      ) : null}
    </li>
  )
}

/** One relation endpoint shown under an activity label. */
type ActivityRelationWorkItem = {
  /** Label naming the endpoint's role; omitted when the event label already names it. */
  labelKey?: MessageKey
  /** Endpoint the viewer may read. */
  workItem: WorkItemRelationActivityEndpoint
}

/**
 * Lists the relation endpoints of an event in reading order: the previous parent before the new one.
 *
 * @param event - Activity event whose endpoints the server resolved for the viewer.
 * @returns Endpoints to show; empty when the event has none or the viewer may read none.
 */
function readActivityRelationWorkItems(event: TeamIssueActivityEvent): ActivityRelationWorkItem[] {
  const workItems: ActivityRelationWorkItem[] = []
  if (event.relatedWorkItem) workItems.push({ workItem: event.relatedWorkItem })
  if (event.previousParentWorkItem) {
    workItems.push({
      labelKey: 'collaboration.activity.previousParentWorkItem',
      workItem: event.previousParentWorkItem,
    })
  }
  if (event.parentWorkItem) {
    workItems.push({ labelKey: 'collaboration.activity.parentWorkItem', workItem: event.parentWorkItem })
  }
  return workItems
}

/**
 * Props for the relation endpoints of one activity event.
 */
type ActivityRelationWorkItemsProps = {
  /** Event whose endpoints are shown. */
  event: TeamIssueActivityEvent
  /** Collaboration translator. */
  t: (key: MessageKey) => string
}

/**
 * Renders links to the other Work Items of a relation event that the viewer may read.
 *
 * @param props - Event and translator.
 * @returns The endpoint list, or null when there is nothing to show.
 */
function ActivityRelationWorkItems({ event, t }: ActivityRelationWorkItemsProps) {
  const workItems = readActivityRelationWorkItems(event)
  if (workItems.length === 0) return null

  return (
    <ul className="mt-1 grid gap-0.5 text-xs" data-testid="activity-relation-work-items">
      {workItems.map(({ labelKey, workItem }) => (
        <li className="flex min-w-0 items-baseline gap-1.5" key={`${labelKey ?? 'related'}-${workItem.id}`}>
          {labelKey ? (
            <span className="whitespace-nowrap text-[var(--workbench-muted)]">{t(labelKey)}</span>
          ) : null}
          <a
            className="min-w-0 truncate font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline"
            href={workItem.key
              ? createWorkItemKeyPath(workItem.key)
              : createTeamIssuesPath(workItem.teamId, workItem.id)}
            title={workItem.title}
          >
            {workItem.key ? <span className="font-mono">{workItem.key}</span> : null}
            {workItem.key ? ' ' : null}
            {workItem.title}
          </a>
        </li>
      ))}
    </ul>
  )
}

/**
 * Formats one activity label using exact and fallback event mappings.
 *
 * @param event - Activity event to format.
 * @param members - Workspace members available for actor lookup.
 * @param t - Collaboration translator.
 * @returns Human-readable activity label.
 */
function formatActivityLabel(
  event: TeamIssueActivityEvent,
  members: WorkspaceMember[],
  t: (key: MessageKey) => string,
): string {
  const labelKey = readArchiveActivityLabelKey(event) ??
    activityLabelKeys[event.eventType] ??
    inferActivityLabelKey(event.eventType)

  if (!labelKey) return event.summary ?? event.eventType

  const actor = formatMemberName(
    members.find(
      (member) =>
        member.memberKey === event.actorUserId ||
        member.id === event.actorUserId ||
        member.email === event.actorUserId,
    ),
    event.actorUserId,
  )

  return t(labelKey).replace('{actor}', actor)
}

/**
 * Picks the archive or restore label of a Work Item update.
 *
 * The server records an archive and a restore as `work-item.updated` and names them only in the
 * event summary, which it writes from these fixed sentences.
 *
 * @param event - Activity event to label.
 * @returns The archive or restore message key, or undefined for any other event.
 */
function readArchiveActivityLabelKey(event: TeamIssueActivityEvent): MessageKey | undefined {
  if (event.eventType !== 'work-item.updated') return undefined
  if (event.summary === 'Work Item was archived.') return 'collaboration.activity.workItemArchived'
  if (event.summary === 'Work Item was restored.') return 'collaboration.activity.workItemRestored'
  return undefined
}

/**
 * Infers a known activity label from a forward-compatible event name.
 *
 * @param eventType - Append-only audit event type.
 * @returns A message key when the event belongs to a known family.
 */
function inferActivityLabelKey(eventType: string): MessageKey | undefined {
  const normalizedType = eventType.toLowerCase()

  if (
    normalizedType.includes('comment') &&
    (normalizedType.includes('edit') || normalizedType.includes('update'))
  ) {
    return 'collaboration.activity.commentEdited'
  }
  if (normalizedType.includes('comment') && normalizedType.includes('delete')) {
    return 'collaboration.activity.commentDeleted'
  }
  if (normalizedType.includes('comment') && normalizedType.includes('reopen')) {
    return 'collaboration.activity.commentReopened'
  }
  if (normalizedType.includes('comment') && normalizedType.includes('resolve')) {
    return 'collaboration.activity.commentResolved'
  }
  if (normalizedType.includes('reaction')) {
    return normalizedType.includes('remove')
      ? 'collaboration.activity.reactionRemoved'
      : 'collaboration.activity.reactionAdded'
  }
  if (normalizedType.includes('watch')) {
    return normalizedType.includes('unsubscribe') || normalizedType.includes('remove')
      ? 'collaboration.activity.watchUnsubscribed'
      : 'collaboration.activity.watchSubscribed'
  }
  if (normalizedType.includes('file')) {
    if (normalizedType.includes('download')) return 'collaboration.activity.fileDownloaded'
    if (normalizedType.includes('preview')) return 'collaboration.activity.filePreviewed'
    if (normalizedType.includes('delete')) return 'collaboration.activity.fileDeleted'
    if (normalizedType.includes('upload') && normalizedType.includes('complete')) {
      return 'collaboration.activity.fileUploadCompleted'
    }
    return normalizedType.includes('version')
      ? 'collaboration.activity.fileVersionCreated'
      : 'collaboration.activity.fileCreated'
  }
  if (normalizedType.includes('annotation')) {
    return 'collaboration.activity.annotationCreated'
  }
  if (normalizedType.includes('approval')) {
    if (normalizedType.includes('reject')) return 'collaboration.activity.approvalRejected'
    if (normalizedType.includes('change')) {
      return 'collaboration.activity.approvalChangesRequested'
    }
    return normalizedType.includes('request')
      ? 'collaboration.activity.approvalRequested'
      : 'collaboration.activity.approvalApproved'
  }

  return undefined
}

/**
 * Formats one activity timestamp for visible and tooltip variants.
 *
 * @param value - ISO timestamp.
 * @param locale - Application locale.
 * @param includeYear - Whether the output includes a year.
 * @returns Localized timestamp.
 */
function formatActivityDate(
  value: string,
  locale: Locale,
  includeYear: boolean,
): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value

  const options: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    month: 'short',
  }

  if (includeYear) options.year = 'numeric'

  return new Intl.DateTimeFormat(
    locale === 'ja' ? 'ja-JP' : 'en-US',
    options,
  ).format(date)
}

/**
 * Formats the date of a timestamp without its time, for time recorded as a duration.
 *
 * @param value - ISO timestamp.
 * @param locale - Application locale.
 * @returns Localized date.
 */
function formatActivityDay(value: string, locale: Locale): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(locale === 'ja' ? 'ja-JP' : 'en-US', { day: 'numeric', month: 'short' }).format(date)
}

/**
 * Formats the time boundary of one consecutive system group.
 *
 * @param events - Consecutive system events.
 * @param locale - Application locale.
 * @returns Compact start-to-end time range.
 */
function formatActivityTimeRange(
  events: readonly TeamIssueActivityEvent[],
  locale: Locale,
): string {
  const ordered = [...events].sort((left, right) =>
    left.occurredAt.localeCompare(right.occurredAt),
  )
  const oldest = ordered[0]
  const newest = ordered.at(-1)
  if (!oldest || !newest) return ''

  const formatter = new Intl.DateTimeFormat(locale === 'ja' ? 'ja-JP' : 'en-US', {
    hour: '2-digit',
    minute: '2-digit',
  })
  const oldestDate = new Date(oldest.occurredAt)
  const newestDate = new Date(newest.occurredAt)

  if (Number.isNaN(oldestDate.getTime()) || Number.isNaN(newestDate.getTime())) {
    return `${oldest.occurredAt}–${newest.occurredAt}`
  }

  return `${formatter.format(oldestDate)}–${formatter.format(newestDate)}`
}

/**
 * Resolves a member display name with a stable fallback.
 *
 * @param member - Matching Workspace member, when available.
 * @param fallback - Stable actor identifier.
 * @returns Human-readable actor name.
 */
function formatMemberName(
  member: WorkspaceMember | undefined,
  fallback: string,
): string {
  return member?.name?.trim() || member?.email || fallback
}
