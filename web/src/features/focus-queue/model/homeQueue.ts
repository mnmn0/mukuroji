import type {
  FocusItem,
  FocusQueueResponse,
  FocusSignalType,
  GitHubPullRequestSummary,
} from '@mukuroji/contracts'
import type { MessageKey } from '../../../shared/i18n/i18n'
import { isSafeApplicationPath } from '../../../shared/routing/applicationPath'
import { getFocusQueueItems } from './focusQueue'

/** The one action a Home row offers in place, chosen from why the row is there. */
export type HomeFocusAction = 'review' | 'reply' | 'complete' | 'open'

/** One Work Item row of Home, backed by a Focus item. */
export type HomeFocusRow = {
  /** Row kind. */
  kind: 'focus'
  /** Stable row key. */
  id: string
  /** Server-ranked Focus item. */
  item: FocusItem
  /** Action offered on the row. */
  action: HomeFocusAction
  /** Application path the review or reply action opens. */
  sourcePath?: string
}

/** Why a pull request row is on Home. */
export type HomePullRequestReason =
  | 'review-requested'
  | 'changes-requested'
  | 'checks-failed'
  | 'conflicting'
  | 'ready-to-merge'

/** One GitHub pull request row of Home. */
export type HomePullRequestRow = {
  /** Row kind. */
  kind: 'pull-request'
  /** Stable row key. */
  id: string
  /** Pull request snapshot. */
  pullRequest: GitHubPullRequestSummary
  /** Why the row is on Home. */
  reason: HomePullRequestReason
}

/** One row of the attention group, which mixes Work Items and pull requests. */
export type HomeAttentionRow = HomeFocusRow | HomePullRequestRow

/** Home's single column, split into the groups it shows from top to bottom. */
export type HomeQueue = {
  /** Work and pull requests others are waiting on, shown first. */
  attention: HomeAttentionRow[]
  /** The viewer's other open Work Items. */
  mine: HomeFocusRow[]
  /** Work Items the viewer cannot move until someone else acts. */
  waitingOnOthers: HomeFocusRow[]
  /** Work Items the viewer put off until later. */
  snoozed: HomeFocusRow[]
}

/** Pull requests shown on Home, split by the member's role in them. */
export type HomePullRequestInputs = {
  /** Open pull requests that ask for the member's review. */
  toReview?: readonly GitHubPullRequestSummary[]
  /** Pull requests the member opened. */
  created?: readonly GitHubPullRequestSummary[]
  /** The member's GitHub login, used to keep only reviews still requested from them. */
  githubLogin?: string
}

/**
 * Signals that mean another person is waiting for the viewer's answer. An `approval` signal is
 * not one of them: it marks the viewer's own Work Item waiting for someone else's approval.
 */
const answerSignalActions: readonly (readonly [FocusSignalType, HomeFocusAction])[] = [
  ['review-request', 'review'],
  ['mention', 'reply'],
]

/**
 * Builds Home from one Focus snapshot and the member's pull requests.
 *
 * Items the server ranks in Now come first, then pull requests that wait on the member, then the
 * member's other open Work Items, then the ones waiting on others. Completed items are left out.
 *
 * @param response - Permission-filtered Focus snapshot.
 * @param pullRequests - The member's pull request inbox tabs, when GitHub is set up.
 * @param hasCompletedStatus - Whether a Focus item's workflow has a completed status.
 * @returns Home rows grouped in display order.
 */
export function createHomeQueue(
  response: FocusQueueResponse | undefined,
  pullRequests: HomePullRequestInputs,
  hasCompletedStatus: (item: FocusItem) => boolean,
): HomeQueue {
  /** Wraps every item of one Focus section in a Home row. */
  const rows = (section: 'now' | 'next' | 'waiting' | 'snoozed') =>
    getFocusQueueItems(response, section).map((item) => createHomeFocusRow(item, hasCompletedStatus(item)))
  return {
    attention: [...rows('now'), ...createHomePullRequestRows(pullRequests)],
    mine: rows('next'),
    waitingOnOthers: rows('waiting'),
    snoozed: rows('snoozed'),
  }
}

/**
 * Counts what waits on the member, for the Home badge in the sidebar and bottom tabs.
 *
 * @param response - Permission-filtered Focus snapshot.
 * @returns Number of Now items, or undefined while no snapshot is loaded.
 */
export function countHomeAttention(response: FocusQueueResponse | undefined): number | undefined {
  return response ? getFocusQueueItems(response, 'now').length : undefined
}

/**
 * Chooses a Focus item's in-place action: answering someone first, then finishing the work.
 * Work waiting on others only opens, since finishing it is not the next step.
 *
 * @param item - Server-ranked Focus item.
 * @param hasCompletedStatus - Whether the item's workflow has a completed status.
 * @returns The Home row with its action and source path.
 */
export function createHomeFocusRow(item: FocusItem, hasCompletedStatus: boolean): HomeFocusRow {
  for (const [type, action] of answerSignalActions) {
    const signal = item.signals.find((candidate) =>
      candidate.type === type && candidate.permission.canOpenSource)
    const sourcePath = signal?.source.deepLink
    if (item.capabilities.openSource && isSafeApplicationPath(sourcePath)) {
      return { kind: 'focus', id: item.id, item, action, sourcePath }
    }
  }
  const action: HomeFocusAction = item.section !== 'waiting' && item.capabilities.complete && hasCompletedStatus
    ? 'complete'
    : 'open'
  return { kind: 'focus', id: item.id, item, action }
}

/**
 * Picks the open pull requests that wait on the member and says why.
 *
 * Review requests still asked of the member come first. The member's own pull requests are listed only when they can act:
 * a requested change, a failed check, a conflict, or a pull request ready to merge. Drafts are left out.
 *
 * @param pullRequests - The member's pull request inbox tabs.
 * @returns Pull request rows, newest update first within each tab.
 */
export function createHomePullRequestRows(pullRequests: HomePullRequestInputs): HomePullRequestRow[] {
  const login = pullRequests.githubLogin?.toLowerCase()
  const toReview = (pullRequests.toReview ?? [])
    .filter((pullRequest) => pullRequest.state === 'open' && !pullRequest.draft)
    // The to-review tab also keeps pull requests the member already reviewed; those wait on the author.
    .filter((pullRequest) => login === undefined ||
      pullRequest.requestedReviewerLogins.some((reviewer) => reviewer.toLowerCase() === login))
    .map((pullRequest): HomePullRequestRow => createPullRequestRow(pullRequest, 'review-requested'))
  const created = (pullRequests.created ?? []).flatMap((pullRequest): HomePullRequestRow[] => {
    if (pullRequest.state !== 'open' || pullRequest.draft) return []
    const reason = resolveCreatedPullRequestReason(pullRequest)
    return reason ? [createPullRequestRow(pullRequest, reason)] : []
  })
  return [...toReview, ...created]
}

/**
 * Resolves the label of why a pull request is on Home.
 *
 * @param reason - Why the pull request waits on the member.
 * @returns Localized label key.
 */
export function getHomePullRequestReasonMessageKey(reason: HomePullRequestReason): MessageKey {
  switch (reason) {
    case 'review-requested': return 'workspace.home.pullRequest.reviewRequested'
    case 'changes-requested': return 'workspace.home.pullRequest.changesRequested'
    case 'checks-failed': return 'workspace.home.pullRequest.checksFailed'
    case 'conflicting': return 'workspace.home.pullRequest.conflicting'
    case 'ready-to-merge': return 'workspace.home.pullRequest.readyToMerge'
  }
}

/**
 * Resolves the label of a Focus row's in-place action.
 *
 * @param action - Action chosen for the row.
 * @returns Localized button label key.
 */
export function getHomeFocusActionMessageKey(action: HomeFocusAction): MessageKey {
  switch (action) {
    case 'review': return 'workspace.home.action.review'
    case 'reply': return 'workspace.home.action.reply'
    case 'complete': return 'workspace.home.action.complete'
    case 'open': return 'workspace.home.action.open'
  }
}

/**
 * Says why the member can act on their own pull request, most blocking reason first.
 *
 * @param pullRequest - Open, non-draft pull request the member opened.
 * @returns The reason, or undefined when the pull request waits on others.
 */
function resolveCreatedPullRequestReason(
  pullRequest: GitHubPullRequestSummary,
): HomePullRequestReason | undefined {
  if (pullRequest.reviewDecision === 'changes-requested') return 'changes-requested'
  if (pullRequest.checks.state === 'failure') return 'checks-failed'
  if (pullRequest.mergeable === 'conflicting') return 'conflicting'
  if (pullRequest.section === 'ready-to-merge') return 'ready-to-merge'
  return undefined
}

/**
 * Wraps one pull request in a Home row.
 *
 * @param pullRequest - Pull request snapshot.
 * @param reason - Why it is on Home.
 * @returns The row.
 */
function createPullRequestRow(
  pullRequest: GitHubPullRequestSummary,
  reason: HomePullRequestReason,
): HomePullRequestRow {
  return {
    kind: 'pull-request',
    id: `pull-request:${pullRequest.repositoryId}:${pullRequest.number}`,
    pullRequest,
    reason,
  }
}

/** The member's own tasks split by when they are due. */
export type HomeTaskBuckets = {
  /** Tasks due today or already late. */
  today: HomeFocusRow[]
  /** Tasks due later this week. */
  week: HomeFocusRow[]
  /** Tasks due after this week, or with no due date. */
  later: HomeFocusRow[]
  /** Planned effort of the tasks due by the end of this week, in minutes. */
  weekEstimateMinutes: number
}

/**
 * Splits the member's tasks into "due today", "this week", and "later on", keeping their order.
 *
 * The week ends on Sunday. Dates are local calendar dates in `YYYY-MM-DD` form, so they compare as
 * strings.
 *
 * @param rows - The member's tasks in server order.
 * @param today - Today's local date.
 * @returns The buckets and the planned effort due this week.
 */
export function splitHomeTasksByDue(rows: readonly HomeFocusRow[], today: string): HomeTaskBuckets {
  const weekEnd = getWeekEndDate(today)
  const buckets: HomeTaskBuckets = { today: [], week: [], later: [], weekEstimateMinutes: 0 }
  for (const row of rows) {
    const due = row.item.workItem.dueDate
    const bucket = due && due <= today ? buckets.today : due && due <= weekEnd ? buckets.week : buckets.later
    bucket.push(row)
    if (bucket !== buckets.later) buckets.weekEstimateMinutes += row.item.workItem.schedule.plannedEffortMinutes ?? 0
  }
  return buckets
}

/**
 * Counts whole days from one local date to another.
 *
 * @param from - Earlier local date.
 * @param to - Later local date.
 * @returns Days between them; negative when `to` is earlier.
 */
export function countCalendarDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)
}

/**
 * Formats a date as a local `YYYY-MM-DD` calendar date.
 *
 * @param date - Instant to format.
 * @returns The local date.
 */
export function formatLocalCalendarDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/**
 * Finds the Sunday that ends the week of a date.
 *
 * @param date - Local date in `YYYY-MM-DD` form.
 * @returns The Sunday on or after it.
 */
function getWeekEndDate(date: string): string {
  const day = new Date(`${date}T00:00:00Z`)
  const daysToSunday = (7 - day.getUTCDay()) % 7
  day.setUTCDate(day.getUTCDate() + daysToSunday)
  return day.toISOString().slice(0, 10)
}

/**
 * Picks where keyboard focus goes after a row action removed or moved the focused row: the row now
 * at the same position, or the last row when the list got shorter.
 *
 * @param candidateCount - Number of rows that can take focus after the action.
 * @param previousIndex - Position of the acted-on row before the action.
 * @returns Index of the row to focus, or `undefined` when no row is left.
 */
export function resolveHomeFocusIndex(candidateCount: number, previousIndex: number): number | undefined {
  if (candidateCount <= 0) return undefined
  return Math.min(Math.max(previousIndex, 0), candidateCount - 1)
}
