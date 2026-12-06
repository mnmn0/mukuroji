import {
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  QueryCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb'
import type {
  AvailabilityOutlook,
  CalendarTimeOffSpan,
  CapacityPlanningGranularity,
  ResourceAssignment,
  ResourceRequest,
  SaveWorkloadMemberProfileInput,
  CreateResourceAssignmentInput,
  CreateResourceRequestInput,
  UpdateResourceAssignmentInput,
  UpdateResourceRequestInput,
  WorkloadCell,
  WorkloadCellStatus,
  WorkloadContributorShare,
  WorkloadAbsence,
  WorkloadHoliday,
  WorkloadMemberProfile,
  WorkloadMemberSummary,
  WorkloadSnapshot,
  WorkloadSnapshotViewer,
  WorkloadTimeOffDay,
  WorkloadUnassignedRequestCell,
  WorkingSchedule,
  WorkItemScheduleCalendarPolicy,
  WorkspaceWorkloadCell,
  WorkspaceWorkloadMember,
  WorkspaceWorkloadProjectShare,
  WorkspaceWorkloadSnapshot,
  WorkspaceWorkloadTeam,
  WorkspaceWorkloadTeamShare,
  WorkspaceWeekStartDay,
} from '@mukuroji/contracts'
import {
  CAPACITY_PLANNING_SCHEMA_VERSION,
  DEFAULT_WORKSPACE_CALENDAR_SETTINGS,
  createWorkspaceWorkItemCalendarPolicy,
  isWorkloadCalendarSource,
  workspaceWeekContaining,
} from '@mukuroji/contracts'
import {
  createAuditFieldChanges,
  createMutationAuditEventPut,
  type MutationAuditContext,
  type MutationAuditEventInput,
} from '../audit'

const TEAM_RECORD_PREFIX = 'CAPACITY#TEAM#'
const MAX_RANGE_DAYS = 366
const MAX_PROFILES = 2_000
const MAX_REQUESTS = 10_000
const MAX_ASSIGNMENTS = 20_000
const MAX_SKILLS = 64
const MAX_STATE_BYTES = 350_000
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u
/** Days after their end date that canceled, rejected, and empty request rows are kept. */
const CLOSED_ROW_RETENTION_DAYS = 30
/**
 * Most audit events one Team write may carry: DynamoDB transactions hold at most 100 items and
 * the Team state Put is one of them.
 */
const MAX_AUDIT_EVENTS_PER_WRITE = 99
/**
 * Most assignments one request cancellation can cancel with it. Each gets its own audit event,
 * so with the request's event they stay within `MAX_AUDIT_EVENTS_PER_WRITE`.
 */
const MAX_CASCADE_ASSIGNMENTS = MAX_AUDIT_EVENTS_PER_WRITE - 1
/** Days after their end date that any row is kept; longer than the widest snapshot range. */
const PAST_ROW_RETENTION_DAYS = 400
/** Audit entity type for Team workload changes. */
const WORKLOAD_AUDIT_ENTITY_TYPE = 'team-workload'

/** A time entry projection used by capacity calculations. */
export type WorkloadTimeEntry = {
  /** Workspace member who recorded the time. */
  memberId: string
  /** Optional Project identifier used for project-scoped visibility. */
  projectId?: string
  /** Canonical Work Item identifier; absent for indirect work such as meetings. */
  workItemId?: string
  /** Inclusive instant start. */
  startAt: string
  /** Exclusive instant end. */
  endAt: string
  /** Rounded duration in minutes. */
  durationMinutes: number
  /** Time-entry lifecycle status. */
  status: string
}

/**
 * The canonical estimate of one Work Item used by capacity calculations.
 *
 * The estimate is the Work Item's `schedule.plannedEffortMinutes`; assignment planned effort only
 * weights how a Work Item's remaining effort is shared between its assignments.
 */
export type WorkloadEstimate = {
  /** Canonical Work Item identifier. */
  workItemId: string
  /** Canonical planned effort (estimate) in minutes, when set. */
  estimateMinutes?: number
  /** Recorded remaining effort, or 0 for a completed or canceled Work Item, when known. */
  remainingEffortMinutes?: number
  /** Project of the Work Item, when assigned. */
  projectId?: string
  /** Local dates over which contributor shares are placed; absent when unscheduled. */
  window?: { fromDate: string, toDate: string }
  /** Unfinished contributor shares of decided members with planned effort. */
  contributors?: Array<{
    /** Contributor assignment ID within the Work Item. */
    assignmentId: string
    /** Contributing member. */
    memberId: string
    /** Planned effort of the share in minutes. */
    plannedEffortMinutes: number
  }>
}

/** Read-only source data needed to reconcile capacity with actual time. */
export type CapacityPlanningDataSource = {
  /** Lists time entries for the selected Team and broad time range. */
  listTimeEntries(input: {
    /** Workspace identifier. */
    workspaceId: string
    /** Team identifier. */
    teamId: string
    /** Inclusive instant lower bound. */
    from: string
    /** Exclusive instant upper bound. */
    to: string
  }): Promise<WorkloadTimeEntry[]>
  /**
   * Lists the canonical Work Item estimates and remaining effort for the selected Team.
   *
   * @throws CapacityPlanningError with code {@link WORKLOAD_ESTIMATES_LIMIT_EXCEEDED} when the
   *   Team has too many Work Items to read.
   */
  listEstimates(workspaceId: string, teamId: string): Promise<WorkloadEstimate[]>
}

/** Durable store for one Workspace/Team capacity planning state. */
export interface CapacityPlanningRepository {
  /** Reads the current Team state. */
  getState(workspaceId: string, teamId: string): Promise<CapacityPlanningState>
  /** Reads every Team state saved in the Workspace, for Workspace-wide totals. */
  listStates(workspaceId: string): Promise<TeamCapacityPlanningState[]>
  /**
   * Saves the state using the previous Team revision as a CAS condition.
   *
   * @param audit - Audit events written atomically with the state, when the caller records them.
   */
  saveState(
    workspaceId: string,
    teamId: string,
    state: CapacityPlanningState,
    expectedRevision: number,
    audit?: CapacityPlanningAudit,
  ): Promise<void>
}

/** Reads the time off members' calendars hold, as the calendar time-off module stores it. */
export interface MemberTimeOffReader {
  /**
   * Lists every member's counted time off in the Workspace.
   *
   * @param workspaceId - Workspace identifier.
   * @returns Spans by member identifier; members without time off may be absent.
   */
  listSpans(workspaceId: string): Promise<ReadonlyMap<string, readonly CalendarTimeOffSpan[]>>
}

/** Counted calendar time off by member, given to the pure snapshot builders. */
export type MemberTimeOffSpans = ReadonlyMap<string, readonly CalendarTimeOffSpan[]>

/** Input for a member's availability outlook. */
export type AvailabilityOutlookInput = {
  /** Workspace identifier. */
  workspaceId: string
  /** Member whose week is computed. */
  memberId: string
  /** Inclusive first date of the week. */
  weekStart: string
  /** Workspace calendar that inheriting profiles follow; the default calendar when omitted. */
  workspaceCalendar?: WorkItemScheduleCalendarPolicy
  /** Teams that are not archived; every stored Team counts when omitted. */
  activeTeamIds?: ReadonlySet<string>
}

/** Audit events for one workload mutation and the request context that produced them. */
export type CapacityPlanningAudit = {
  /** Request-scoped actor, source, and idempotency context. */
  context: MutationAuditContext
  /** Events to write in the same transaction as the Team state. */
  events: MutationAuditEventInput[]
}

/** Options shared by workload mutations. */
export type CapacityPlanningMutationOptions = {
  /** Request audit context; when absent the mutation is saved without audit events. */
  auditContext?: MutationAuditContext
}

/** Storage shape kept private to the capacity-planning module. */
export type CapacityPlanningState = {
  /** Workspace/Team-wide optimistic concurrency revision. */
  revision: number
  /** Member availability profiles. */
  profiles: WorkloadMemberProfile[]
  /** Resource requests. */
  requests: ResourceRequest[]
  /** Resource assignments. */
  assignments: ResourceAssignment[]
  /** Last update timestamp. */
  updatedAt?: string
}

/** One Team's stored capacity planning state, read for Workspace-wide totals. */
export type TeamCapacityPlanningState = {
  /** Team that owns the state. */
  teamId: string
  /** Stored state. */
  state: CapacityPlanningState
}

/** Visibility of one Team in a Workspace workload read, resolved by the HTTP adapter. */
export type WorkspaceWorkloadTeamVisibility = {
  /** Team identifier. */
  teamId: string
  /** Team display name. */
  name: string
  /** Member allowlist for the caller in this Team. Undefined means every member. */
  visibleMemberIds?: ReadonlySet<string>
  /** Project allowlist for the caller in this Team. Undefined means every Project. */
  visibleProjectIds?: ReadonlySet<string>
  /** Whether confidential assignments in this Team may be shown in detail. */
  canViewConfidential: boolean
}

/** Input for a Workspace workload read after HTTP authorization has been performed. */
export type WorkspaceWorkloadSnapshotInput = {
  /** Workspace identifier. */
  workspaceId: string
  /** Inclusive local start date. */
  fromDate: string
  /** Inclusive local end date. */
  toDate: string
  /** Requested output granularity. */
  granularity: CapacityPlanningGranularity
  /** Member whose own confidential assignments stay visible. */
  viewerMemberId: string
  /** Teams the caller may view, with each Team's visibility; other Teams count only in totals. */
  teams: readonly WorkspaceWorkloadTeamVisibility[]
  /** Workspace calendar that inheriting profiles follow; the default calendar when omitted. */
  workspaceCalendar?: WorkItemScheduleCalendarPolicy
  /**
   * Teams that are not archived. Records of other Teams stay stored but count nowhere; every
   * stored Team counts when omitted.
   */
  activeTeamIds?: ReadonlySet<string>
  /** Day weekly buckets start on, from 0 (Sunday) to 6. Monday is used when omitted. */
  weekStartDay?: WorkspaceWeekStartDay
  /** Counted calendar time off by member; none when omitted. */
  memberTimeOff?: MemberTimeOffSpans
}

/** Input for a workload read after HTTP authorization has been performed. */
export type WorkloadSnapshotInput = {
  /** Workspace identifier. */
  workspaceId: string
  /** Team identifier. */
  teamId: string
  /** Inclusive local start date. */
  fromDate: string
  /** Inclusive local end date. */
  toDate: string
  /** Requested output granularity. */
  granularity: CapacityPlanningGranularity
  /** Member whose private assignments remain visible. */
  viewerMemberId?: string
  /** Member allowlist for the caller. Undefined means the entire Team. */
  visibleMemberIds?: ReadonlySet<string>
  /** Project allowlist for the caller. Undefined means the entire Team. */
  visibleProjectIds?: ReadonlySet<string>
  /** Whether confidential assignments and requests may be returned. */
  canViewConfidential: boolean
  /** The viewer and their review rights, echoed on the snapshot for the client. */
  viewer?: WorkloadSnapshotViewer
  /**
   * Workspace calendar that profiles inheriting it follow: its time zone, working weekdays, and
   * every day off. The default Workspace calendar is used when omitted.
   */
  workspaceCalendar?: WorkItemScheduleCalendarPolicy
  /**
   * Every Team state of the Workspace, this Team's included. When given, each cell also carries
   * the member's Workspace-wide capacity, allocation, and status.
   */
  workspaceTeamStates?: readonly TeamCapacityPlanningState[]
  /** Marks the snapshot as leaving out the Workspace-wide totals that could not be read. */
  workspaceTotalsUnavailable?: boolean
  /**
   * Teams that are not archived, for the Workspace-wide totals; every stored Team counts when
   * omitted. The Team being read always counts.
   */
  activeTeamIds?: ReadonlySet<string>
  /** Day weekly buckets start on, from 0 (Sunday) to 6. Monday is used when omitted. */
  weekStartDay?: WorkspaceWeekStartDay
  /** Counted calendar time off by member; the service reads it when omitted. */
  memberTimeOff?: MemberTimeOffSpans
}

/** Input for a what-if calculation that never persists. */
export type WorkloadWhatIfInput = WorkloadSnapshotInput & {
  /** Existing assignment to replace, or undefined to preview a new assignment. */
  assignmentId?: string
  /** Preview member. */
  memberId: string
  /** Preview start date. */
  assignmentFromDate: string
  /** Preview end date. */
  assignmentToDate: string
  /** Preview allocation minutes. */
  allocationMinutes: number
  /** Preview planned effort minutes. */
  plannedEffortMinutes: number
}

/** Error code of a Team whose Work Items are too many to read their estimates. */
export const WORKLOAD_ESTIMATES_LIMIT_EXCEEDED = 'WorkloadEstimatesLimitExceeded'

/**
 * Tells whether an error is a Team having too many Work Items to read its estimates.
 *
 * @param error - Thrown value.
 * @returns True for the {@link WORKLOAD_ESTIMATES_LIMIT_EXCEEDED} capacity-planning error.
 */
function isWorkloadEstimatesLimitExceeded(error: unknown): boolean {
  return error instanceof CapacityPlanningError && error.code === WORKLOAD_ESTIMATES_LIMIT_EXCEEDED
}

/** Stable capacity-planning validation and authorization error. */
export class CapacityPlanningError extends Error {
  /** HTTP status used by the transport adapter. */
  readonly status: number
  /** Stable client-facing error code. */
  readonly code: string

  /** Creates a capacity-planning error. */
  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'CapacityPlanningError'
    this.status = status
    this.code = code
  }
}

/** Creates a standard Monday-Friday schedule with eight-hour weekdays. */
export function createDefaultWorkingSchedule(): WorkingSchedule {
  const weekday = { enabled: true, minutes: 480 }
  const weekend = { enabled: false, minutes: 0 }
  return {
    monday: { ...weekday },
    tuesday: { ...weekday },
    wednesday: { ...weekday },
    thursday: { ...weekday },
    friday: { ...weekday },
    saturday: { ...weekend },
    sunday: { ...weekend },
  }
}

/** Builds a visibility-filtered workload snapshot from deterministic source data. */
export function buildWorkloadSnapshot(
  state: CapacityPlanningState,
  entries: readonly WorkloadTimeEntry[],
  estimates: readonly WorkloadEstimate[],
  input: WorkloadSnapshotInput,
  generatedAt = new Date().toISOString(),
): WorkloadSnapshot {
  const { fromDate, toDate } = validateDateRange(input.fromDate, input.toDate)
  const storedProfiles = state.profiles.filter((profile) =>
    input.visibleMemberIds === undefined || input.visibleMemberIds.has(profile.memberId)
  )
  const workspaceCalendar = input.workspaceCalendar ??
    createWorkspaceWorkItemCalendarPolicy(DEFAULT_WORKSPACE_CALENDAR_SETTINGS)
  const timeOffCache = createDateTimeFormatterCache()
  const profiles = storedProfiles.map((profile) =>
    resolveEffectiveProfile(profile, workspaceCalendar, input.memberTimeOff?.get(profile.memberId), timeOffCache))
  const profileByMemberId = new Map(profiles.map((profile) => [profile.memberId, profile]))
  const isProjectVisible = (projectId: string | undefined): boolean =>
    input.visibleProjectIds === undefined || projectId === undefined || input.visibleProjectIds.has(projectId)
  const visibleAssignments = state.assignments.filter((assignment) =>
    isAssignmentVisible(assignment, input, profileByMemberId, isProjectVisible)
  )
  const visibleAssignmentRequestIds = new Set(
    visibleAssignments.flatMap((assignment) => assignment.requestId ? [assignment.requestId] : []),
  )
  const visibleRequests = state.requests.filter((request) =>
    isProjectVisible(request.projectId) &&
    (!request.confidential || input.canViewConfidential || visibleAssignmentRequestIds.has(request.id))
  )
  const redactedAssignmentCount = state.assignments.filter((assignment) =>
    assignment.status !== 'canceled' &&
    profileByMemberId.has(assignment.memberId) &&
    isProjectVisible(assignment.projectId) &&
    assignment.confidential &&
    !input.canViewConfidential &&
    assignment.memberId !== input.viewerMemberId
  ).length
  // Every active assignment counts, visible or not, matching how request status is derived.
  const activeAssignmentsByRequestId = new Map<string, ResourceAssignment[]>()
  for (const assignment of state.assignments) {
    if (!assignment.requestId || assignment.status === 'canceled') continue
    activeAssignmentsByRequestId.set(assignment.requestId, [
      ...(activeAssignmentsByRequestId.get(assignment.requestId) ?? []),
      assignment,
    ])
  }
  const snapshotDates = new Set(listCalendarDates(fromDate, toDate))
  const redactedRequestCount = state.requests.filter((request) =>
    isProjectVisible(request.projectId) && request.confidential && !input.canViewConfidential
  ).length
  const actualByMember = createActualMinutesByMemberDate(
    profiles,
    entries.filter((entry) => isProjectVisible(entry.projectId)),
    fromDate,
    toDate,
  )
  const actualByWorkItemId = aggregateActualMinutesByWorkItem(actualByMember)
  const estimateByWorkItemId = new Map(estimates.map((estimate) => [estimate.workItemId, estimate]))
  const contributorShares = listWorkloadContributorShares(
    estimates,
    state.assignments,
    (memberId) => profileByMemberId.has(memberId),
    isProjectVisible,
  )
  // Contributor shares count like assignments in the member rows, but stay out of `assignments`
  // because they belong to the Work Item and cannot be moved here.
  const countedAssignments = [
    ...visibleAssignments,
    ...contributorShares.map((share) => toContributorWorkloadAssignment(share, input, generatedAt)),
  ]
  const remainingEffortByAssignmentId = calculateRemainingEffortByAssignment(
    countedAssignments,
    actualByWorkItemId,
    estimateByWorkItemId,
    fromDate,
    toDate,
  )

  const members = profiles.map((profile, index) =>
    calculateMemberSummary(
      profile,
      storedProfiles[index] ?? profile,
      countedAssignments.filter((assignment) => assignment.memberId === profile.memberId),
      actualByMember.get(profile.memberId) ?? { byDate: new Map(), byWorkItemId: new Map() },
      fromDate,
      toDate,
      input.granularity,
      remainingEffortByAssignmentId,
      input.weekStartDay ?? DEFAULT_WORKSPACE_CALENDAR_SETTINGS.weekStartDay,
    )
  )
  if (input.workspaceTeamStates) {
    const dates = listCalendarDates(fromDate, toDate)
    for (const member of members) {
      const daily = buildMemberWorkspaceDaily(
        member.memberId,
        input.workspaceTeamStates,
        workspaceCalendar,
        dates,
        input.memberTimeOff?.get(member.memberId),
      )
      if (daily) {
        applyWorkspaceTotals(member, daily, input.granularity, input.weekStartDay ?? DEFAULT_WORKSPACE_CALENDAR_SETTINGS.weekStartDay)
      }
    }
  }

  return {
    schemaVersion: CAPACITY_PLANNING_SCHEMA_VERSION,
    workspaceId: input.workspaceId,
    teamId: input.teamId,
    fromDate,
    toDate,
    granularity: input.granularity,
    weekStartDay: input.weekStartDay ?? DEFAULT_WORKSPACE_CALENDAR_SETTINGS.weekStartDay,
    members,
    requests: visibleRequests.map(clone),
    assignments: visibleAssignments.map(clone),
    contributorShares,
    redactedAssignmentCount,
    ...(input.workspaceTotalsUnavailable ? { workspaceTotalsUnavailable: true } : {}),
    redactedRequestCount,
    unassignedRequestCells: Object.fromEntries(visibleRequests.map((request) => [
      request.id,
      calculateUnassignedRequestCells(
        request,
        activeAssignmentsByRequestId.get(request.id) ?? [],
        snapshotDates,
        input.granularity,
        input.weekStartDay ?? DEFAULT_WORKSPACE_CALENDAR_SETTINGS.weekStartDay,
      ),
    ])),
    revision: state.revision,
    generatedAt,
    ...(input.viewer ? { viewer: { ...input.viewer } } : {}),
  }
}

/**
 * Lists the Work Item contributor shares counted in the visible members' workload.
 *
 * A share is counted for a counted member on a scheduled, visible Work Item. It is left out when that member has any resource assignment for the same Work Item that is not
 * canceled, confidential ones included, because the assignment already plans that member's part
 * and counting both would double the same work.
 *
 * @param estimates - Canonical Work Item estimates with their contributor shares.
 * @param assignments - Every stored resource assignment of the Team.
 * @param isMemberCounted - Whether a member's shares count, such as a visible member with a profile.
 * @param isProjectVisible - Project visibility of the reader.
 * @returns The counted shares, ordered by Work Item and assignment ID.
 */
function listWorkloadContributorShares(
  estimates: readonly WorkloadEstimate[],
  assignments: readonly ResourceAssignment[],
  isMemberCounted: (memberId: string) => boolean,
  isProjectVisible: (projectId: string | undefined) => boolean,
): WorkloadContributorShare[] {
  const plannedMembers = new Set(assignments.flatMap((assignment) =>
    assignment.workItemId === undefined || assignment.status === 'canceled'
      ? []
      : [`${assignment.workItemId}\0${assignment.memberId}`]))
  return estimates.flatMap((estimate) => {
    const window = estimate.window
    if (!window || !isProjectVisible(estimate.projectId)) return []
    return (estimate.contributors ?? []).flatMap((contributor) =>
      !isMemberCounted(contributor.memberId) ||
        plannedMembers.has(`${estimate.workItemId}\0${contributor.memberId}`)
        ? []
        : [{
            workItemId: estimate.workItemId,
            assignmentId: contributor.assignmentId,
            memberId: contributor.memberId,
            ...(estimate.projectId ? { projectId: estimate.projectId } : {}),
            fromDate: window.fromDate,
            toDate: window.toDate,
            plannedEffortMinutes: contributor.plannedEffortMinutes,
          }])
  }).sort((left, right) =>
    left.workItemId.localeCompare(right.workItemId) || left.assignmentId.localeCompare(right.assignmentId))
}

/**
 * Expresses a contributor share as a read-only assignment for the workload calculation.
 *
 * The share's planned effort is both its allocation and its planned effort, so a member's
 * contributor work shows up against their capacity like a resource assignment does.
 *
 * @param share - Contributor share counted in the workload.
 * @param input - Snapshot scope.
 * @param generatedAt - Snapshot time used for the timestamps.
 * @returns An assignment that is never stored or returned.
 */
function toContributorWorkloadAssignment(
  share: WorkloadContributorShare,
  input: Pick<WorkloadSnapshotInput, 'workspaceId' | 'teamId'>,
  generatedAt: string,
): ResourceAssignment {
  return {
    id: `contributor:${share.workItemId}:${share.assignmentId}`,
    workspaceId: input.workspaceId,
    teamId: input.teamId,
    ...(share.projectId ? { projectId: share.projectId } : {}),
    workItemId: share.workItemId,
    memberId: share.memberId,
    skillIds: [],
    fromDate: share.fromDate,
    toDate: share.toDate,
    allocationMinutes: share.plannedEffortMinutes,
    plannedEffortMinutes: share.plannedEffortMinutes,
    confidential: false,
    status: 'confirmed',
    revision: 0,
    createdAt: generatedAt,
    updatedAt: generatedAt,
  }
}

/**
 * Adds each Team's contributor shares to its state as read-only assignments for Workspace-wide totals.
 *
 * Workspace-wide totals count every member's work in every Team, so every scheduled share counts,
 * whatever the reader may see, unless the member has a resource assignment for the same Work Item.
 * The added assignments only feed the totals and the aggregated breakdowns and are never stored.
 *
 * @param teamStates - Team states the totals are built from.
 * @param estimatesByTeamId - Canonical Work Item estimates of each Team.
 * @param workspaceId - Workspace that owns the states.
 * @param generatedAt - Snapshot time used for the timestamps.
 * @returns The Team states with the contributor shares added to their assignments.
 */
function withContributorReservations(
  teamStates: readonly TeamCapacityPlanningState[],
  estimatesByTeamId: ReadonlyMap<string, readonly WorkloadEstimate[]>,
  workspaceId: string,
  generatedAt: string,
): TeamCapacityPlanningState[] {
  return teamStates.map(({ teamId, state }) => {
    const shares = listWorkloadContributorShares(
      estimatesByTeamId.get(teamId) ?? [],
      state.assignments,
      () => true,
      () => true,
    )
    if (shares.length === 0) return { teamId, state }
    return {
      teamId,
      state: {
        ...state,
        assignments: [
          ...state.assignments,
          ...shares.map((share) => toContributorWorkloadAssignment(share, { workspaceId, teamId }, generatedAt)),
        ],
      },
    }
  })
}

/** Applies the member, Project, lifecycle, and confidential visibility rules to one assignment. */
function isAssignmentVisible(
  assignment: ResourceAssignment,
  input: WorkloadSnapshotInput,
  profileByMemberId: ReadonlyMap<string, WorkloadMemberProfile>,
  isProjectVisible: (projectId: string | undefined) => boolean,
): boolean {
  return assignment.status !== 'canceled' &&
    profileByMemberId.has(assignment.memberId) &&
    isProjectVisible(assignment.projectId) &&
    (!assignment.confidential || input.canViewConfidential || assignment.memberId === input.viewerMemberId)
}

/**
 * Builds the smallest time-entry window needed for the visible workload range.
 *
 * The window covers the visible resource assignments and the scheduled contributor shares,
 * so time logged before the displayed range still reduces their remaining effort.
 *
 * @param state - Stored capacity planning state.
 * @param input - Snapshot scope and visibility.
 * @param range - Displayed date range.
 * @param estimates - Canonical Work Item estimates with their contributor shares.
 * @returns The ISO time-entry query bounds.
 */
function getTimeEntryQueryRange(
  state: CapacityPlanningState,
  input: WorkloadSnapshotInput,
  range: { fromDate: string; toDate: string },
  estimates: readonly WorkloadEstimate[],
): { from: string; to: string } {
  const profiles = state.profiles.filter((profile) =>
    input.visibleMemberIds === undefined || input.visibleMemberIds.has(profile.memberId)
  )
  const profileByMemberId = new Map(profiles.map((profile) => [profile.memberId, profile]))
  const isProjectVisible = (projectId: string | undefined): boolean =>
    input.visibleProjectIds === undefined || projectId === undefined || input.visibleProjectIds.has(projectId)
  const relevantAssignments: Array<{ fromDate: string; toDate: string }> = [
    ...state.assignments.filter((assignment) =>
      assignment.workItemId !== undefined && isAssignmentVisible(assignment, input, profileByMemberId, isProjectVisible)
    ),
    ...listWorkloadContributorShares(estimates, state.assignments, (memberId) => profileByMemberId.has(memberId), isProjectVisible),
  ]
  const fromDate = relevantAssignments.reduce(
    (earliest, assignment) => assignment.fromDate < earliest ? assignment.fromDate : earliest,
    range.fromDate,
  )
  const toDate = relevantAssignments.reduce(
    (latest, assignment) => assignment.toDate > latest ? assignment.toDate : latest,
    range.toDate,
  )
  return {
    from: `${addCalendarDays(fromDate, -1)}T00:00:00.000Z`,
    to: `${addCalendarDays(toDate, 2)}T00:00:00.000Z`,
  }
}

/** Active assignments of one request, read for authorization of a cascading cancel. */
export interface ActiveRequestAssignments {
  /** Team plan revision the assignments were read at. */
  teamRevision: number
  /** Assignments of the request that are not canceled. */
  assignments: ResourceAssignment[]
}

/** Application service for availability, allocation, and workload planning. */
export class CapacityPlanningService {
  /** Durable capacity planning state. */
  private readonly repository: CapacityPlanningRepository
  /** Time and estimate read port. */
  private readonly dataSource: CapacityPlanningDataSource
  /** Timestamp provider. */
  private readonly now: () => Date
  /** Identifier provider. */
  private readonly createId: () => string
  /** Calendar time-off reader; no member has time off without it. */
  private readonly timeOff: MemberTimeOffReader | undefined

  /** Creates the capacity-planning application service. */
  constructor(
    repository: CapacityPlanningRepository,
    dataSource: CapacityPlanningDataSource,
    options?: { now?: () => Date; createId?: () => string; timeOff?: MemberTimeOffReader },
  ) {
    this.repository = repository
    this.dataSource = dataSource
    this.now = options?.now ?? (() => new Date())
    this.createId = options?.createId ?? (() => crypto.randomUUID())
    this.timeOff = options?.timeOff
  }

  /**
   * Reads the counted calendar time off unless the caller already passed it.
   *
   * @param workspaceId - Workspace identifier.
   * @param given - Time off the caller passed.
   * @returns Spans by member.
   */
  private async readMemberTimeOff(workspaceId: string, given: MemberTimeOffSpans | undefined): Promise<MemberTimeOffSpans> {
    if (given) return given
    return this.timeOff ? await this.timeOff.listSpans(workspaceId) : new Map()
  }

  /** Reads a capacity snapshot with member and confidential visibility already applied. */
  async getSnapshot(input: WorkloadSnapshotInput): Promise<WorkloadSnapshot> {
    const range = validateDateRange(input.fromDate, input.toDate)
    const [state, workspaceTeamStates, memberTimeOff] = await Promise.all([
      this.repository.getState(input.workspaceId, input.teamId),
      this.repository.listStates(input.workspaceId),
      this.readMemberTimeOff(input.workspaceId, input.memberTimeOff),
    ])
    const { entries, estimates } = await this.readWorkloadSources(state, input, range)
    const generatedAt = this.now().toISOString()
    const teamStates = replaceTeamState(
      filterActiveTeamStates(workspaceTeamStates, input.activeTeamIds),
      input.teamId,
      state,
    )
    // Another Team over the Work Item read limit must not fail this Team's view. Without its
    // shares the Workspace totals would be too low, so they are left out and marked as such.
    // Any other failure is not expected and fails the read.
    const teamEstimates = await this.readTeamEstimates(
      input.workspaceId,
      teamStates,
      { teamId: input.teamId, estimates },
    ).catch((error: unknown) => {
      if (isWorkloadEstimatesLimitExceeded(error)) return undefined
      throw error
    })
    return buildWorkloadSnapshot(
      state,
      entries,
      estimates,
      teamEstimates === undefined
        ? { ...input, memberTimeOff, workspaceTotalsUnavailable: true }
        : {
            ...input,
            memberTimeOff,
            workspaceTeamStates: withContributorReservations(teamStates, teamEstimates, input.workspaceId, generatedAt),
          },
      generatedAt,
    )
  }

  /**
   * Reads the Workspace-wide workload of the members the caller may see in the given Teams.
   *
   * @param input - Range, granularity, and the Teams the caller may view with their visibility.
   * @returns Members with Workspace-wide capacity, total allocation, and visible breakdowns.
   */
  async getWorkspaceSnapshot(input: WorkspaceWorkloadSnapshotInput): Promise<WorkspaceWorkloadSnapshot> {
    validateDateRange(input.fromDate, input.toDate)
    const [storedStates, memberTimeOff] = await Promise.all([
      this.repository.listStates(input.workspaceId),
      this.readMemberTimeOff(input.workspaceId, input.memberTimeOff),
    ])
    const teamStates = filterActiveTeamStates(storedStates, input.activeTeamIds)
    const generatedAt = this.now().toISOString()
    // A Team whose estimates cannot be read fails the read instead of leaving its shares out.
    return buildWorkspaceWorkloadSnapshot(
      withContributorReservations(
        teamStates,
        await this.readTeamEstimates(input.workspaceId, teamStates),
        input.workspaceId,
        generatedAt,
      ),
      { ...input, memberTimeOff },
      generatedAt,
    )
  }

  /**
   * Computes one member's working time for a week from their schedule and calendar time off.
   *
   * On each date the member works the least any of their Team profiles allows, as the
   * Workspace-wide totals count it. A member without a profile follows the Workspace calendar
   * with the default eight-hour days.
   *
   * @param input - Member, week start, and Workspace calendar.
   * @returns The week's scheduled minutes, time off, and available minutes by date.
   */
  async getAvailabilityOutlook(input: AvailabilityOutlookInput): Promise<Omit<AvailabilityOutlook, 'connections'>> {
    validateDate(input.weekStart, 'Week start')
    const weekEnd = addCalendarDays(input.weekStart, 6)
    const [storedStates, memberTimeOff] = await Promise.all([
      this.repository.listStates(input.workspaceId),
      this.readMemberTimeOff(input.workspaceId, undefined),
    ])
    const workspaceCalendar = input.workspaceCalendar ??
      createWorkspaceWorkItemCalendarPolicy(DEFAULT_WORKSPACE_CALENDAR_SETTINGS)
    const spans = memberTimeOff.get(input.memberId)
    const cache = createDateTimeFormatterCache()
    const storedProfiles = filterActiveTeamStates(storedStates, input.activeTeamIds).flatMap(({ state }) =>
      state.profiles.filter((profile) => profile.memberId === input.memberId))
    const profiles = (storedProfiles.length > 0 ? storedProfiles : [defaultProfile(input.workspaceId, input.memberId)])
      .map((profile) => resolveEffectiveProfile(profile, workspaceCalendar, spans, cache))
    const days = listCalendarDates(input.weekStart, weekEnd).map((date) => {
      const scheduledMinutes = Math.min(...profiles.map((profile) => calculateScheduledMinutes(profile, date)))
      const availableMinutes = Math.min(...profiles.map((profile) => calculateAvailableMinutes(profile, date)))
      return { date, scheduledMinutes, timeOffMinutes: scheduledMinutes - availableMinutes, availableMinutes }
    })
    return {
      weekStart: input.weekStart,
      weekEnd,
      scheduledMinutes: sum(days, (day) => day.scheduledMinutes),
      timeOffMinutes: sum(days, (day) => day.timeOffMinutes),
      availableMinutes: sum(days, (day) => day.availableMinutes),
      days,
    }
  }

  /** Saves or replaces one member's recurring schedule and holidays. */
  async saveMemberProfile(input: SaveWorkloadMemberProfileInput, options: CapacityPlanningMutationOptions = {}): Promise<WorkloadMemberProfile> {
    validateIdentifier(input.workspaceId, 'Workspace ID')
    validateIdentifier(input.teamId, 'Team ID')
    validateIdentifier(input.memberId, 'Member ID')
    validateIdentifier(input.actorMemberId, 'Actor member ID')
    validateTimeZone(input.timeZone)
    validateSchedule(input.schedule)
    const skills = normalizeStringList(input.skills, 'Skills', MAX_SKILLS)
    const holidays = normalizeHolidays(input.holidays)
    return await this.mutateState(input.workspaceId, input.teamId, input.expectedTeamRevision, (state, events) => {
      const current = state.profiles.find((profile) => profile.memberId === input.memberId)
      if ((current?.revision ?? 0) !== input.expectedRevision) {
        throw new CapacityPlanningError(409, 'WorkloadProfileRevisionConflict', 'The workload profile was changed by another request.')
      }
      const timestamp = this.now().toISOString()
      const profile: WorkloadMemberProfile = {
        schemaVersion: CAPACITY_PLANNING_SCHEMA_VERSION,
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        memberId: input.memberId,
        ...(input.displayName?.trim() ? { displayName: input.displayName.trim() } : {}),
        ...(input.role?.trim() ? { role: input.role.trim() } : {}),
        skills,
        // A client that leaves the field out, such as one from before inheritance, keeps the
        // profile's current calendar; a new profile then keeps its own.
        ...((input.calendarSource ?? current?.calendarSource) === 'workspace'
          ? { calendarSource: 'workspace' as const }
          : {}),
        timeZone: input.timeZone,
        schedule: clone(input.schedule),
        holidays,
        revision: input.expectedRevision + 1,
        updatedAt: timestamp,
      }
      replaceById(state.profiles, profile, 'memberId')
      events.push(createProfileAuditEvent(input, current, profile))
      return profile
    }, options)
  }

  /** Creates a resource request and records it in the audit log. */
  async createRequest(input: CreateResourceRequestInput, options: CapacityPlanningMutationOptions = {}): Promise<ResourceRequest> {
    validateRequestFields(input)
    requireWithinRetention(input.toDate, this.now())
    return await this.mutateState(input.workspaceId, input.teamId, input.expectedTeamRevision, (state, events) => {
      if (state.requests.length >= MAX_REQUESTS) {
        throw new CapacityPlanningError(413, 'CapacityPlanningLimitExceeded', 'The Team has reached its resource request limit.')
      }
      const timestamp = this.now().toISOString()
      const request: ResourceRequest = {
        id: this.createId(),
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        title: input.title.trim(),
        ...(input.role?.trim() ? { role: input.role.trim() } : {}),
        skillIds: normalizeStringList(input.skillIds, 'Request skills', MAX_SKILLS),
        fromDate: input.fromDate,
        toDate: input.toDate,
        requestedMinutes: input.requestedMinutes,
        confidential: input.confidential,
        status: 'open',
        revision: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
      }
      state.requests.push(request)
      events.push(createRequestAuditEvent(input, undefined, request))
      return request
    }, options)
  }

  /** Reads one Team resource request for transport-layer authorization. */
  async getRequest(workspaceId: string, teamId: string, requestId: string): Promise<ResourceRequest> {
    validateIdentifier(workspaceId, 'Workspace ID')
    validateIdentifier(teamId, 'Team ID')
    validateIdentifier(requestId, 'Request ID')
    const state = await this.repository.getState(workspaceId, teamId)
    return clone(requireRequest(state, requestId))
  }

  /**
   * Changes or cancels a resource request using optimistic concurrency.
   *
   * A request can be canceled only after every assignment that fills it is canceled, so a
   * canceled request never keeps reserving capacity. With `cancelAssignments` the remaining
   * assignments are canceled in the same write. Canceled requests are read-only.
   *
   * @param input - Changed request fields, an optional cancel status, and expected revisions.
   * @param access - Whether the actor may see confidential requests, where hidden requests are
   *   reported as missing, and which assignments the caller authorized for a cascading cancel.
   * @param options - Request audit context.
   * @returns The saved request.
   */
  async updateRequest(
    input: UpdateResourceRequestInput,
    access: {
      /** Whether the actor may read and change confidential requests. */
      canViewConfidential: boolean
      /**
       * Assignments whose Project and member the caller verified for this actor. A cascading
       * cancel is refused when any active assignment of the request is missing from it.
       */
      authorizedAssignmentIds?: ReadonlySet<string>
    },
    options: CapacityPlanningMutationOptions = {},
  ): Promise<ResourceRequest> {
    validateIdentifier(input.workspaceId, 'Workspace ID')
    validateIdentifier(input.teamId, 'Team ID')
    validateIdentifier(input.requestId, 'Request ID')
    return await this.mutateState(input.workspaceId, input.teamId, input.expectedTeamRevision, (state, events) => {
      const current = requireRequest(state, input.requestId)
      if (current.confidential && !access.canViewConfidential) {
        throw new CapacityPlanningError(404, 'ResourceRequestNotFound', 'The resource request was not found.')
      }
      if (current.revision !== input.expectedRevision) {
        throw new CapacityPlanningError(409, 'ResourceRequestRevisionConflict', 'The resource request was changed by another request.')
      }
      if (current.status === 'canceled') {
        throw new CapacityPlanningError(409, 'ResourceRequestCanceled', 'A canceled resource request cannot be changed.')
      }
      const title = input.title === undefined ? current.title : input.title.trim()
      if (!title) throw new CapacityPlanningError(400, 'InvalidResourceRequest', 'A resource request title is required.')
      const fromDate = input.fromDate ?? current.fromDate
      const toDate = input.toDate ?? current.toDate
      validateDateRange(fromDate, toDate)
      if (input.toDate !== undefined) requireWithinRetention(toDate, this.now())
      const requestedMinutes = input.requestedMinutes ?? current.requestedMinutes
      validateNonNegativeInteger(requestedMinutes, 'Requested minutes')
      const timestamp = this.now().toISOString()
      const activeAssignments = state.assignments.filter((assignment) =>
        assignment.requestId === current.id && assignment.status !== 'canceled'
      )
      if (input.status === 'canceled' && input.cancelAssignments === true) {
        if (!access.canViewConfidential && activeAssignments.some((assignment) => assignment.confidential)) {
          throw new CapacityPlanningError(
            409,
            'ResourceRequestHasActiveAssignments',
            'Some assignments that fill this resource request are confidential. Ask a manager who can see them to cancel it.',
          )
        }
        if (activeAssignments.some((assignment) => access.authorizedAssignmentIds?.has(assignment.id) !== true)) {
          throw new CapacityPlanningError(
            409,
            'ResourceRequestAssignmentsChanged',
            'The assignments that fill this resource request changed. Reload and try again.',
          )
        }
        if (activeAssignments.length > MAX_CASCADE_ASSIGNMENTS) {
          throw new CapacityPlanningError(
            413,
            'ResourceRequestCascadeTooLarge',
            `Cancel some assignments of this resource request first; at most ${MAX_CASCADE_ASSIGNMENTS} can be canceled with it.`,
          )
        }
        const canceledAssignments = activeAssignments.map((assignment): ResourceAssignment => ({
          ...assignment,
          status: 'canceled',
          revision: assignment.revision + 1,
          updatedAt: timestamp,
        }))
        activeAssignments.forEach((assignment, index) => {
          const canceled = canceledAssignments[index]
          if (!canceled) return
          replaceById(state.assignments, canceled, 'id')
          events.push(createAssignmentAuditEvent(input, assignment, canceled))
        })
      } else if (input.status === 'canceled' && activeAssignments.length > 0) {
        throw new CapacityPlanningError(
          409,
          'ResourceRequestHasActiveAssignments',
          'Cancel the assignments that fill this resource request before canceling it.',
        )
      }
      const role = input.role === undefined ? current.role : input.role.trim() || undefined
      const next: ResourceRequest = {
        ...current,
        title,
        skillIds: input.skillIds === undefined
          ? current.skillIds
          : normalizeStringList(input.skillIds, 'Request skills', MAX_SKILLS),
        fromDate,
        toDate,
        requestedMinutes,
        confidential: input.confidential ?? current.confidential,
        ...(input.status === 'canceled' ? { status: 'canceled' } : {}),
        revision: current.revision + 1,
        updatedAt: timestamp,
      }
      if (role) next.role = role
      else delete next.role
      replaceById(state.requests, next, 'id')
      refreshRequestStatuses(state, timestamp)
      const saved = clone(requireRequest(state, next.id))
      events.push(createRequestAuditEvent(input, current, saved))
      return saved
    }, options)
  }

  /** Creates an assignment for a profile, optionally fulfills a request, and notifies the member. */
  async createAssignment(input: CreateResourceAssignmentInput, options: CapacityPlanningMutationOptions = {}): Promise<ResourceAssignment> {
    validateAssignmentFields(input)
    requireWithinRetention(input.toDate, this.now())
    return await this.mutateState(input.workspaceId, input.teamId, input.expectedTeamRevision, (state, events) => {
      if (state.assignments.length >= MAX_ASSIGNMENTS) {
        throw new CapacityPlanningError(413, 'CapacityPlanningLimitExceeded', 'The Team has reached its resource assignment limit.')
      }
      requireProfile(state, input.memberId)
      const request = input.requestId ? requireRequest(state, input.requestId) : undefined
      if (request?.status === 'canceled' && input.status !== 'canceled') {
        throw new CapacityPlanningError(409, 'ResourceRequestCanceled', 'A canceled resource request cannot receive assignments.')
      }
      if (request?.projectId && input.projectId && request.projectId !== input.projectId) {
        throw new CapacityPlanningError(400, 'InvalidResourceAssignment', 'The assignment Project must match its resource request.')
      }
      const projectId = input.projectId ?? request?.projectId
      const timestamp = this.now().toISOString()
      const assignment: ResourceAssignment = {
        id: this.createId(),
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(input.workItemId ? { workItemId: input.workItemId } : {}),
        ...(input.cycleId ? { cycleId: input.cycleId } : {}),
        ...(input.recurringWorkId ? { recurringWorkId: input.recurringWorkId } : {}),
        memberId: input.memberId,
        ...(input.role?.trim() ? { role: input.role.trim() } : {}),
        skillIds: normalizeStringList(input.skillIds, 'Assignment skills', MAX_SKILLS),
        fromDate: input.fromDate,
        toDate: input.toDate,
        allocationMinutes: input.allocationMinutes,
        plannedEffortMinutes: input.plannedEffortMinutes,
        confidential: input.confidential,
        status: input.status,
        revision: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
      }
      state.assignments.push(assignment)
      refreshRequestStatuses(state, timestamp)
      events.push(createAssignmentAuditEvent(input, undefined, assignment))
      return assignment
    }, options)
  }

  /**
   * Lists the active assignments that fill a request, for transport-layer authorization of a
   * cascading cancel.
   *
   * @param workspaceId - Workspace identifier.
   * @param teamId - Team identifier.
   * @param requestId - Request identifier.
   * @returns Assignments of the request that are not canceled, with the Team revision they were
   * read at so the caller can tie its checks to the revision the cascade commits against.
   */
  async listActiveRequestAssignments(workspaceId: string, teamId: string, requestId: string): Promise<ActiveRequestAssignments> {
    validateIdentifier(workspaceId, 'Workspace ID')
    validateIdentifier(teamId, 'Team ID')
    validateIdentifier(requestId, 'Request ID')
    const state = await this.repository.getState(workspaceId, teamId)
    return {
      teamRevision: state.revision,
      assignments: clone(state.assignments.filter((assignment) => assignment.requestId === requestId && assignment.status !== 'canceled')),
    }
  }

  /** Reads one Team assignment for transport-layer authorization. */
  async getAssignment(workspaceId: string, teamId: string, assignmentId: string): Promise<ResourceAssignment> {
    validateIdentifier(workspaceId, 'Workspace ID')
    validateIdentifier(teamId, 'Team ID')
    validateIdentifier(assignmentId, 'Assignment ID')
    const state = await this.repository.getState(workspaceId, teamId)
    const assignment = state.assignments.find((candidate) => candidate.id === assignmentId)
    if (!assignment) throw new CapacityPlanningError(404, 'ResourceAssignmentNotFound', 'The resource assignment was not found.')
    return clone(assignment)
  }

  /** Moves, reassigns, resizes, confirms, or cancels an assignment using optimistic concurrency. */
  async updateAssignment(input: UpdateResourceAssignmentInput, options: CapacityPlanningMutationOptions = {}): Promise<ResourceAssignment> {
    return await this.mutateState(input.workspaceId, input.teamId, input.expectedTeamRevision, (state, events) => {
      const current = state.assignments.find((assignment) => assignment.id === input.assignmentId)
      if (!current) throw new CapacityPlanningError(404, 'ResourceAssignmentNotFound', 'The resource assignment was not found.')
      if (current.revision !== input.expectedRevision) {
        throw new CapacityPlanningError(409, 'ResourceAssignmentRevisionConflict', 'The resource assignment was changed by another request.')
      }
      const status = input.status ?? current.status
      if (
        current.requestId &&
        status !== 'canceled' &&
        state.requests.some((request) => request.id === current.requestId && request.status === 'canceled')
      ) {
        throw new CapacityPlanningError(409, 'ResourceRequestCanceled', 'An assignment for a canceled resource request cannot be reactivated.')
      }
      const memberId = input.memberId ?? current.memberId
      requireProfile(state, memberId)
      const fromDate = input.fromDate ?? current.fromDate
      const toDate = input.toDate ?? current.toDate
      validateDateRange(fromDate, toDate)
      if (input.toDate !== undefined) requireWithinRetention(toDate, this.now())
      const allocationMinutes = input.allocationMinutes ?? current.allocationMinutes
      const plannedEffortMinutes = input.plannedEffortMinutes ?? current.plannedEffortMinutes
      validateNonNegativeInteger(allocationMinutes, 'Allocation minutes')
      validateNonNegativeInteger(plannedEffortMinutes, 'Planned effort minutes')
      const timestamp = this.now().toISOString()
      const next: ResourceAssignment = {
        ...current,
        memberId,
        fromDate,
        toDate,
        allocationMinutes,
        plannedEffortMinutes,
        ...(input.status ? { status: input.status } : {}),
        revision: current.revision + 1,
        updatedAt: timestamp,
      }
      replaceById(state.assignments, next, 'id')
      refreshRequestStatuses(state, timestamp)
      events.push(createAssignmentAuditEvent(input, current, next))
      return next
    }, options)
  }

  /** Calculates a proposed reschedule or reassignment without persisting it. */
  async whatIf(input: WorkloadWhatIfInput): Promise<WorkloadSnapshot> {
    validateAssignmentFields({
      ...input,
      requestId: undefined,
      skillIds: [],
      status: 'tentative',
      expectedTeamRevision: 0,
      actorMemberId: input.viewerMemberId ?? input.memberId,
    })
    const range = validateDateRange(input.fromDate, input.toDate)
    const state = await this.repository.getState(input.workspaceId, input.teamId)
    if (input.visibleMemberIds && !input.visibleMemberIds.has(input.memberId)) {
      throw new CapacityPlanningError(404, 'ResourceAssignmentNotFound', 'The resource assignment was not found.')
    }
    const profile = requireProfile(state, input.memberId)
    const current = input.assignmentId
      ? state.assignments.find((assignment) => assignment.id === input.assignmentId)
      : undefined
    if (input.assignmentId && !current) {
      throw new CapacityPlanningError(404, 'ResourceAssignmentNotFound', 'The resource assignment was not found.')
    }
    if (current) {
      const visibleProfiles = new Map(
        state.profiles
          .filter((candidate) => input.visibleMemberIds === undefined || input.visibleMemberIds.has(candidate.memberId))
          .map((candidate) => [candidate.memberId, candidate]),
      )
      const isProjectVisible = (projectId: string | undefined): boolean =>
        input.visibleProjectIds === undefined || projectId === undefined || input.visibleProjectIds.has(projectId)
      if (!isAssignmentVisible(current, input, visibleProfiles, isProjectVisible)) {
        throw new CapacityPlanningError(404, 'ResourceAssignmentNotFound', 'The resource assignment was not found.')
      }
    }
    const preview: ResourceAssignment = current
      ? {
          ...current,
          memberId: input.memberId,
          fromDate: input.assignmentFromDate,
          toDate: input.assignmentToDate,
          allocationMinutes: input.allocationMinutes,
          plannedEffortMinutes: input.plannedEffortMinutes,
        }
      : {
          id: 'what-if',
          workspaceId: input.workspaceId,
          teamId: input.teamId,
          memberId: profile.memberId,
          skillIds: [],
          fromDate: input.assignmentFromDate,
          toDate: input.assignmentToDate,
          allocationMinutes: input.allocationMinutes,
          plannedEffortMinutes: input.plannedEffortMinutes,
          confidential: false,
          status: 'tentative',
          revision: 1,
          createdAt: this.now().toISOString(),
          updatedAt: this.now().toISOString(),
        }
    if (current) replaceById(state.assignments, preview, 'id')
    else state.assignments.push(preview)
    const [{ entries, estimates }, memberTimeOff] = await Promise.all([
      this.readWorkloadSources(state, input, range),
      this.readMemberTimeOff(input.workspaceId, input.memberTimeOff),
    ])
    return buildWorkloadSnapshot(state, entries, estimates, { ...input, memberTimeOff }, this.now().toISOString())
  }

  /**
   * Reads the estimates and the time entries a workload snapshot needs.
   *
   * Estimates are read first because their contributor shares widen the time-entry window.
   *
   * @param state - Capacity planning state the snapshot is built from.
   * @param input - Snapshot scope and visibility.
   * @param range - Displayed date range.
   * @returns The time entries and estimates.
   */
  private async readWorkloadSources(
    state: CapacityPlanningState,
    input: WorkloadSnapshotInput,
    range: { fromDate: string; toDate: string },
  ): Promise<{ entries: Awaited<ReturnType<CapacityPlanningDataSource['listTimeEntries']>>, estimates: WorkloadEstimate[] }> {
    const estimates = await this.dataSource.listEstimates(input.workspaceId, input.teamId)
    const timeEntryRange = getTimeEntryQueryRange(state, input, range, estimates)
    const entries = await this.dataSource.listTimeEntries({
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      from: timeEntryRange.from,
      to: timeEntryRange.to,
    })
    return { entries, estimates }
  }

  /**
   * Reads the canonical Work Item estimates of every Team whose contributor shares count in
   * Workspace-wide totals.
   *
   * @param workspaceId - Workspace that owns the Teams.
   * @param teamStates - Teams to read.
   * @param known - Estimates already read for one Team, reused instead of read again.
   * @returns The estimates of each Team.
   */
  private async readTeamEstimates(
    workspaceId: string,
    teamStates: readonly TeamCapacityPlanningState[],
    known?: { teamId: string; estimates: readonly WorkloadEstimate[] },
  ): Promise<Map<string, readonly WorkloadEstimate[]>> {
    const results = await Promise.allSettled(teamStates.map(({ teamId }) =>
      known?.teamId === teamId ? known.estimates : this.dataSource.listEstimates(workspaceId, teamId)))
    // Every read settles first, so an unexpected failure is reported even when another Team is
    // only over the read limit.
    // The settled results are searched rather than their reasons, so a rejection whose reason is
    // undefined is still told apart from finding none.
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    const unexpected = failures.find((failure) => !isWorkloadEstimatesLimitExceeded(failure.reason))
    if (unexpected) throw unexpected.reason
    const [limitExceeded] = failures
    if (limitExceeded) throw limitExceeded.reason
    return new Map(teamStates.map(({ teamId }, index) => {
      const result = results[index]
      return [teamId, result?.status === 'fulfilled' ? result.value : []]
    }))
  }

  /**
   * Applies one state mutation with a Team-wide optimistic concurrency check.
   *
   * Before saving, rows that ended long ago or were closed a while ago are pruned so the single
   * Team record stays small. Audit events pushed by the mutation are saved in the same write.
   *
   * @param workspaceId - Workspace identifier.
   * @param teamId - Team identifier.
   * @param expectedRevision - Team revision the caller read.
   * @param mutate - Changes the state and pushes audit events.
   * @param options - Request audit context.
   * @returns The mutation result.
   */
  private async mutateState<T>(
    workspaceId: string,
    teamId: string,
    expectedRevision: number,
    mutate: (state: CapacityPlanningState, events: MutationAuditEventInput[]) => T,
    options: CapacityPlanningMutationOptions = {},
  ): Promise<T> {
    const current = await this.repository.getState(workspaceId, teamId)
    if (current.revision !== expectedRevision) {
      throw new CapacityPlanningError(409, 'CapacityPlanningRevisionConflict', 'The workload plan was changed by another request.')
    }
    const next = clone(current)
    const now = this.now()
    const today = now.toISOString().slice(0, 10)
    // Prune first so the mutation, its result, and its audit events see the request fulfillment
    // that is saved: pruning can drop an old assignment of a kept request. Readers never saw the
    // pruned rows' effect as a change, so the derived status moves without a new request revision
    // and the revision the caller read still matches.
    pruneCapacityPlanningState(next, today)
    refreshRequestStatuses(next, now.toISOString(), { bumpRevision: false })
    const events: MutationAuditEventInput[] = []
    const result = mutate(next, events)
    if (events.length > MAX_AUDIT_EVENTS_PER_WRITE) {
      throw new CapacityPlanningError(413, 'CapacityPlanningLimitExceeded', 'This workload change touches too many rows to save at once.')
    }
    // Rows the mutation itself closed or moved may already be past retention. Canceled rows no
    // longer count toward fulfillment, so this normally leaves request statuses unchanged; the
    // stored state stays consistent even when it does not.
    pruneCapacityPlanningState(next, today)
    refreshRequestStatuses(next, now.toISOString(), { bumpRevision: false })
    next.revision = current.revision + 1
    next.updatedAt = now.toISOString()
    if (new TextEncoder().encode(JSON.stringify(next)).byteLength > MAX_STATE_BYTES) {
      throw new CapacityPlanningError(413, 'CapacityPlanningLimitExceeded', 'The Team workload plan is too large to save.')
    }
    await this.repository.saveState(
      workspaceId,
      teamId,
      next,
      current.revision,
      options.auditContext && events.length > 0 ? { context: options.auditContext, events } : undefined,
    )
    return result
  }
}

/** In-memory repository used by server tests and local development. */
export class InMemoryCapacityPlanningRepository implements CapacityPlanningRepository {
  /** Stored Team states. */
  private readonly states = new Map<string, CapacityPlanningState>()
  /** Audit batches saved with each state, oldest first, for tests. */
  readonly auditLog: CapacityPlanningAudit[] = []

  /** Reads an isolated clone of the Team state. */
  async getState(workspaceId: string, teamId: string): Promise<CapacityPlanningState> {
    return clone(this.states.get(stateKey(workspaceId, teamId)) ?? emptyState())
  }

  /** Reads isolated clones of every Team state in the Workspace. */
  async listStates(workspaceId: string): Promise<TeamCapacityPlanningState[]> {
    const prefix = stateKey(workspaceId, '')
    return [...this.states.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, state]) => ({ teamId: key.slice(prefix.length), state: clone(state) }))
  }

  /** Saves a Team state after checking the expected revision. */
  async saveState(
    workspaceId: string,
    teamId: string,
    state: CapacityPlanningState,
    expectedRevision: number,
    audit?: CapacityPlanningAudit,
  ): Promise<void> {
    const key = stateKey(workspaceId, teamId)
    const current = this.states.get(key)
    if ((current?.revision ?? 0) !== expectedRevision) {
      throw new CapacityPlanningError(409, 'CapacityPlanningRevisionConflict', 'The workload plan was changed by another request.')
    }
    this.states.set(key, clone(state))
    if (audit) this.auditLog.push(clone(audit))
  }
}

/** DynamoDB repository for durable capacity planning state. */
export class DynamoDbCapacityPlanningRepository implements CapacityPlanningRepository {
  /** DynamoDB table name. */
  private readonly tableName: string
  /** Configured DocumentClient. */
  private readonly documentClient: DynamoDBDocumentClient
  /** Audit event table written with each state change, when audit is configured. */
  private readonly auditTableName: string | undefined

  /**
   * Creates a DynamoDB-backed capacity planning repository.
   *
   * @param tableName - Capacity planning table.
   * @param documentClient - Configured DocumentClient.
   * @param auditTableName - Audit event table written in the same transaction, when configured.
   */
  constructor(tableName: string, documentClient: DynamoDBDocumentClient, auditTableName?: string) {
    this.tableName = validateIdentifier(tableName, 'Capacity planning table name')
    this.documentClient = documentClient
    this.auditTableName = auditTableName
  }

  /** Reads a Team state from the shared Workspace partition. */
  async getState(workspaceId: string, teamId: string): Promise<CapacityPlanningState> {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: { workspaceId, recordKey: stateRecordKey(teamId) },
      ConsistentRead: true,
    }))
    if (!response.Item) return emptyState()
    return readState(response.Item, workspaceId, teamId)
  }

  /** Reads every Team state of the Workspace partition, following pagination. */
  async listStates(workspaceId: string): Promise<TeamCapacityPlanningState[]> {
    const states: TeamCapacityPlanningState[] = []
    let exclusiveStartKey: Record<string, unknown> | undefined
    do {
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'workspaceId = :workspaceId AND begins_with(recordKey, :prefix)',
        ExpressionAttributeValues: { ':workspaceId': workspaceId, ':prefix': TEAM_RECORD_PREFIX },
        ConsistentRead: true,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))
      for (const item of response.Items ?? []) {
        const recordKey = item.recordKey
        if (typeof recordKey !== 'string' || !recordKey.startsWith(TEAM_RECORD_PREFIX)) continue
        const teamId = recordKey.slice(TEAM_RECORD_PREFIX.length)
        states.push({ teamId, state: readState(item, workspaceId, teamId) })
      }
      exclusiveStartKey = response.LastEvaluatedKey
    } while (exclusiveStartKey)
    return states
  }

  /** Writes a Team state using a revision condition, with its audit events in one transaction. */
  async saveState(
    workspaceId: string,
    teamId: string,
    state: CapacityPlanningState,
    expectedRevision: number,
    audit?: CapacityPlanningAudit,
  ): Promise<void> {
    const put = {
      TableName: this.tableName,
      Item: {
        workspaceId,
        recordKey: stateRecordKey(teamId),
        ...state,
      },
      ...(expectedRevision === 0
        ? { ConditionExpression: 'attribute_not_exists(recordKey)' }
        : {
            ConditionExpression: 'revision = :expectedRevision',
            ExpressionAttributeValues: { ':expectedRevision': expectedRevision },
          }),
    }
    const auditTableName = this.auditTableName
    const auditPuts = audit && auditTableName
      ? audit.events.flatMap((event, sequence) =>
          createMutationAuditEventPut(auditTableName, audit.context, { ...event, sequence }) ?? [])
      : []
    try {
      if (auditPuts.length === 0) {
        await this.documentClient.send(new PutCommand(put))
        return
      }
      await this.documentClient.send(new TransactWriteCommand({
        TransactItems: [{ Put: put }, ...auditPuts],
      }))
    } catch (error) {
      if (isConditionalFailure(error) || isStateConditionCanceled(error)) {
        throw new CapacityPlanningError(409, 'CapacityPlanningRevisionConflict', 'The workload plan was changed by another request.')
      }
      if (isAuditConditionCanceled(error)) {
        throw new CapacityPlanningError(409, 'CapacityPlanningDuplicateRequest', 'This workload change was already recorded. Reload and try again.')
      }
      throw error
    }
  }
}

/**
 * Applies the Workspace calendar to a profile that inherits it.
 *
 * The result uses the Workspace time zone, keeps a weekday only when both the Workspace and the
 * member work on it, and adds every Workspace day off to the member's personal days off. A
 * profile with its own calendar comes back as a shallow copy with the same values. Either way the
 * result is a new object for each snapshot, so the holiday lookup cached on it never outlives the
 * snapshot or reflects holidays from an earlier one.
 *
 * @param profile - Stored profile.
 * @param workspaceCalendar - Workspace time zone, working weekdays, and days off.
 * @returns The profile the availability rules are applied to.
 */
function resolveEffectiveProfile(
  profile: WorkloadMemberProfile,
  workspaceCalendar: WorkItemScheduleCalendarPolicy,
  timeOffSpans: readonly CalendarTimeOffSpan[] = [],
  formatters: DateTimeFormatterCache = createDateTimeFormatterCache(),
): EffectiveProfile {
  if (profile.calendarSource !== 'workspace') return { ...profile, timeOffSpans, formatters }
  const workingWeekdays = new Set<string>(workspaceCalendar.workingWeekdays)
  const schedule = clone(profile.schedule)
  for (const weekday of WORKING_SCHEDULE_WEEKDAYS) {
    if (!workingWeekdays.has(weekday)) schedule[weekday] = { enabled: false, minutes: 0 }
  }
  const holidays = new Map(profile.holidays.map((holiday) => [holiday.date, holiday]))
  for (const date of workspaceCalendar.holidays) {
    if (!holidays.has(date)) holidays.set(date, { date })
  }
  return {
    ...profile,
    timeZone: workspaceCalendar.timeZone,
    schedule,
    holidays: [...holidays.values()],
    timeOffSpans,
    formatters,
  }
}

/** A profile with the Workspace calendar applied and the member's calendar time off attached. */
type EffectiveProfile = WorkloadMemberProfile & {
  /** Counted calendar time off of the member. */
  readonly timeOffSpans: readonly CalendarTimeOffSpan[]
  /** Formatter cache of the snapshot, used to find local-midnight instants. */
  readonly formatters: DateTimeFormatterCache
}

/**
 * Builds the profile of a member no Team has a profile for: eight hours on every day, which the
 * Workspace calendar then narrows to its working weekdays, so a Sunday-to-Thursday Workspace works
 * Sundays.
 *
 * @param workspaceId - Workspace identifier.
 * @param memberId - Member identifier.
 * @returns A profile that inherits the Workspace calendar.
 */
function defaultProfile(workspaceId: string, memberId: string): WorkloadMemberProfile {
  return {
    schemaVersion: CAPACITY_PLANNING_SCHEMA_VERSION,
    workspaceId,
    teamId: '',
    memberId,
    skills: [],
    calendarSource: 'workspace',
    timeZone: DEFAULT_WORKSPACE_CALENDAR_SETTINGS.timeZone,
    schedule: {
      monday: { enabled: true, minutes: 480 },
      tuesday: { enabled: true, minutes: 480 },
      wednesday: { enabled: true, minutes: 480 },
      thursday: { enabled: true, minutes: 480 },
      friday: { enabled: true, minutes: 480 },
      saturday: { enabled: true, minutes: 480 },
      sunday: { enabled: true, minutes: 480 },
    },
    holidays: [],
    revision: 0,
    updatedAt: '',
  }
}

/** Weekday keys of a working schedule, Monday first. */
const WORKING_SCHEDULE_WEEKDAYS: readonly (keyof WorkingSchedule)[] = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
]

/**
 * Calculates one member's daily and aggregated workload rows.
 *
 * @param profile - Profile the availability rules are applied to.
 * @param stored - Stored profile whose own calendar fields the summary returns for editing.
 */
function calculateMemberSummary(
  profile: EffectiveProfile,
  stored: WorkloadMemberProfile,
  assignments: readonly ResourceAssignment[],
  actual: { byDate: ReadonlyMap<string, number>; byWorkItemId: ReadonlyMap<string, number> },
  fromDate: string,
  toDate: string,
  granularity: CapacityPlanningGranularity,
  remainingEffortByAssignmentId: ReadonlyMap<string, number>,
  weekStartDay: WorkspaceWeekStartDay,
): WorkloadMemberSummary {
  const dates = listCalendarDates(fromDate, toDate)
  const daily = new Map<string, DailyWorkload>()
  const timeOff: WorkloadTimeOffDay[] = []
  for (const date of dates) {
    const capacityMinutes = calculateAvailableMinutes(profile, date)
    const timeOffMinutes = calculateScheduledMinutes(profile, date) - capacityMinutes
    if (timeOffMinutes > 0) timeOff.push({ date, minutes: timeOffMinutes })
    daily.set(date, {
      capacityMinutes,
      allocatedMinutes: 0,
      tentativeAllocatedMinutes: 0,
      plannedEffortMinutes: 0,
      actualMinutes: actual.byDate.get(date) ?? 0,
      remainingEffortMinutes: 0,
    })
  }
  const tentativeMinutesByAssignment = new Map<string, Map<string, number>>()
  for (const assignment of assignments) {
    const assignmentDates = listCalendarDates(assignment.fromDate, assignment.toDate)
    if (!assignmentDates.some((date) => daily.has(date))) continue
    const distributionDates = chooseDistributionDates(profile, assignmentDates)
    distributeMinutes(daily, distributionDates, assignment.allocationMinutes, 'allocatedMinutes')
    if (assignment.status === 'tentative') {
      distributeMinutes(daily, distributionDates, assignment.allocationMinutes, 'tentativeAllocatedMinutes')
      tentativeMinutesByAssignment.set(
        assignment.id,
        distributeMinutesOverDates(distributionDates, assignment.allocationMinutes, daily),
      )
    }
    distributeMinutes(daily, distributionDates, assignment.plannedEffortMinutes, 'plannedEffortMinutes')
    const remaining = assignment.workItemId
      ? remainingEffortByAssignmentId.get(assignment.id) ?? 0
      : assignment.plannedEffortMinutes
    distributeMinutes(daily, distributionDates, remaining, 'remainingEffortMinutes')
  }
  const cells = aggregateCells(daily, granularity, weekStartDay)
  const cellIndexByFromDate = new Map(cells.map((cell, index) => [cell.fromDate, index]))
  const tentativeAssignmentCells = Object.fromEntries([...tentativeMinutesByAssignment].map(([id, byDate]) => {
    const minutes = cells.map(() => 0)
    for (const [date, value] of byDate) {
      const index = cellIndexByFromDate.get(bucketFor(date, granularity, weekStartDay).fromDate)
      if (index !== undefined) minutes[index] = (minutes[index] ?? 0) + value
    }
    return [id, minutes]
  }))
  return {
    memberId: profile.memberId,
    ...(profile.displayName ? { displayName: profile.displayName } : {}),
    ...(profile.role ? { role: profile.role } : {}),
    skills: [...profile.skills],
    calendarSource: stored.calendarSource ?? 'custom',
    timeZone: stored.timeZone,
    effectiveTimeZone: profile.timeZone,
    schedule: clone(stored.schedule),
    holidays: stored.holidays.map(({ date, label }) => ({ date, ...(label ? { label } : {}) })),
    profileRevision: profile.revision,
    timeOff,
    cells,
    tentativeAssignmentCells,
    absences: listAbsences(profile, dates, timeOff),
    capacityMinutes: sum(cells, (cell) => cell.capacityMinutes),
    allocatedMinutes: sum(cells, (cell) => cell.allocatedMinutes),
    plannedEffortMinutes: sum(cells, (cell) => cell.plannedEffortMinutes),
    actualMinutes: sum(cells, (cell) => cell.actualMinutes),
    remainingEffortMinutes: sum(cells, (cell) => cell.remainingEffortMinutes),
    overloaded: cells.some((cell) => cell.status === 'over'),
  }
}

/**
 * Joins a member's calendar time off into absences on the effective calendar. Days without working time,
 * such as weekends and holidays, neither add minutes nor split an absence; a working day at work does.
 *
 * @param profile - Effective profile of the snapshot.
 * @param dates - Snapshot dates in order.
 * @param timeOff - Time off on working days of the snapshot, in date order.
 * @returns Absences in date order.
 */
function listAbsences(
  profile: WorkloadMemberProfile,
  dates: readonly string[],
  timeOff: readonly WorkloadTimeOffDay[],
): WorkloadAbsence[] {
  const minutesByDate = new Map(timeOff.map((day) => [day.date, day.minutes]))
  const absences: WorkloadAbsence[] = []
  let current: WorkloadAbsence | undefined
  for (const date of dates) {
    if (calculateScheduledMinutes(profile, date) === 0) continue
    const minutes = minutesByDate.get(date) ?? 0
    if (minutes <= 0) {
      current = undefined
      continue
    }
    if (!current) {
      current = { fromDate: date, toDate: date, minutes: 0, days: [] }
      absences.push(current)
    }
    current.toDate = date
    current.minutes += minutes
    current.days.push({ date, minutes })
  }
  return absences
}

/** Converts daily metrics into the requested day, week, or month buckets. */
function aggregateCells(
  daily: ReadonlyMap<string, DailyWorkload>,
  granularity: CapacityPlanningGranularity,
  weekStartDay: WorkspaceWeekStartDay,
): WorkloadCell[] {
  const groups = new Map<string, { fromDate: string; toDate: string; value: DailyWorkload }>()
  for (const [date, value] of daily) {
    const bucket = bucketFor(date, granularity, weekStartDay)
    const current = groups.get(bucket.fromDate)
    if (!current) {
      groups.set(bucket.fromDate, { fromDate: bucket.fromDate, toDate: bucket.toDate, value: { ...value } })
      continue
    }
    current.toDate = bucket.toDate
    current.value.capacityMinutes += value.capacityMinutes
    current.value.allocatedMinutes += value.allocatedMinutes
    current.value.tentativeAllocatedMinutes += value.tentativeAllocatedMinutes
    current.value.plannedEffortMinutes += value.plannedEffortMinutes
    current.value.actualMinutes += value.actualMinutes
    current.value.remainingEffortMinutes += value.remainingEffortMinutes
  }
  return [...groups.values()].sort((left, right) => left.fromDate.localeCompare(right.fromDate)).map((group) => {
    const varianceMinutes = group.value.capacityMinutes - group.value.allocatedMinutes
    const status = calculateCellStatus(group.value.capacityMinutes, group.value.allocatedMinutes)
    return {
      fromDate: group.fromDate,
      toDate: group.toDate,
      label: group.fromDate,
      capacityMinutes: group.value.capacityMinutes,
      allocatedMinutes: group.value.allocatedMinutes,
      tentativeAllocatedMinutes: group.value.tentativeAllocatedMinutes,
      plannedEffortMinutes: group.value.plannedEffortMinutes,
      actualMinutes: group.value.actualMinutes,
      remainingEffortMinutes: group.value.remainingEffortMinutes,
      utilizationPercent: calculateUtilizationPercent(group.value.capacityMinutes, group.value.allocatedMinutes),
      varianceMinutes,
      status,
    }
  })
}

/**
 * Classifies a bucket by comparing allocation with capacity.
 *
 * @param capacityMinutes - Available minutes in the bucket.
 * @param allocatedMinutes - Reserved minutes in the bucket.
 * @returns `unavailable` with no capacity and no demand, otherwise under, balanced, or over.
 */
function calculateCellStatus(capacityMinutes: number, allocatedMinutes: number): WorkloadCellStatus {
  if (capacityMinutes === 0) return allocatedMinutes > 0 ? 'over' : 'unavailable'
  const varianceMinutes = capacityMinutes - allocatedMinutes
  return varianceMinutes < 0 ? 'over' : varianceMinutes === 0 ? 'balanced' : 'under'
}

/**
 * Expresses allocation as a share of capacity.
 *
 * @param capacityMinutes - Available minutes in the bucket.
 * @param allocatedMinutes - Reserved minutes in the bucket.
 * @returns The rounded percentage; 100 when demand meets no capacity.
 */
function calculateUtilizationPercent(capacityMinutes: number, allocatedMinutes: number): number {
  if (capacityMinutes === 0) return allocatedMinutes > 0 ? 100 : 0
  return Math.round((allocatedMinutes / capacityMinutes) * 100)
}

/** Daily minutes one active assignment reserves for a member, inside the selected range. */
type WorkspaceAssignmentLoad = {
  /** Team that owns the assignment. */
  teamId: string
  /** Stored assignment. */
  assignment: ResourceAssignment
  /** Reserved minutes per selected local date. */
  minutesByDate: Map<string, number>
}

/** A member's Workspace-wide daily capacity and every Team's daily allocation. */
type MemberWorkspaceDaily = {
  /** Display name from the first Team profile that has one. */
  displayName?: string
  /** Role from the first Team profile that has one. */
  role?: string
  /** Smallest capacity of the member's Team profiles on each selected date. */
  capacityByDate: Map<string, number>
  /** Active assignments overlapping the range, with their daily minutes. */
  loads: WorkspaceAssignmentLoad[]
}

/**
 * Keeps the records of Teams that are not archived.
 *
 * An archived Team keeps its capacity record, but its profiles and allocations must no longer
 * lower or add to its former members' Workspace-wide numbers.
 *
 * @param teamStates - Every stored Team state of the Workspace.
 * @param activeTeamIds - Teams that are not archived, or undefined to keep every record.
 * @returns The records of active Teams, with an empty state for an active Team that has none.
 */
function filterActiveTeamStates(
  teamStates: readonly TeamCapacityPlanningState[],
  activeTeamIds: ReadonlySet<string> | undefined,
): TeamCapacityPlanningState[] {
  if (!activeTeamIds) return [...teamStates]
  const active = teamStates.filter((teamState) => activeTeamIds.has(teamState.teamId))
  // A Team that never saved capacity planning state can still hold contributor shares of members
  // profiled elsewhere, so it is read with an empty state instead of being skipped.
  const stored = new Set(active.map((teamState) => teamState.teamId))
  for (const teamId of activeTeamIds) {
    if (!stored.has(teamId)) active.push({ teamId, state: emptyState() })
  }
  return active
}

/**
 * Computes one member's Workspace-wide daily capacity and allocation from every Team state.
 *
 * Capacity on a date is the smallest capacity any of the member's Team profiles gives, so time off
 * or a day off saved in one Team lowers the member's capacity everywhere. Each assignment is spread
 * the way its own Team's view spreads it: over the dates its Team profile makes available, or the
 * member's first profile when that Team has none.
 *
 * @param memberId - Member to compute.
 * @param teamStates - Every Team state of the Workspace.
 * @param workspaceCalendar - Workspace calendar applied to inheriting profiles.
 * @param dates - Selected local dates, in order.
 * @param metadataTeamIds - Teams whose profiles may supply the display name and role, in order;
 *   profiles of other Teams still count for capacity but never show their own labels.
 * @returns The daily values, or `undefined` when no Team has a profile for the member.
 */
function buildMemberWorkspaceDaily(
  memberId: string,
  teamStates: readonly TeamCapacityPlanningState[],
  workspaceCalendar: WorkItemScheduleCalendarPolicy,
  dates: readonly string[],
  timeOffSpans: readonly CalendarTimeOffSpan[] | undefined,
  metadataTeamIds: readonly string[] = [],
): MemberWorkspaceDaily | undefined {
  const profileByTeamId = new Map<string, EffectiveProfile>()
  const formatters = createDateTimeFormatterCache()
  for (const { teamId, state } of teamStates) {
    const profile = state.profiles.find((candidate) => candidate.memberId === memberId)
    if (profile) profileByTeamId.set(teamId, resolveEffectiveProfile(profile, workspaceCalendar, timeOffSpans, formatters))
  }
  const profiles = [...profileByTeamId.values()]
  const firstProfile = profiles[0]
  if (!firstProfile) return undefined
  const capacityByDate = new Map(dates.map((date) => [
    date,
    Math.min(...profiles.map((profile) => calculateAvailableMinutes(profile, date))),
  ]))
  const firstDate = dates[0] ?? ''
  const lastDate = dates.at(-1) ?? ''
  const loads: WorkspaceAssignmentLoad[] = []
  for (const { teamId, state } of teamStates) {
    for (const assignment of state.assignments) {
      if (
        assignment.memberId !== memberId ||
        assignment.status === 'canceled' ||
        assignment.toDate < firstDate ||
        assignment.fromDate > lastDate
      ) continue
      const profile = profileByTeamId.get(teamId) ?? firstProfile
      const distributionDates = chooseDistributionDates(profile, listCalendarDates(assignment.fromDate, assignment.toDate))
      loads.push({
        teamId,
        assignment,
        minutesByDate: distributeMinutesOverDates(distributionDates, assignment.allocationMinutes, capacityByDate),
      })
    }
  }
  const labelProfiles = metadataTeamIds.flatMap((teamId) => {
    const profile = profileByTeamId.get(teamId)
    return profile ? [profile] : []
  })
  const displayName = labelProfiles.find((profile) => profile.displayName)?.displayName
  const role = labelProfiles.find((profile) => profile.role)?.role
  return {
    ...(displayName ? { displayName } : {}),
    ...(role ? { role } : {}),
    capacityByDate,
    loads,
  }
}

/**
 * Spreads minutes evenly over dates, keeping only the dates inside the selected range.
 *
 * @param dates - Dates the minutes are spread over.
 * @param minutes - Minutes to spread; remainder minutes go to the earliest dates.
 * @param selected - Selected dates; minutes on other dates are dropped.
 * @returns Minutes per selected date.
 */
function distributeMinutesOverDates(
  dates: readonly string[],
  minutes: number,
  selected: { has(date: string): boolean },
): Map<string, number> {
  const result = new Map<string, number>()
  if (dates.length === 0 || minutes === 0) return result
  const base = Math.floor(minutes / dates.length)
  let remainder = minutes % dates.length
  for (const date of dates) {
    const value = base + (remainder > 0 ? 1 : 0)
    remainder -= 1
    if (selected.has(date) && value > 0) result.set(date, value)
  }
  return result
}

/**
 * Spreads whole minutes over dates so that every stretch of days gets its share rounded down and
 * the total is kept, such as 120 minutes over 42 days giving 20 minutes to each 7 days.
 *
 * @param dates - Dates the minutes are spread over.
 * @param minutes - Minutes to spread.
 * @param selected - Selected dates; minutes on other dates are dropped.
 * @returns Minutes per selected date that gets any.
 */
function spreadMinutesEvenly(
  dates: readonly string[],
  minutes: number,
  selected: { has(date: string): boolean },
): Map<string, number> {
  const result = new Map<string, number>()
  for (const [index, date] of dates.entries()) {
    const value = Math.floor(minutes * (index + 1) / dates.length) - Math.floor(minutes * index / dates.length)
    if (selected.has(date) && value > 0) result.set(date, value)
  }
  return result
}

/**
 * Splits the minutes of a request that its active assignments do not cover yet over the snapshot buckets.
 *
 * The request's minutes are spread evenly over its calendar days and each assignment's minutes over
 * its own calendar days, so the total is kept, equal stretches of days get the same minutes, and an
 * assignment only covers the weeks it runs in. A bucket where the assignments cover more than the request asks for counts as zero and
 * does not lower the other buckets.
 *
 * @param request - Visible request.
 * @param assignments - Active assignments of the request, confidential ones included.
 * @param selected - Dates of the snapshot; minutes on other dates are left out.
 * @param granularity - Bucket size of the snapshot.
 * @param weekStartDay - Day weekly buckets start on.
 * @returns The buckets with uncovered minutes, in date order.
 */
function calculateUnassignedRequestCells(
  request: ResourceRequest,
  assignments: readonly ResourceAssignment[],
  selected: ReadonlySet<string>,
  granularity: CapacityPlanningGranularity,
  weekStartDay: WorkspaceWeekStartDay,
): WorkloadUnassignedRequestCell[] {
  const balanceByBucket = new Map<string, WorkloadUnassignedRequestCell>()
  /** Adds minutes per date to the bucket balances. */
  const add = (minutesByDate: ReadonlyMap<string, number>, sign: number) => {
    for (const [date, minutes] of minutesByDate) {
      const bucket = bucketFor(date, granularity, weekStartDay)
      const current = balanceByBucket.get(bucket.fromDate) ?? { ...bucket, minutes: 0 }
      current.minutes += sign * minutes
      balanceByBucket.set(bucket.fromDate, current)
    }
  }
  add(spreadMinutesEvenly(listCalendarDates(request.fromDate, request.toDate), request.requestedMinutes, selected), 1)
  for (const assignment of assignments) {
    add(spreadMinutesEvenly(listCalendarDates(assignment.fromDate, assignment.toDate), assignment.allocationMinutes, selected), -1)
  }
  return [...balanceByBucket.values()]
    .filter((cell) => cell.minutes > 0)
    .sort((left, right) => left.fromDate.localeCompare(right.fromDate))
}

/**
 * Adds a member's Workspace-wide capacity, allocation, tentative allocation, and status to each Team view cell.
 *
 * @param member - Team view row, changed in place.
 * @param daily - The member's Workspace-wide daily values.
 * @param granularity - Granularity of the row's cells.
 * @param weekStartDay - Day weekly buckets start on.
 */
function applyWorkspaceTotals(
  member: WorkloadMemberSummary,
  daily: MemberWorkspaceDaily,
  granularity: CapacityPlanningGranularity,
  weekStartDay: WorkspaceWeekStartDay,
): void {
  const totals = new Map<string, { capacityMinutes: number; allocatedMinutes: number; tentativeAllocatedMinutes: number }>()
  const tentativeLoads = daily.loads.filter((load) => load.assignment.status === 'tentative')
  for (const [date, capacityMinutes] of daily.capacityByDate) {
    const bucket = bucketFor(date, granularity, weekStartDay).fromDate
    const current = totals.get(bucket) ?? { capacityMinutes: 0, allocatedMinutes: 0, tentativeAllocatedMinutes: 0 }
    current.capacityMinutes += capacityMinutes
    current.allocatedMinutes += sum(daily.loads, (load) => load.minutesByDate.get(date) ?? 0)
    current.tentativeAllocatedMinutes += sum(tentativeLoads, (load) => load.minutesByDate.get(date) ?? 0)
    totals.set(bucket, current)
  }
  for (const cell of member.cells) {
    const total = totals.get(cell.fromDate) ?? { capacityMinutes: 0, allocatedMinutes: 0, tentativeAllocatedMinutes: 0 }
    cell.workspaceCapacityMinutes = total.capacityMinutes
    cell.workspaceAllocatedMinutes = total.allocatedMinutes
    cell.workspaceTentativeAllocatedMinutes = total.tentativeAllocatedMinutes
    cell.workspaceStatus = calculateCellStatus(total.capacityMinutes, total.allocatedMinutes)
  }
  member.workspaceOverloaded = member.cells.some((cell) => cell.workspaceStatus === 'over')
}

/**
 * Returns the Team states with one Team's state replaced by a fresher read.
 *
 * @param teamStates - Every Team state of the Workspace.
 * @param teamId - Team whose state was read separately.
 * @param state - The separately read state.
 * @returns The Team states, with that Team's state replaced or added.
 */
function replaceTeamState(
  teamStates: readonly TeamCapacityPlanningState[],
  teamId: string,
  state: CapacityPlanningState,
): TeamCapacityPlanningState[] {
  return [...teamStates.filter((candidate) => candidate.teamId !== teamId), { teamId, state }]
}

/** Running totals of one Workspace workload bucket. */
type WorkspaceBucketTotals = {
  /** Inclusive bucket start date. */
  fromDate: string
  /** Inclusive bucket end date. */
  toDate: string
  /** Workspace-wide capacity. */
  capacityMinutes: number
  /** Allocation of every Team. */
  allocatedMinutes: number
  /** Visible allocation per Team ID. */
  teams: Map<string, number>
  /** Visible allocation per Team and Project key. */
  projects: Map<string, WorkspaceWorkloadProjectShare>
}

/**
 * Builds the Workspace-wide workload of the members the caller may see.
 *
 * A member appears when a viewable Team has a profile for them and the Team's member allowlist
 * includes them. Totals count every active assignment of every Team; the Team and Project
 * breakdowns count only assignments of viewable Teams whose member allowlist includes the member
 * and that the Team's Project and confidential rules let the caller see, and the rest is reported
 * as hidden allocation.
 *
 * @param teamStates - Every Team state of the Workspace.
 * @param input - Range, granularity, viewer, and viewable Teams with their visibility.
 * @param generatedAt - Generation timestamp.
 * @returns The Workspace workload snapshot.
 */
export function buildWorkspaceWorkloadSnapshot(
  teamStates: readonly TeamCapacityPlanningState[],
  input: WorkspaceWorkloadSnapshotInput,
  generatedAt = new Date().toISOString(),
): WorkspaceWorkloadSnapshot {
  const { fromDate, toDate } = validateDateRange(input.fromDate, input.toDate)
  const dates = listCalendarDates(fromDate, toDate)
  const workspaceCalendar = input.workspaceCalendar ??
    createWorkspaceWorkItemCalendarPolicy(DEFAULT_WORKSPACE_CALENDAR_SETTINGS)
  const stateByTeamId = new Map(teamStates.map((teamState) => [teamState.teamId, teamState.state]))
  const visibilityByTeamId = new Map(input.teams.map((team) => [team.teamId, team]))
  const teamIdsByMemberId = new Map<string, string[]>()
  for (const team of input.teams) {
    for (const profile of stateByTeamId.get(team.teamId)?.profiles ?? []) {
      if (team.visibleMemberIds !== undefined && !team.visibleMemberIds.has(profile.memberId)) continue
      teamIdsByMemberId.set(profile.memberId, [...teamIdsByMemberId.get(profile.memberId) ?? [], team.teamId])
    }
  }
  const members: WorkspaceWorkloadMember[] = []
  for (const [memberId, teamIds] of teamIdsByMemberId) {
    const daily = buildMemberWorkspaceDaily(memberId, teamStates, workspaceCalendar, dates, input.memberTimeOff?.get(memberId), teamIds)
    if (!daily) continue
    const cells = aggregateWorkspaceCells(
      daily,
      input.granularity,
      input.weekStartDay ?? DEFAULT_WORKSPACE_CALENDAR_SETTINGS.weekStartDay,
      (load) => {
      const team = visibilityByTeamId.get(load.teamId)
      if (!team) return false
      const { assignment } = load
      // The owning Team's member allowlist applies too, as it does in that Team's own view.
      if (team.visibleMemberIds !== undefined && !team.visibleMemberIds.has(memberId)) return false
      return (team.visibleProjectIds === undefined ||
        assignment.projectId === undefined ||
        team.visibleProjectIds.has(assignment.projectId)) &&
        (!assignment.confidential || team.canViewConfidential || assignment.memberId === input.viewerMemberId)
    })
    members.push({
      memberId,
      ...(daily.displayName ? { displayName: daily.displayName } : {}),
      ...(daily.role ? { role: daily.role } : {}),
      teamIds,
      cells,
      capacityMinutes: sum(cells, (cell) => cell.capacityMinutes),
      allocatedMinutes: sum(cells, (cell) => cell.allocatedMinutes),
      overloaded: cells.some((cell) => cell.status === 'over'),
    })
  }
  members.sort((left, right) =>
    Number(right.overloaded) - Number(left.overloaded) ||
    (left.displayName ?? left.memberId).localeCompare(right.displayName ?? right.memberId) ||
    left.memberId.localeCompare(right.memberId)
  )
  const teams: WorkspaceWorkloadTeam[] = input.teams.map((team) => ({ teamId: team.teamId, name: team.name }))
  return {
    schemaVersion: CAPACITY_PLANNING_SCHEMA_VERSION,
    workspaceId: input.workspaceId,
    fromDate,
    toDate,
    granularity: input.granularity,
    teams,
    members,
    generatedAt,
  }
}

/**
 * Groups a member's Workspace-wide daily values into buckets with visible breakdowns.
 *
 * @param daily - The member's Workspace-wide daily values.
 * @param granularity - Output granularity.
 * @param weekStartDay - Day weekly buckets start on.
 * @param isVisible - Whether the caller may see one assignment in the breakdowns.
 * @returns Buckets in date order.
 */
function aggregateWorkspaceCells(
  daily: MemberWorkspaceDaily,
  granularity: CapacityPlanningGranularity,
  weekStartDay: WorkspaceWeekStartDay,
  isVisible: (load: WorkspaceAssignmentLoad) => boolean,
): WorkspaceWorkloadCell[] {
  const buckets = new Map<string, WorkspaceBucketTotals>()
  const bucketOf = (date: string): WorkspaceBucketTotals => {
    const range = bucketFor(date, granularity, weekStartDay)
    const current = buckets.get(range.fromDate)
    if (current) return current
    const created: WorkspaceBucketTotals = {
      fromDate: range.fromDate,
      toDate: range.toDate,
      capacityMinutes: 0,
      allocatedMinutes: 0,
      teams: new Map(),
      projects: new Map(),
    }
    buckets.set(range.fromDate, created)
    return created
  }
  for (const [date, capacityMinutes] of daily.capacityByDate) bucketOf(date).capacityMinutes += capacityMinutes
  for (const load of daily.loads) {
    const visible = isVisible(load)
    for (const [date, minutes] of load.minutesByDate) {
      const bucket = bucketOf(date)
      bucket.allocatedMinutes += minutes
      if (!visible) continue
      bucket.teams.set(load.teamId, (bucket.teams.get(load.teamId) ?? 0) + minutes)
      const projectKey = `${load.teamId}\0${load.assignment.projectId ?? ''}`
      const project = bucket.projects.get(projectKey) ?? {
        teamId: load.teamId,
        ...(load.assignment.projectId ? { projectId: load.assignment.projectId } : {}),
        allocatedMinutes: 0,
      }
      project.allocatedMinutes += minutes
      bucket.projects.set(projectKey, project)
    }
  }
  return [...buckets.values()].sort((left, right) => left.fromDate.localeCompare(right.fromDate)).map((bucket) => {
    const teams: WorkspaceWorkloadTeamShare[] = [...bucket.teams.entries()]
      .map(([teamId, allocatedMinutes]) => ({ teamId, allocatedMinutes }))
      .sort((left, right) => right.allocatedMinutes - left.allocatedMinutes || left.teamId.localeCompare(right.teamId))
    const projects = [...bucket.projects.values()]
      .sort((left, right) => right.allocatedMinutes - left.allocatedMinutes)
    return {
      fromDate: bucket.fromDate,
      toDate: bucket.toDate,
      label: bucket.fromDate,
      capacityMinutes: bucket.capacityMinutes,
      allocatedMinutes: bucket.allocatedMinutes,
      utilizationPercent: calculateUtilizationPercent(bucket.capacityMinutes, bucket.allocatedMinutes),
      varianceMinutes: bucket.capacityMinutes - bucket.allocatedMinutes,
      status: calculateCellStatus(bucket.capacityMinutes, bucket.allocatedMinutes),
      teams,
      projects,
      hiddenAllocatedMinutes: bucket.allocatedMinutes - sum(teams, (team) => team.allocatedMinutes),
    }
  })
}

/**
 * Computes the member's working minutes on one local date from the schedule and days off, before
 * time off.
 *
 * @param profile - Effective profile.
 * @param date - Local date.
 * @returns Scheduled minutes, or zero on a day off.
 */
function calculateScheduledMinutes(profile: WorkloadMemberProfile, date: string): number {
  const schedule = profile.schedule[weekdayKey(date)]
  if (!schedule.enabled || schedule.minutes === 0) return 0
  return readHolidayDates(profile).has(date) ? 0 : schedule.minutes
}

/**
 * Computes the member's available minutes on one local date: the scheduled minutes less the
 * calendar time off on that date.
 *
 * @param profile - Effective profile with the member's time off.
 * @param date - Local date.
 * @returns Available minutes.
 */
function calculateAvailableMinutes(profile: EffectiveProfile, date: string): number {
  const scheduled = calculateScheduledMinutes(profile, date)
  if (scheduled === 0) return 0
  return Math.max(0, scheduled - calculateTimeOffMinutes(profile, date, scheduled))
}

/**
 * Computes the minutes calendar time off removes on one local date. An all-day event takes the
 * whole day; a timed event takes the minutes it overlaps the local day, so a half day counts as
 * the hours it covers. The result never exceeds the scheduled minutes.
 *
 * @param profile - Effective profile with the member's time off and time zone.
 * @param date - Local date.
 * @param scheduledMinutes - Working minutes of the date.
 * @returns Minutes of time off.
 */
function calculateTimeOffMinutes(profile: EffectiveProfile, date: string, scheduledMinutes: number): number {
  let dayStart: number | undefined
  let dayEnd = 0
  const intervals: Array<[number, number]> = []
  for (const span of profile.timeOffSpans) {
    if (span.kind === 'all-day') {
      if (span.fromDate <= date && span.toDate >= date) return scheduledMinutes
      continue
    }
    if (dayStart === undefined) {
      dayStart = resolveLocalDateStart(date, profile.timeZone, profile.formatters)
      dayEnd = resolveLocalDateStart(addCalendarDays(date, 1), profile.timeZone, profile.formatters)
    }
    const start = Math.max(Date.parse(span.startAt), dayStart)
    const end = Math.min(Date.parse(span.endAt), dayEnd)
    if (end > start) intervals.push([start, end])
  }
  // Overlapping events, such as one absence in both calendars, count once.
  intervals.sort((left, right) => left[0] - right[0])
  let covered = 0
  let currentEnd = Number.NEGATIVE_INFINITY
  for (const [start, end] of intervals) {
    if (end <= currentEnd) continue
    covered += end - Math.max(start, currentEnd)
    currentEnd = end
  }
  return Math.min(scheduledMinutes, Math.round(covered / 60_000))
}

/**
 * Holiday dates of each effective profile. Effective profiles are created anew for every snapshot
 * by {@link resolveEffectiveProfile}, so an entry lives only as long as that snapshot.
 */
const holidayDatesByProfile = new WeakMap<WorkloadMemberProfile, ReadonlySet<string>>()

/**
 * Reads a profile's holiday dates as a set, so inherited Workspace days off stay cheap to check.
 *
 * @param profile - Effective profile of the current snapshot; it is not changed afterwards.
 * @returns The holiday dates.
 */
function readHolidayDates(profile: WorkloadMemberProfile): ReadonlySet<string> {
  const cached = holidayDatesByProfile.get(profile)
  if (cached) return cached
  const dates = new Set(profile.holidays.map((holiday) => holiday.date))
  holidayDatesByProfile.set(profile, dates)
  return dates
}

/** Chooses scheduled dates first so planned effort follows availability. */
function chooseDistributionDates(profile: EffectiveProfile, dates: readonly string[]): string[] {
  const available = dates.filter((date) => calculateAvailableMinutes(profile, date) > 0)
  return available.length > 0 ? available : [...dates]
}

/** Distributes an integer number of minutes without losing remainder minutes. */
function distributeMinutes(
  daily: Map<string, DailyWorkload>,
  dates: readonly string[],
  minutes: number,
  field: keyof Pick<DailyWorkload, 'allocatedMinutes' | 'tentativeAllocatedMinutes' | 'plannedEffortMinutes' | 'remainingEffortMinutes'>,
): void {
  if (dates.length === 0 || minutes === 0) return
  const base = Math.floor(minutes / dates.length)
  let remainder = minutes % dates.length
  for (const date of dates) {
    const extraMinute = remainder > 0 ? 1 : 0
    remainder -= 1
    const value = daily.get(date)
    if (!value) continue
    value[field] += base + extraMinute
  }
}

/** Splits actual time entries at the member's local midnight boundaries. */
function createActualMinutesByMemberDate(
  profiles: readonly WorkloadMemberProfile[],
  entries: readonly WorkloadTimeEntry[],
  fromDate: string,
  toDate: string,
): Map<string, { byDate: Map<string, number>; byWorkItemId: Map<string, number> }> {
  const profilesByMemberId = new Map(profiles.map((profile) => [profile.memberId, profile]))
  const result = new Map<string, { byDate: Map<string, number>; byWorkItemId: Map<string, number> }>()
  const selectedDates = new Set(listCalendarDates(fromDate, toDate))
  const formatters = createDateTimeFormatterCache()
  for (const entry of entries) {
    if (!['submitted', 'approved', 'locked'].includes(entry.status)) continue
    const profile = profilesByMemberId.get(entry.memberId)
    if (!profile) continue
    const start = Date.parse(entry.startAt)
    const end = Date.parse(entry.endAt)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    const memberActual = result.get(entry.memberId) ?? {
      byDate: new Map<string, number>(),
      byWorkItemId: new Map<string, number>(),
    }
    const firstDate = localDateAt(start, profile.timeZone, formatters)
    const lastDate = localDateAt(end - 1, profile.timeZone, formatters)
    const entryDates = listCalendarDates(firstDate, lastDate)
    const overlaps = entryDates.map((date) => {
      const dayStart = resolveLocalDateStart(date, profile.timeZone, formatters)
      const dayEnd = resolveLocalDateStart(addCalendarDays(date, 1), profile.timeZone, formatters)
      return Math.max(0, Math.min(end, dayEnd) - Math.max(start, dayStart))
    })
    const totalOverlap = overlaps.reduce((total, overlap) => total + overlap, 0)
    const durationMinutes = Number.isSafeInteger(entry.durationMinutes)
      ? Math.max(0, entry.durationMinutes)
      : Math.max(0, Math.round(entry.durationMinutes))
    const allocatedMinutes = allocateRoundedDuration(durationMinutes, overlaps, totalOverlap)
    for (const [index, date] of entryDates.entries()) {
      const overlapMinutes = allocatedMinutes[index] ?? 0
      if (overlapMinutes > 0) {
        if (selectedDates.has(date)) {
          memberActual.byDate.set(date, (memberActual.byDate.get(date) ?? 0) + overlapMinutes)
        }
        if (entry.workItemId !== undefined) {
          memberActual.byWorkItemId.set(
            entry.workItemId,
            (memberActual.byWorkItemId.get(entry.workItemId) ?? 0) + overlapMinutes,
          )
        }
      }
    }
    result.set(entry.memberId, memberActual)
  }
  return result
}

/** Allocates a stored rounded entry duration across local date overlaps without losing minutes. */
function allocateRoundedDuration(
  durationMinutes: number,
  overlaps: readonly number[],
  totalOverlap: number,
): number[] {
  if (durationMinutes === 0 || totalOverlap === 0) return overlaps.map(() => 0)
  const allocations = overlaps.map((overlap) => Math.floor(durationMinutes * overlap / totalOverlap))
  let remainder = durationMinutes - allocations.reduce((total, value) => total + value, 0)
  for (const [index, overlap] of overlaps.entries()) {
    if (remainder === 0) break
    if (overlap > 0) {
      allocations[index] = (allocations[index] ?? 0) + 1
      remainder -= 1
    }
  }
  return allocations
}

/** Aggregates actual minutes by Work Item across visible members. */
function aggregateActualMinutesByWorkItem(
  actualByMember: ReadonlyMap<string, { byDate: ReadonlyMap<string, number>; byWorkItemId: ReadonlyMap<string, number> }>,
): Map<string, number> {
  const result = new Map<string, number>()
  for (const actual of actualByMember.values()) {
    for (const [workItemId, minutes] of actual.byWorkItemId) {
      result.set(workItemId, (result.get(workItemId) ?? 0) + minutes)
    }
  }
  return result
}

/**
 * Distributes each Work Item's remaining effort across its visible assignments.
 *
 * A Work Item's remaining effort comes from one source only, so the same work is never counted
 * twice: the recorded remaining effort, otherwise the canonical estimate minus actual time, and
 * only for a Work Item without an estimate, the assignments' planned effort minus actual time.
 */
function calculateRemainingEffortByAssignment(
  assignments: readonly ResourceAssignment[],
  actualByWorkItemId: ReadonlyMap<string, number>,
  estimateByWorkItemId: ReadonlyMap<string, WorkloadEstimate>,
  fromDate: string,
  toDate: string,
): Map<string, number> {
  const assignmentsByWorkItemId = new Map<string, ResourceAssignment[]>()
  for (const assignment of assignments) {
    if (!assignment.workItemId || assignment.toDate < fromDate || assignment.fromDate > toDate) continue
    const group = assignmentsByWorkItemId.get(assignment.workItemId) ?? []
    group.push(assignment)
    assignmentsByWorkItemId.set(assignment.workItemId, group)
  }

  const result = new Map<string, number>()
  for (const [workItemId, group] of assignmentsByWorkItemId) {
    const plannedTotal = sum(group, (assignment) => assignment.plannedEffortMinutes)
    const estimate = estimateByWorkItemId.get(workItemId)
    const actual = actualByWorkItemId.get(workItemId) ?? 0
    const remainingTotal = estimate?.remainingEffortMinutes !== undefined
      ? Math.max(0, estimate.remainingEffortMinutes)
      : Math.max(0, (estimate?.estimateMinutes ?? plannedTotal) - actual)
    const weights = group.map((assignment) => assignment.plannedEffortMinutes || assignment.allocationMinutes)
    const weightTotal = sum(weights, (weight) => weight)
    let remainder = remainingTotal
    for (const [index, assignment] of group.entries()) {
      const weight = weights[index] ?? 0
      const share = index === group.length - 1
        ? remainder
        : weightTotal > 0
          ? Math.floor(remainingTotal * weight / weightTotal)
          : Math.floor(remainingTotal / group.length)
      result.set(assignment.id, share)
      remainder -= share
    }
  }
  return result
}

/**
 * Returns the day, week, or month bucket containing one local date.
 *
 * @param date - Local `YYYY-MM-DD` date.
 * @param granularity - Bucket size.
 * @param weekStartDay - Day a week bucket starts on.
 * @returns The first and last local dates of the bucket.
 */
function bucketFor(
  date: string,
  granularity: CapacityPlanningGranularity,
  weekStartDay: WorkspaceWeekStartDay,
): { fromDate: string; toDate: string } {
  if (granularity === 'day') return { fromDate: date, toDate: date }
  if (granularity === 'month') {
    const [year, month] = date.split('-').map(Number)
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
    return {
      fromDate: `${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}-01`,
      toDate: `${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}-${lastDay.toString().padStart(2, '0')}`,
    }
  }
  const week = workspaceWeekContaining(date, weekStartDay)
  return { fromDate: week.from, toDate: week.to }
}

/**
 * Finds the first instant of a local date, including DST changes. On a date whose 00:00 does not
 * exist because the clocks jump forward at midnight, the date starts at the first wall-clock time
 * after the jump.
 *
 * @param date - Local date.
 * @param timeZone - IANA time zone.
 * @param cache - Per-snapshot formatter cache.
 * @returns The UTC instant the local date starts at.
 */
function resolveLocalDateStart(date: string, timeZone: string, cache: DateTimeFormatterCache): number {
  const cacheKey = `${timeZone}\0${date}`
  const cached = cache.midnight.get(cacheKey)
  if (cached !== undefined) return cached
  const guess = Date.parse(`${date}T00:00:00.000Z`)
  for (let offsetMinutes = -900; offsetMinutes <= 900; offsetMinutes += 15) {
    const candidate = guess - offsetMinutes * 60_000
    if (localDateAt(candidate, timeZone, cache) === date && localTimeAt(candidate, timeZone, cache) === '00:00') {
      cache.midnight.set(cacheKey, candidate)
      return candidate
    }
  }
  const start = resolveFirstInstantOfDate(date, guess, timeZone, cache)
  cache.midnight.set(cacheKey, start)
  return start
}

/**
 * Finds the earliest minute whose local date is the given date, for a date without a local 00:00.
 *
 * @param date - Local date.
 * @param guess - The date's 00:00 read as UTC.
 * @param timeZone - IANA time zone.
 * @param cache - Per-snapshot formatter cache.
 * @returns The UTC instant the local date starts at.
 */
function resolveFirstInstantOfDate(date: string, guess: number, timeZone: string, cache: DateTimeFormatterCache): number {
  let before = guess - 15 * 60 * 60_000
  let after = guess + 15 * 60 * 60_000
  if (localDateAt(before, timeZone, cache) >= date || localDateAt(after, timeZone, cache) < date) {
    throw new CapacityPlanningError(400, 'InvalidTimeZoneBoundary', 'The local date boundary could not be resolved.')
  }
  // Local dates only grow with time, so the first minute of the date lies between the two bounds.
  while (after - before > 60_000) {
    const middle = before + Math.floor((after - before) / 120_000) * 60_000
    if (localDateAt(middle, timeZone, cache) >= date) after = middle
    else before = middle
  }
  return after
}

/** Caches timezone formatters and resolved local-midnight instants for one snapshot. */
type DateTimeFormatterCache = {
  /** Date formatters keyed by timezone. */
  dates: Map<string, Intl.DateTimeFormat>
  /** Wall-clock time formatters keyed by timezone. */
  times: Map<string, Intl.DateTimeFormat>
  /** Resolved local-midnight instants keyed by timezone and date. */
  midnight: Map<string, number>
}

/** Creates empty per-snapshot date-time formatter caches. */
function createDateTimeFormatterCache(): DateTimeFormatterCache {
  return { dates: new Map(), times: new Map(), midnight: new Map() }
}

/** Reads a local calendar date from an instant. */
function localDateAt(timestamp: number, timeZone: string, cache: DateTimeFormatterCache): string {
  const formatter = cache.dates.get(timeZone) ?? new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  cache.dates.set(timeZone, formatter)
  const parts = formatter.formatToParts(new Date(timestamp))
  return `${parts.find((part) => part.type === 'year')?.value}-${parts.find((part) => part.type === 'month')?.value}-${parts.find((part) => part.type === 'day')?.value}`
}

/** Reads a local wall-clock time from an instant. */
function localTimeAt(timestamp: number, timeZone: string, cache: DateTimeFormatterCache): string {
  const formatter = cache.times.get(timeZone) ?? new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  cache.times.set(timeZone, formatter)
  const parts = formatter.formatToParts(new Date(timestamp))
  return `${parts.find((part) => part.type === 'hour')?.value}:${parts.find((part) => part.type === 'minute')?.value}`
}

/** Validates common request fields for resource requests. */
function validateRequestFields(input: CreateResourceRequestInput): void {
  validateIdentifier(input.workspaceId, 'Workspace ID')
  validateIdentifier(input.teamId, 'Team ID')
  if (!input.title.trim()) throw new CapacityPlanningError(400, 'InvalidResourceRequest', 'A resource request title is required.')
  validateDateRange(input.fromDate, input.toDate)
  validateNonNegativeInteger(input.requestedMinutes, 'Requested minutes')
}

/** Validates common fields for resource assignments and what-if previews. */
function validateAssignmentFields(input: CreateResourceAssignmentInput | (WorkloadWhatIfInput & { skillIds: string[]; status: ResourceAssignment['status']; expectedTeamRevision: number; actorMemberId: string })): void {
  validateIdentifier(input.workspaceId, 'Workspace ID')
  validateIdentifier(input.teamId, 'Team ID')
  validateIdentifier(input.memberId, 'Member ID')
  const fromDate = 'assignmentFromDate' in input ? input.assignmentFromDate : input.fromDate
  const toDate = 'assignmentToDate' in input ? input.assignmentToDate : input.toDate
  validateDateRange(fromDate, toDate)
  validateNonNegativeInteger(input.allocationMinutes, 'Allocation minutes')
  validateNonNegativeInteger(input.plannedEffortMinutes, 'Planned effort minutes')
}

/**
 * Refuses a row that would end before every row is pruned, so a write never reports success for
 * a row the same write removes. Closing a recent row past `CLOSED_ROW_RETENTION_DAYS` is still
 * allowed: removing it is what closing an old row means.
 *
 * @param toDate - End date the row is saved with.
 * @param now - Current time.
 */
function requireWithinRetention(toDate: string, now: Date): void {
  if (toDate < addCalendarDays(now.toISOString().slice(0, 10), -PAST_ROW_RETENTION_DAYS)) {
    throw new CapacityPlanningError(400, 'WorkloadDateOutOfRetention', `The end date must be within the last ${PAST_ROW_RETENTION_DAYS} days.`)
  }
}

/** Validates a complete date range and returns normalized values. */
function validateDateRange(fromDate: string, toDate: string): { fromDate: string; toDate: string } {
  validateDate(fromDate, 'Start date')
  validateDate(toDate, 'End date')
  if (fromDate > toDate) throw new CapacityPlanningError(400, 'InvalidDateRange', 'The end date must not precede the start date.')
  const days = Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86_400_000) + 1
  if (days > MAX_RANGE_DAYS) throw new CapacityPlanningError(413, 'CapacityPlanningRangeTooLarge', `The selected range must not exceed ${MAX_RANGE_DAYS} days.`)
  return { fromDate, toDate }
}

/** Validates a Gregorian calendar date. */
function validateDate(value: string, label: string): void {
  const parsed = ISO_DATE_PATTERN.test(value) ? Date.parse(`${value}T00:00:00Z`) : Number.NaN
  if (Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw new CapacityPlanningError(400, 'InvalidDate', `${label} must be a valid YYYY-MM-DD date.`)
  }
}

/** Validates an IANA timezone identifier. */
function validateTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat('en', { timeZone }).format()
  } catch {
    throw new CapacityPlanningError(400, 'InvalidTimeZone', 'The timezone must be a valid IANA timezone identifier.')
  }
}

/** Validates a recurring working schedule. */
function validateSchedule(schedule: WorkingSchedule): void {
  for (const day of Object.values(schedule)) {
    if (!Number.isSafeInteger(day.minutes) || day.minutes < 0 || day.minutes > 1_440) {
      throw new CapacityPlanningError(400, 'InvalidWorkingSchedule', 'Working minutes must be between 0 and 1440.')
    }
    if (!day.enabled && day.minutes !== 0) {
      throw new CapacityPlanningError(400, 'InvalidWorkingSchedule', 'Disabled weekdays must have zero working minutes.')
    }
  }
}

/** Normalizes a bounded string list. */
function normalizeStringList(values: readonly string[], label: string, limit: number): string[] {
  const normalized = [...new Set(values.map((value) => value.trim()).filter(Boolean))]
  if (normalized.length > limit || normalized.some((value) => value.length > 128)) {
    throw new CapacityPlanningError(413, 'CapacityPlanningLimitExceeded', `${label} exceeds the supported limit.`)
  }
  return normalized
}

/** Normalizes and validates holiday dates. */
function normalizeHolidays(values: readonly WorkloadHoliday[]): WorkloadHoliday[] {
  const normalized = values.map((holiday) => {
    validateDate(holiday.date, 'Holiday date')
    return { date: holiday.date, ...(holiday.label?.trim() ? { label: holiday.label.trim() } : {}) }
  })
  return [...new Map(normalized.map((holiday) => [holiday.date, holiday])).values()].sort((left, right) => left.date.localeCompare(right.date))
}

/** Validates a non-negative integer field. */
function validateNonNegativeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new CapacityPlanningError(400, 'InvalidCapacityValue', `${label} must be a non-negative integer.`)
}

/** Validates and returns a non-empty identifier. */
function validateIdentifier(value: string, label: string): string {
  const normalized = value.trim()
  if (!normalized || normalized.length > 256) throw new CapacityPlanningError(400, 'InvalidIdentifier', `${label} is invalid.`)
  return normalized
}

/** Returns a profile or a stable not-found error. */
function requireProfile(state: CapacityPlanningState, memberId: string): WorkloadMemberProfile {
  const profile = state.profiles.find((candidate) => candidate.memberId === memberId)
  if (!profile) throw new CapacityPlanningError(404, 'WorkloadProfileNotFound', 'The member workload profile was not found.')
  return profile
}

/** Returns a request or a stable not-found error. */
function requireRequest(state: CapacityPlanningState, requestId: string): ResourceRequest {
  const request = state.requests.find((candidate) => candidate.id === requestId)
  if (!request) throw new CapacityPlanningError(404, 'ResourceRequestNotFound', 'The resource request was not found.')
  return request
}

/**
 * Refreshes request status from the allocation committed against it.
 *
 * @param state - State to update in place.
 * @param timestamp - Time recorded on a changed request.
 * @param options - Whether a changed request gets a new revision; retention pruning keeps it.
 */
function refreshRequestStatuses(
  state: CapacityPlanningState,
  timestamp: string,
  options: {
    /** Whether to increment the revision of a request whose status changes. */
    bumpRevision: boolean
  } = { bumpRevision: true },
): void {
  for (const request of state.requests) {
    if (request.status === 'canceled') continue
    const assigned = state.assignments
      .filter((assignment) => assignment.requestId === request.id && assignment.status !== 'canceled')
      .reduce((total, assignment) => total + assignment.allocationMinutes, 0)
    const status = assigned === 0 ? 'open' : assigned >= request.requestedMinutes ? 'filled' : 'partially-filled'
    if (status !== request.status) {
      request.status = status
      request.updatedAt = timestamp
      if (options.bumpRevision) request.revision += 1
    }
  }
}

/** Replaces a typed array item by its stable key. */
function replaceById<T extends object>(items: T[], value: T, key: keyof T): void {
  const index = items.findIndex((item) => item[key] === value[key])
  if (index === -1) items.push(value)
  else items[index] = value
}

/** Returns a Monday-first weekday property. */
function weekdayKey(date: string): keyof WorkingSchedule {
  const day = new Date(`${date}T12:00:00Z`).getUTCDay()
  return (['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const)[day]
}

/** Lists inclusive calendar dates. */
function listCalendarDates(fromDate: string, toDate: string): string[] {
  const result: string[] = []
  for (let date = fromDate; date <= toDate; date = addCalendarDays(date, 1)) result.push(date)
  return result
}

/** Adds calendar days without applying timezone arithmetic. */
function addCalendarDays(date: string, days: number): string {
  const next = new Date(`${date}T12:00:00Z`)
  next.setUTCDate(next.getUTCDate() + days)
  return next.toISOString().slice(0, 10)
}

/** Returns a safe sum across workload values. */
function sum<T>(values: readonly T[], selector: (value: T) => number): number {
  return values.reduce((total, value) => total + selector(value), 0)
}

/** Mutable daily calculation values. */
type DailyWorkload = {
  /** Available minutes. */
  capacityMinutes: number
  /** Allocated minutes. */
  allocatedMinutes: number
  /** Allocated minutes from tentative assignments. */
  tentativeAllocatedMinutes: number
  /** Planned effort minutes. */
  plannedEffortMinutes: number
  /** Actual minutes. */
  actualMinutes: number
  /** Remaining effort minutes. */
  remainingEffortMinutes: number
}

/**
 * Removes rows the heatmap and lists no longer need, so the single Team record stays small.
 *
 * Canceled and rejected rows, and canceled requests, go once they ended more than
 * `CLOSED_ROW_RETENTION_DAYS` ago; any row goes once it ended more than `PAST_ROW_RETENTION_DAYS`
 * ago. A request stays while a kept assignment still refers to it.
 *
 * @param state - State to prune in place.
 * @param today - Current UTC calendar date.
 */
export function pruneCapacityPlanningState(state: CapacityPlanningState, today: string): void {
  const closedBefore = addCalendarDays(today, -CLOSED_ROW_RETENTION_DAYS)
  const pastBefore = addCalendarDays(today, -PAST_ROW_RETENTION_DAYS)
  const keep = (row: { toDate: string; status: string }) =>
    row.toDate >= pastBefore && !((row.status === 'canceled' || row.status === 'rejected') && row.toDate < closedBefore)
  state.assignments = state.assignments.filter(keep)
  const referencedRequestIds = new Set(state.assignments.flatMap((assignment) => assignment.requestId ? [assignment.requestId] : []))
  state.requests = state.requests.filter((request) => referencedRequestIds.has(request.id) || keep(request))
}

/** Workspace, Team, and actor shared by every workload mutation input. */
type WorkloadAuditScope = {
  /** Workspace identifier. */
  workspaceId: string
  /** Team identifier. */
  teamId: string
  /** Member performing the mutation. */
  actorMemberId: string
}

/** Profile fields recorded in audit changes. */
const PROFILE_AUDIT_FIELDS = ['displayName', 'role', 'skills', 'calendarSource', 'timeZone', 'schedule', 'holidays'] as const
/** Request fields recorded in audit changes. */
const REQUEST_AUDIT_FIELDS = ['title', 'projectId', 'role', 'skillIds', 'fromDate', 'toDate', 'requestedMinutes', 'confidential', 'status'] as const
/** Assignment fields recorded in audit changes. */
const ASSIGNMENT_AUDIT_FIELDS = ['memberId', 'requestId', 'projectId', 'workItemId', 'fromDate', 'toDate', 'allocationMinutes', 'plannedEffortMinutes', 'confidential', 'status'] as const

/**
 * Builds the audit event for a member's workload profile change.
 *
 * @param scope - Workspace, Team, and actor.
 * @param previous - Profile before the change, or undefined when it was created.
 * @param next - Profile after the change.
 * @returns The audit event input.
 */
function createProfileAuditEvent(
  scope: WorkloadAuditScope,
  previous: WorkloadMemberProfile | undefined,
  next: WorkloadMemberProfile,
): MutationAuditEventInput {
  const action = previous ? 'updated' : 'created'
  return createWorkloadAuditEvent(scope, {
    eventType: `workload.profile.${action}`,
    action: `workload_profile_${action}`,
    target: { type: 'workload-profile', id: next.memberId },
    changes: createAuditFieldChanges(previous ? { ...previous } : undefined, { ...next }, PROFILE_AUDIT_FIELDS),
    summary: `Workload profile ${action}`,
    recipients: [],
    metadata: { memberId: next.memberId },
  })
}

/**
 * Builds the audit event for a resource request change.
 *
 * @param scope - Workspace, Team, and actor.
 * @param previous - Request before the change, or undefined when it was created.
 * @param next - Request after the change.
 * @returns The audit event input.
 */
function createRequestAuditEvent(
  scope: WorkloadAuditScope,
  previous: ResourceRequest | undefined,
  next: ResourceRequest,
): MutationAuditEventInput {
  const action = !previous ? 'created' : next.status === 'canceled' && previous.status !== 'canceled' ? 'canceled' : 'updated'
  return createWorkloadAuditEvent(scope, {
    eventType: `workload.request.${action}`,
    action: `resource_request_${action}`,
    target: { type: 'resource-request', id: next.id },
    changes: createAuditFieldChanges(
      previous ? { ...previous } : undefined,
      { ...next },
      REQUEST_AUDIT_FIELDS,
      next.confidential || previous?.confidential ? ['title'] : [],
    ),
    summary: next.confidential ? `Confidential resource request ${action}` : `Resource request "${next.title}" ${action}`,
    recipients: [],
    metadata: { requestId: next.id, status: next.status, ...(next.projectId ? { projectId: next.projectId } : {}) },
  })
}

/**
 * Builds the audit event for an assignment change and notifies the assigned members.
 *
 * Both the previous and the new member are notified of a reassignment.
 *
 * @param scope - Workspace, Team, and actor.
 * @param previous - Assignment before the change, or undefined when it was created.
 * @param next - Assignment after the change.
 * @returns The audit event input.
 */
function createAssignmentAuditEvent(
  scope: WorkloadAuditScope,
  previous: ResourceAssignment | undefined,
  next: ResourceAssignment,
): MutationAuditEventInput {
  const action = !previous
    ? 'created'
    : previous.status !== next.status
      ? next.status === 'confirmed' ? 'confirmed' : next.status === 'canceled' ? 'canceled' : 'unconfirmed'
      : previous.memberId !== next.memberId ? 'reassigned' : 'updated'
  const memberIds = [...new Set([previous?.memberId, next.memberId].filter((memberId): memberId is string => Boolean(memberId)))]
  return createWorkloadAuditEvent(scope, {
    eventType: `workload.assignment.${action}`,
    action: `resource_assignment_${action}`,
    target: { type: 'resource-assignment', id: next.id },
    changes: createAuditFieldChanges(previous ? { ...previous } : undefined, { ...next }, ASSIGNMENT_AUDIT_FIELDS),
    summary: `Assignment ${next.fromDate} – ${next.toDate} ${action}`,
    recipients: memberIds.map((memberKey) => ({ memberKey, reason: 'workload-assignment' })),
    metadata: {
      assignmentId: next.id,
      status: next.status,
      ...(next.projectId ? { projectId: next.projectId } : {}),
      ...(next.workItemId ? { workItemId: next.workItemId } : {}),
    },
  })
}

/**
 * Builds a Team workload audit event whose recipients, other than the actor, get a notification.
 *
 * @param scope - Workspace, Team, and actor.
 * @param event - Event type, target, changes, summary, recipients, and extra metadata.
 * @returns The audit event input.
 */
function createWorkloadAuditEvent(
  scope: WorkloadAuditScope,
  event: {
    /** Event type, such as `workload.time-off.approved`. */
    eventType: string
    /** Short action identifier. */
    action: string
    /** Changed row. */
    target: { type: string; id: string }
    /** Field changes. */
    changes: MutationAuditEventInput['changes']
    /** Short summary shown in activity and notifications. */
    summary: string
    /** Members to notify, before the actor is removed. */
    recipients: Array<{ memberKey: string; reason: string }>
    /** Extra metadata. */
    metadata: Record<string, unknown>
  },
): MutationAuditEventInput {
  const notificationCandidates = event.recipients.filter((recipient) => recipient.memberKey !== scope.actorMemberId)
  return {
    directoryId: scope.workspaceId,
    eventType: event.eventType,
    entityType: WORKLOAD_AUDIT_ENTITY_TYPE,
    entityId: scope.teamId,
    target: event.target,
    action: event.action,
    ...(event.changes ? { changes: event.changes } : {}),
    summary: event.summary,
    metadata: {
      ...event.metadata,
      teamId: scope.teamId,
      actorMemberKey: scope.actorMemberId,
      deepLink: `/teams/${encodeURIComponent(scope.teamId)}/members`,
      notificationTitle: 'Team workload',
      ...(notificationCandidates.length > 0 ? { notificationCandidates } : {}),
    },
  }
}

/** Creates an empty state. */
function emptyState(): CapacityPlanningState {
  return { revision: 0, profiles: [], requests: [], assignments: [] }
}

/** Creates an isolated map key. */
function stateKey(workspaceId: string, teamId: string): string {
  return `${workspaceId}\0${teamId}`
}

/** Creates the DynamoDB sort key. */
function stateRecordKey(teamId: string): string {
  return `${TEAM_RECORD_PREFIX}${teamId}`
}

/** Reads a stored state after applying bounded shape validation. */
function readState(item: Record<string, unknown>, workspaceId: string, teamId: string): CapacityPlanningState {
  const revision = item.revision
  const profiles = item.profiles
  const requests = item.requests
  const assignments = item.assignments
  if (
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    !Array.isArray(profiles) ||
    !Array.isArray(requests) ||
    !Array.isArray(assignments) ||
    profiles.length > MAX_PROFILES ||
    requests.length > MAX_REQUESTS ||
    assignments.length > MAX_ASSIGNMENTS ||
    !profiles.every((value) => isStoredMemberProfileForScope(value, workspaceId, teamId)) ||
    !requests.every((value) => isStoredResourceRequestForScope(value, workspaceId, teamId)) ||
    !assignments.every((value) => isStoredResourceAssignmentForScope(value, workspaceId, teamId)) ||
    (item.updatedAt !== undefined && typeof item.updatedAt !== 'string')
  ) {
    throw new CapacityPlanningError(500, 'InvalidCapacityPlanningState', 'The stored capacity planning state is invalid.')
  }
  return {
    revision,
    profiles,
    requests,
    assignments,
    ...(typeof item.updatedAt === 'string' ? { updatedAt: item.updatedAt } : {}),
  }
}

/** Narrows a stored profile and verifies its DynamoDB partition scope. */
function isStoredMemberProfileForScope(value: unknown, workspaceId: string, teamId: string): value is WorkloadMemberProfile {
  return isStoredMemberProfile(value) && value.workspaceId === workspaceId && value.teamId === teamId
}

/** Narrows a stored request and verifies its DynamoDB partition scope. */
function isStoredResourceRequestForScope(value: unknown, workspaceId: string, teamId: string): value is ResourceRequest {
  return isStoredResourceRequest(value) && value.workspaceId === workspaceId && value.teamId === teamId
}

/** Narrows a stored assignment and verifies its DynamoDB partition scope. */
function isStoredResourceAssignmentForScope(value: unknown, workspaceId: string, teamId: string): value is ResourceAssignment {
  return isStoredResourceAssignment(value) && value.workspaceId === workspaceId && value.teamId === teamId
}

/** Narrows one stored member profile after a DynamoDB read. */
function isStoredMemberProfile(value: unknown): value is WorkloadMemberProfile {
  if (!isRecord(value)) return false
  return value.schemaVersion === CAPACITY_PLANNING_SCHEMA_VERSION &&
    isString(value.workspaceId) &&
    isString(value.teamId) &&
    isString(value.memberId) &&
    isOptionalString(value.displayName) &&
    isOptionalString(value.role) &&
    isStringArray(value.skills) &&
    (value.calendarSource === undefined || isWorkloadCalendarSource(value.calendarSource)) &&
    isValidTimeZone(value.timeZone) &&
    isWorkingSchedule(value.schedule) &&
    Array.isArray(value.holidays) &&
    value.holidays.every(isStoredHoliday) &&
    isPositiveSafeInteger(value.revision) &&
    isString(value.updatedAt)
}

/** Narrows one stored resource request after a DynamoDB read. */
function isStoredResourceRequest(value: unknown): value is ResourceRequest {
  if (!isRecord(value)) return false
  return isString(value.id) &&
    isString(value.workspaceId) &&
    isString(value.teamId) &&
    isOptionalString(value.projectId) &&
    isString(value.title) &&
    isOptionalString(value.role) &&
    isStringArray(value.skillIds) &&
    isIsoDate(value.fromDate) &&
    isIsoDate(value.toDate) &&
    value.fromDate <= value.toDate &&
    isNonNegativeSafeInteger(value.requestedMinutes) &&
    typeof value.confidential === 'boolean' &&
    isResourceRequestStatus(value.status) &&
    isPositiveSafeInteger(value.revision) &&
    isString(value.createdAt) &&
    isString(value.updatedAt)
}

/** Narrows one stored resource assignment after a DynamoDB read. */
function isStoredResourceAssignment(value: unknown): value is ResourceAssignment {
  if (!isRecord(value)) return false
  return isString(value.id) &&
    isString(value.workspaceId) &&
    isString(value.teamId) &&
    isOptionalString(value.requestId) &&
    isOptionalString(value.projectId) &&
    isOptionalString(value.workItemId) &&
    isOptionalString(value.cycleId) &&
    isOptionalString(value.recurringWorkId) &&
    isString(value.memberId) &&
    isOptionalString(value.role) &&
    isStringArray(value.skillIds) &&
    isIsoDate(value.fromDate) &&
    isIsoDate(value.toDate) &&
    value.fromDate <= value.toDate &&
    isNonNegativeSafeInteger(value.allocationMinutes) &&
    isNonNegativeSafeInteger(value.plannedEffortMinutes) &&
    typeof value.confidential === 'boolean' &&
    isResourceAssignmentStatus(value.status) &&
    isPositiveSafeInteger(value.revision) &&
    isString(value.createdAt) &&
    isString(value.updatedAt)
}

/** Narrows one stored holiday record. */
function isStoredHoliday(value: unknown): value is WorkloadHoliday {
  if (!isRecord(value)) return false
  return isIsoDate(value.date) && isOptionalString(value.label)
}

/** Validates a stored recurring schedule without throwing. */
function isWorkingSchedule(value: unknown): value is WorkingSchedule {
  if (!isRecord(value)) return false
  const days: readonly (keyof WorkingSchedule)[] = [
    'monday',
    'tuesday',
    'wednesday',
    'thursday',
    'friday',
    'saturday',
    'sunday',
  ]
  return days.every((day) => {
    const entry = value[day]
    return isRecord(entry) &&
      typeof entry.enabled === 'boolean' &&
      isNonNegativeSafeInteger(entry.minutes) &&
      entry.minutes <= 1_440 &&
      (entry.enabled || entry.minutes === 0)
  })
}

/** Narrows an unknown object to a string-keyed record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Checks an optional string property. */
function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || isString(value)
}

/** Checks a string value. */
function isString(value: unknown): value is string {
  return typeof value === 'string'
}

/** Checks a bounded string array's runtime shape. */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString)
}

/** Checks a positive safe integer. */
function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** Checks a non-negative safe integer. */
function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Checks a stored ISO calendar date. */
function isIsoDate(value: unknown): value is string {
  if (!isString(value) || !ISO_DATE_PATTERN.test(value)) return false
  const parsed = Date.parse(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed) && new Date(parsed).toISOString().slice(0, 10) === value
}

/** Checks a stored IANA timezone identifier. */
function isValidTimeZone(value: unknown): value is string {
  if (!isString(value)) return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: value }).format()
    return true
  } catch {
    return false
  }
}

/** Checks a stored resource request lifecycle state. */
function isResourceRequestStatus(value: unknown): value is ResourceRequest['status'] {
  return value === 'open' || value === 'partially-filled' || value === 'filled' || value === 'canceled'
}

/** Checks a stored resource assignment lifecycle state. */
function isResourceAssignmentStatus(value: unknown): value is ResourceAssignment['status'] {
  return value === 'tentative' || value === 'confirmed' || value === 'canceled'
}

/** Detects a DynamoDB conditional failure without importing service-specific exceptions. */
function isConditionalFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'ConditionalCheckFailedException'
}

/** Checks whether a transaction was canceled. */
function isTransactionCanceled(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'TransactionCanceledException'
}

/** Checks whether a canceled transaction failed on the Team state revision (its first item). */
function isStateConditionCanceled(error: unknown): boolean {
  if (!isTransactionCanceled(error) || !isRecord(error) || !Array.isArray(error.CancellationReasons)) return false
  const [stateReason] = error.CancellationReasons
  return isRecord(stateReason) && stateReason.Code === 'ConditionalCheckFailed'
}

/**
 * Checks whether a canceled transaction failed only because an audit event already exists, which
 * means the same idempotency key was replayed. Throttling, transaction conflicts, and other
 * cancellations stay infrastructure errors so they are logged and can be retried.
 */
function isAuditConditionCanceled(error: unknown): boolean {
  if (!isTransactionCanceled(error) || !isRecord(error) || !Array.isArray(error.CancellationReasons)) return false
  const [, ...auditReasons] = error.CancellationReasons
  const failedAudit = auditReasons.some((reason) => isRecord(reason) && reason.Code === 'ConditionalCheckFailed')
  const onlyConditionsFailed = error.CancellationReasons.every((reason) =>
    isRecord(reason) && (reason.Code === undefined || reason.Code === 'None' || reason.Code === 'ConditionalCheckFailed'))
  return failedAudit && onlyConditionsFailed
}

/** Clones a value at the repository boundary. */
function clone<T>(value: T): T {
  return structuredClone(value)
}
