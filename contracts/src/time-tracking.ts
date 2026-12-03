/** Time tracking contract schema version. */
export const TIME_TRACKING_SCHEMA_VERSION = 1 as const

/** Lifecycle state of a time entry. */
export type TimeEntryStatus = 'draft' | 'submitted' | 'approved' | 'rejected' | 'locked'

/** Origin of a time entry. */
export type TimeEntrySource = 'manual' | 'timer'

/**
 * Built-in work categories, in display order. A Workspace starts with these and may retire them
 * or add its own (see `WorkspaceTimeEntryCategorySettings`).
 *
 * Entries saved before categories existed have no category and are reported as uncategorized.
 */
export const TIME_ENTRY_CATEGORIES = [
  'design',
  'implementation',
  'review',
  'meeting',
  'management',
  'training',
  'leave',
] as const

/** Key of a built-in work category. */
export type BuiltInTimeEntryCategory = typeof TIME_ENTRY_CATEGORIES[number]

/**
 * Key of a work category of a time entry, such as `implementation` or `meeting`: a built-in key
 * from {@link TIME_ENTRY_CATEGORIES} or one the Workspace added.
 */
export type TimeEntryCategory = string

/** Report group key used for entries that have no work category. */
export const UNCATEGORIZED_TIME_ENTRY_GROUP_KEY = 'uncategorized' as const

/** Report group key used by a `work-item` report for indirect work, which has no Work Item. */
export const NO_WORK_ITEM_TIME_ENTRY_GROUP_KEY = 'no-work-item' as const

/**
 * Grouping dimension supported by a time tracking report. `phase` groups by the work phase of each
 * entry's category (ADR 0115); `investment` by the investment category of its Work Item or
 * Project (ADR 0116).
 */
export type TimeTrackingGroupBy = 'day' | 'week' | 'user' | 'project' | 'work-item' | 'category' | 'phase' | 'investment'

/** A recorded interval of work. */
export type TimeEntry = {
  /** Contract schema version. */
  schemaVersion: typeof TIME_TRACKING_SCHEMA_VERSION
  /** Stable time entry identifier. */
  id: string
  /** Owning Workspace identifier. */
  workspaceId: string
  /** Owning Team identifier. */
  teamId: string
  /** Optional Project associated with the work. */
  projectId?: string
  /**
   * Canonical Work Item associated with the work; absent for indirect work, such as a meeting,
   * which then always carries a `category`.
   */
  workItemId?: string
  /** Workspace member who recorded the time. */
  userId: string
  /** Inclusive interval start as an ISO 8601 instant. */
  startAt: string
  /** Exclusive interval end as an ISO 8601 instant. */
  endAt: string
  /** Rounded duration in minutes used for reporting. */
  durationMinutes: number
  /**
   * `true` when the member entered only a date and a number of minutes. `startAt` is then the
   * start of that local date and the times of day carry no meaning; absent for timed entries.
   */
  durationOnly?: true
  /** Optional work category; absent for uncategorized entries, including all entries saved before categories. */
  category?: TimeEntryCategory
  /** Optional explanation supplied by the member. */
  description?: string
  /** Whether the interval is chargeable. */
  billable: boolean
  /** ISO 4217 currency code for confidential money fields. */
  currency: string
  /** Approval lifecycle state. */
  status: TimeEntryStatus
  /** How the interval was recorded. */
  source: TimeEntrySource
  /** Optimistic concurrency revision. */
  revision: number
  /** Confidential hourly rate in minor currency units. */
  hourlyRateMinor?: number
  /** Confidential calculated cost in minor currency units. */
  actualCostMinor?: number
  /** Creation timestamp. */
  createdAt: string
  /** Last update timestamp. */
  updatedAt: string
  /** Submission timestamp. */
  submittedAt?: string
  /** Approval timestamp. */
  approvedAt?: string
  /** Rejection timestamp. */
  rejectedAt?: string
  /** Lock timestamp after approval. */
  lockedAt?: string
}

/** A durable running timer that has not yet produced a time entry. */
export type RunningTimer = {
  /** Contract schema version. */
  schemaVersion: typeof TIME_TRACKING_SCHEMA_VERSION
  /** Stable timer identifier. */
  id: string
  /** Owning Workspace identifier. */
  workspaceId: string
  /** Owning Team identifier. */
  teamId: string
  /** Optional Project associated with the timer. */
  projectId?: string
  /** Canonical Work Item associated with the timer. */
  workItemId: string
  /** Workspace member who owns the timer. */
  userId: string
  /** Timer start as an ISO 8601 instant. */
  startedAt: string
  /** Optional explanation to copy to the created entry. */
  description?: string
  /** Whether the resulting interval is chargeable. */
  billable: boolean
  /** Optimistic concurrency revision. */
  revision: number
  /** Last durable update timestamp. */
  updatedAt: string
}

/** Immutable history record for a time entry lifecycle change. */
export type TimeEntryHistory = {
  /** Stable history identifier. */
  id: string
  /** Time entry identifier. */
  entryId: string
  /**
   * Lifecycle operation that created the record. `returned` is a manager sending an approved or
   * locked entry back to `rejected` so the member can correct it; it always carries a reason.
   */
  action: 'created' | 'updated' | 'submitted' | 'approved' | 'rejected' | 'locked' | 'returned'
  /** Previous lifecycle state when applicable. */
  fromStatus?: TimeEntryStatus
  /** New lifecycle state when applicable. */
  toStatus?: TimeEntryStatus
  /** Actor who performed the operation. */
  actorUserId: string
  /** Optional rejection or edit explanation. */
  reason?: string
  /** History creation timestamp. */
  occurredAt: string
}

/**
 * A closed month of a Team's time entries.
 *
 * While a month is closed, entries whose interval overlaps it cannot be created, edited, or moved
 * through the lifecycle, except for locking approved entries. A manager reopens the month with a
 * reason.
 */
export type TimePeriodClose = {
  /** Contract schema version. */
  schemaVersion: typeof TIME_TRACKING_SCHEMA_VERSION
  /** Owning Workspace identifier. */
  workspaceId: string
  /** Team whose entries the close applies to. */
  teamId: string
  /** Closed calendar month as `YYYY-MM`. */
  month: string
  /** IANA timezone that defines the first and last instant of the month. */
  timeZone: string
  /** Manager who closed the month. */
  closedBy: string
  /** Close timestamp. */
  closedAt: string
}

/** One Team's close state for a month, read by a Workspace administrator. */
export type WorkspaceTimePeriodTeamState = {
  /** Team identifier. */
  teamId: string
  /** Team name from the Workspace directory, when the server knows it. */
  name?: string
  /** The Team's close of the month; absent while the month is open for the Team. */
  close?: TimePeriodClose
}

/** Outcome of a Workspace-wide close or reopen for one Team. */
export type WorkspaceTimePeriodTeamResult = {
  /** Team identifier. */
  teamId: string
  /**
   * `closed` or `reopened` when this request changed the Team, `already-closed` or `not-closed`
   * when the Team was already in the requested state, and `failed` when the Team needs a retry.
   */
  status: 'closed' | 'already-closed' | 'reopened' | 'not-closed' | 'failed'
}

/** Result of closing or reopening one month for every Team of a Workspace. */
export type WorkspaceTimePeriodResult = {
  /** Month as `YYYY-MM`. */
  month: string
  /** Outcome for each Team, in Team order. */
  results: WorkspaceTimePeriodTeamResult[]
  /** Whether any Team failed and needs a retry. */
  partialFailure: boolean
}

/** Budget consumption percentage that notifies a Project budget's owner when no other is set (ADR 0105). */
export const TIME_BUDGET_ALERT_PERCENT_DEFAULT = 90

/** Lowest budget alert percentage. */
export const TIME_BUDGET_ALERT_PERCENT_MIN = 1

/** Highest budget alert percentage. */
export const TIME_BUDGET_ALERT_PERCENT_MAX = 1000

/**
 * Reports whether a value is a valid budget alert percentage: a whole number from
 * {@link TIME_BUDGET_ALERT_PERCENT_MIN} to {@link TIME_BUDGET_ALERT_PERCENT_MAX}.
 *
 * @param value - Candidate value.
 * @returns Whether it is a valid alert percentage.
 */
export function isTimeBudgetAlertPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= TIME_BUDGET_ALERT_PERCENT_MIN && value <= TIME_BUDGET_ALERT_PERCENT_MAX
}

/** A budget for a Team or Project and optional local-date period. */
export type TimeBudget = {
  /** Contract schema version. */
  schemaVersion: typeof TIME_TRACKING_SCHEMA_VERSION
  /** Owning Workspace identifier. */
  workspaceId: string
  /** Team that owns the scope; Project IDs are unique only within their Team. */
  teamId: string
  /** Budget scope. */
  scopeType: 'team' | 'project'
  /** Team or Project identifier selected by scopeType. */
  scopeId: string
  /** Budget amount in minor currency units. */
  amountMinor: number
  /** ISO 4217 currency code. */
  currency: string
  /** Inclusive local period start. */
  periodFrom?: string
  /** Inclusive local period end. */
  periodTo?: string
  /**
   * `true` for one of the scope's budgets per period (ADR 0077), which always has both period
   * dates; absent for the scope's default budget.
   */
  periodBudget?: true
  /**
   * Consumption percentage of a Project budget that notifies the Project's owner and fires the
   * `budget-threshold` Automation trigger (ADR 0105); absent means
   * {@link TIME_BUDGET_ALERT_PERCENT_DEFAULT}. Team budgets keep it but do not notify.
   */
  alertPercent?: number
  /** Optimistic concurrency revision. */
  revision: number
  /** Last update timestamp. */
  updatedAt: string
}

/** A single grouped time tracking report row. */
export type TimeSummaryGroup = {
  /** Stable group key. */
  key: string
  /** Human-readable group label. */
  label: string
  /** Total duration in minutes. */
  minutes: number
  /** Billable duration in minutes. */
  billableMinutes: number
  /** Number of entries contributing to the group. */
  entryCount: number
  /**
   * Canonical estimates (`schedule.plannedEffortMinutes`) attributed to the group; absent when none
   * has one.
   *
   * Day and week groups split each Work Item's estimate across the calendar groups in proportion to
   * its recorded actual time in each. Other groups add each Work Item's estimate once.
   */
  estimateMinutes?: number
  /** Confidential actual cost in minor currency units. */
  actualCostMinor?: number
  /** Confidential actual cost totals keyed by ISO currency code. */
  actualCostByCurrency?: Readonly<Record<string, number>>
}

/** Aggregated time tracking report. */
export type TimeTrackingSummary = {
  /** Inclusive period start as an ISO 8601 instant. */
  from: string
  /** Exclusive period end as an ISO 8601 instant. */
  to: string
  /** IANA timezone used for calendar grouping. */
  timeZone: string
  /** Grouping dimension used by the report. */
  groupBy: TimeTrackingGroupBy
  /** Grouped report rows. */
  groups: TimeSummaryGroup[]
  /** Total duration in minutes. */
  totalMinutes: number
  /** Total billable duration in minutes. */
  totalBillableMinutes: number
  /** Total estimate in minutes visible to the caller. */
  totalEstimateMinutes: number
  /** Confidential total actual cost in minor currency units. */
  totalActualCostMinor?: number
  /** Confidential total actual cost totals keyed by ISO currency code. */
  totalActualCostByCurrency?: Readonly<Record<string, number>>
  /**
   * Budget for the requested scope, when configured and authorized: the scope's budget for exactly
   * the report period when one exists, otherwise its default budget.
   */
  budget?: TimeBudget
  /** The scope's budgets per period in period order, when authorized like `budget`. */
  budgetPeriods?: TimeBudget[]
  /** Whether money fields were withheld from this response. */
  costsRedacted: boolean
  /**
   * Whether the caller manages time in the Team. When `false`, the report totals only the
   * caller's own entries; when `true`, it also totals other members' entries in the Projects the
   * caller manages and entries without a Project. Exception: a report grouped by Work Item
   * (`groupBy=work-item`) totals every member's entries in the caller's visible Projects and
   * outside Projects whatever this flag says, so the flag alone does not tell that report's scope.
   */
  canManageTeam: boolean
}

/** Daily and weekly timesheet view. */
export type TimeSheet = {
  /** Inclusive local period start. */
  from: string
  /** Inclusive local period end. */
  to: string
  /** IANA timezone used to split intervals. */
  timeZone: string
  /** Daily rows in local-date order. */
  days: TimeSummaryGroup[]
  /** Weekly rows in local-week order. */
  weeks: TimeSummaryGroup[]
  /** Whether money fields were withheld from this response. */
  costsRedacted: boolean
  /**
   * Whether the caller manages time in the Team. When `false`, the rows total only the caller's
   * own entries; when `true`, they also total other members' entries in the Projects the caller
   * manages and entries without a Project.
   */
  canManageTeam: boolean
}

/** The caller's own time in one Team of the personal timesheet. */
export type MyTimesheetTeam = {
  /** Team identifier. */
  teamId: string
  /** Team display name. */
  name: string
  /**
   * Whether the caller may record and submit time and weekly reports in the Team. `false` for a
   * Team the caller can only view, and for a read-only Workspace member such as a guest.
   */
  canRecordTime: boolean
  /**
   * Whether the caller manages time in the Team: approves time in a Project they manage, or in
   * the whole Team. The totals and entries here still hold only the caller's own time.
   */
  canManageTeam: boolean
  /** The caller's own daily and weekly totals in the Team. */
  timesheet: TimeSheet
  /** The caller's own entries in the period, without money fields. */
  entries: TimeEntry[]
}

/** The caller's own time across every Team they can view, for one period. */
export type MyTimesheet = {
  /** IANA timezone used to split intervals. */
  timeZone: string
  /** One row per Team, in directory order. */
  teams: MyTimesheetTeam[]
}

/** Result of submitting one Team's part of the personal timesheet. */
export type MyTimesheetSubmitTeamResult = {
  /** Team identifier. */
  teamId: string
  /** Entries submitted in the Team. */
  count: number
  /** Entries that could not be submitted and need a retry. */
  failedEntryIds: string[]
  /**
   * Whether the Team could not be processed at all, for example after losing access; every entry
   * sent for it is then in `failedEntryIds`.
   */
  failed?: boolean
}

/** One time entry a cross-Team submission names. */
export type MyTimesheetSubmitEntry = {
  /** Team the entry is stored in. */
  teamId: string
  /** Time entry identifier. */
  entryId: string
  /** Revision of the entry the member saw; a newer entry is not submitted. */
  expectedRevision: number
}

/** Request body of `POST /api/time-tracking/my-timesheet/submit`. */
export type MyTimesheetSubmitRequest = {
  /** Inclusive period start as an ISO 8601 instant. */
  from: string
  /** Exclusive period end as an ISO 8601 instant. */
  to: string
  /** Entries to submit, 1 to 500; only these are submitted. */
  entries: MyTimesheetSubmitEntry[]
}

/** Result of submitting the caller's draft and rejected time in every Team at once. */
export type MyTimesheetSubmitResult = {
  /** Entries submitted across every Team. */
  count: number
  /** Entries that could not be submitted and need a retry. */
  failedEntryIds: string[]
  /** Whether any entry failed. */
  partialFailure: boolean
  /** Per-Team results, in the order the Teams first appear in the request. */
  teams: MyTimesheetSubmitTeamResult[]
}

/** Kind of the member's own action a time entry candidate is derived from. */
export type TimeEntryCandidateSource = 'status' | 'comment'

/** Time entry candidate sources, in display order. */
export const TIME_ENTRY_CANDIDATE_SOURCES: readonly TimeEntryCandidateSource[] = ['status', 'comment']

/** Shortest candidate, and the step candidate minutes are rounded to. */
export const TIME_ENTRY_CANDIDATE_STEP_MINUTES = 30

/** Longest candidate for one Work Item on one day. */
export const TIME_ENTRY_CANDIDATE_MAX_MINUTES = 4 * 60

/** Working minutes of one day that recorded time and candidates together never exceed. */
export const TIME_ENTRY_CANDIDATE_DAY_MINUTES = 8 * 60

/**
 * Suggested time for one Work Item on one day, derived from the member's own status changes and
 * comments. It is not stored: confirming it creates an ordinary draft time entry.
 */
export type TimeEntryCandidate = {
  /** Stable identifier of the day and Work Item, the base of the Idempotency-Key when confirming. */
  id: string
  /** Team the Work Item belongs to. */
  teamId: string
  /** Work Item the time would be recorded against. */
  workItemId: string
  /** Local date in the requested timezone as `YYYY-MM-DD`. */
  date: string
  /** Suggested minutes, a multiple of `TIME_ENTRY_CANDIDATE_STEP_MINUTES`. */
  minutes: number
  /** Kinds of action found that day, in `TIME_ENTRY_CANDIDATE_SOURCES` order. */
  sources: TimeEntryCandidateSource[]
}

/** Response of `GET /api/time-tracking/my-candidates`. */
export type TimeEntryCandidates = {
  /** IANA timezone used to split days. */
  timeZone: string
  /** Candidates ordered by date, then Team and Work Item. */
  candidates: TimeEntryCandidate[]
  /** False when the activity read hit its limit, so later actions in the period are missing. */
  complete: boolean
}
