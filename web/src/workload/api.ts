import {
  CAPACITY_PLANNING_SCHEMA_VERSION,
  isWorkloadCalendarSource,
  type CapacityPlanningGranularity,
  type WorkloadCalendarSource,
  type ResourceAssignmentStatus,
  type WorkloadAbsence,
  type WorkloadMemberSummary,
  type WorkloadHoliday,
  type WorkloadSnapshot,
  type WorkloadTimeOff,
  type WorkloadTimeOffStatus,
  type WorkingSchedule,
} from '@mukuroji/contracts'
import { isRecord } from '../shared/api/jsonValidation'
import { resolveApiBaseUrl } from '../shared/api/apiBaseUrl'

/** Error returned by the workload API. */
export class WorkloadApiError extends Error {
  /** HTTP response status. */
  readonly status: number

  /** Creates a workload API error. */
  constructor(status: number, message: string) {
    super(message)
    this.name = 'WorkloadApiError'
    this.status = status
  }
}

/** Input sent when a member saves recurring availability settings. */
export type SaveWorkloadProfileRequest = {
  /** Optional display name copied from the directory. */
  displayName?: string
  /** Optional role used by resource matching. */
  role?: string
  /** Skill identifiers used by resource matching. */
  skills: string[]
  /** Whether the profile inherits the Workspace calendar or keeps its own. */
  calendarSource: WorkloadCalendarSource
  /** IANA timezone used for local capacity dates when the profile keeps its own calendar. */
  timeZone: string
  /** Recurring weekday schedule. */
  schedule: WorkingSchedule
  /** Local holidays that remove availability. */
  holidays: WorkloadHoliday[]
  /** Expected profile revision, or zero for a new profile. */
  expectedRevision: number
  /** Expected Team workload revision. */
  expectedTeamRevision: number
}

/** Input sent when a member records planned time off. */
export type SaveWorkloadTimeOffRequest = {
  /** Local start date. */
  fromDate: string
  /** Local end date. */
  toDate: string
  /** Optional daily absence in minutes. */
  minutesPerDay?: number
  /** Optional explanation. */
  reason?: string
  /** Approval state. */
  status: WorkloadTimeOffStatus
  /** Expected profile revision. */
  expectedRevision: number
  /** Expected Team workload revision. */
  expectedTeamRevision: number
}

/** Input sent when a manager approves or rejects time off, or a member withdraws their own. */
export type ReviewWorkloadTimeOffRequest = {
  /** New review state. */
  status: WorkloadTimeOffStatus
  /** Expected revision of the time off itself. */
  expectedRevision: number
  /** Expected Team workload revision. */
  expectedTeamRevision: number
}

/** Input sent when a manager creates a resource request. */
export type CreateWorkloadRequestRequest = {
  /** Optional requesting project. */
  projectId?: string
  /** Human-readable request title. */
  title: string
  /** Optional requested role. */
  role?: string
  /** Required skill identifiers. */
  skillIds: string[]
  /** Local start date. */
  fromDate: string
  /** Local end date. */
  toDate: string
  /** Total requested effort in minutes. */
  requestedMinutes: number
  /** Whether the request is confidential. */
  confidential: boolean
  /** Expected Team workload revision. */
  expectedTeamRevision: number
}

/** Input sent when a manager changes or cancels a resource request. */
export type UpdateWorkloadRequestRequest = {
  /** New request title. */
  title?: string
  /** New requested role; an empty string clears it. */
  role?: string
  /** New required skill identifiers. */
  skillIds?: string[]
  /** New local start date. */
  fromDate?: string
  /** New local end date. */
  toDate?: string
  /** New total requested effort in minutes. */
  requestedMinutes?: number
  /** New confidential flag. */
  confidential?: boolean
  /** Set to `canceled` to withdraw the request. */
  status?: 'canceled'
  /** With `status: "canceled"`, also cancel the assignments that still fill the request. */
  cancelAssignments?: boolean
  /** Expected request revision. */
  expectedRevision: number
  /** Expected Team workload revision. */
  expectedTeamRevision: number
}

/** Input sent when a manager creates a resource assignment. */
export type CreateWorkloadAssignmentRequest = {
  /** Optional request being fulfilled. */
  requestId?: string
  /** Optional receiving project. */
  projectId?: string
  /** Optional receiving Work Item. */
  workItemId?: string
  /** Assigned member. */
  memberId: string
  /** Optional role represented by the assignment. */
  role?: string
  /** Skills represented by the assignment. */
  skillIds: string[]
  /** Local start date. */
  fromDate: string
  /** Local end date. */
  toDate: string
  /** Reserved capacity in minutes. */
  allocationMinutes: number
  /** Planned effort in minutes. */
  plannedEffortMinutes: number
  /** Whether the assignment is confidential. */
  confidential: boolean
  /** Assignment lifecycle state. */
  status: ResourceAssignmentStatus
  /** Expected Team workload revision. */
  expectedTeamRevision: number
}

/** Input sent when a manager moves or resizes an assignment. */
export type UpdateWorkloadAssignmentRequest = {
  /** New assigned member. */
  memberId?: string
  /** New local start date. */
  fromDate?: string
  /** New local end date. */
  toDate?: string
  /** New reserved capacity in minutes. */
  allocationMinutes?: number
  /** New planned effort in minutes. */
  plannedEffortMinutes?: number
  /** New assignment lifecycle state. */
  status?: ResourceAssignmentStatus
  /** Expected assignment revision. */
  expectedRevision: number
  /** Expected Team workload revision. */
  expectedTeamRevision: number
}

/** Input sent when a manager previews a proposed assignment. */
export type WorkloadWhatIfRequest = {
  /** Local snapshot start date. */
  fromDate: string
  /** Local snapshot end date. */
  toDate: string
  /** Snapshot aggregation. */
  granularity: CapacityPlanningGranularity
  /** Preview member. */
  memberId: string
  /** Existing assignment to replace, when moving an assignment. */
  assignmentId?: string
  /** Proposed local start date. */
  assignmentFromDate: string
  /** Proposed local end date. */
  assignmentToDate: string
  /** Proposed reserved capacity in minutes. */
  allocationMinutes: number
  /** Proposed planned effort in minutes. */
  plannedEffortMinutes: number
}

/** Base URL of the workload API routes. */
export const workloadApiBaseUrl = resolveApiBaseUrl()

/**
 * Fetches a Team workload snapshot for a local date range.
 *
 * @param accessToken - Authenticated Workspace access token.
 * @param teamId - Team whose workload is requested.
 * @param input - Local range and aggregation settings.
 * @param signal - Optional cancellation signal.
 * @returns A visibility-filtered workload snapshot.
 */
export async function getTeamWorkload(
  accessToken: string,
  teamId: string,
  input: {
    /** Inclusive local start date. */
    fromDate: string
    /** Inclusive local end date. */
    toDate: string
    /** Snapshot granularity. */
    granularity: CapacityPlanningGranularity
  },
  signal?: AbortSignal,
): Promise<WorkloadSnapshot> {
  const query = new URLSearchParams({
    from: input.fromDate,
    to: input.toDate,
    granularity: input.granularity,
  })
  const response = await fetch(
    `${workloadApiBaseUrl}/teams/${encodeURIComponent(teamId)}/workload?${query.toString()}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal,
    },
  )
  const data = await readJson(response)
  if (!response.ok) {
    throw new WorkloadApiError(response.status, readErrorMessage(data))
  }
  if (!isWorkloadSnapshot(data)) {
    throw new WorkloadApiError(502, 'Workload response is invalid.')
  }
  return data
}

/**
 * Saves recurring availability for one Team member.
 *
 * @param accessToken - Authenticated Workspace access token.
 * @param teamId - Team containing the member.
 * @param memberId - Member whose profile is saved.
 * @param input - Availability and optimistic-concurrency values.
 */
export async function saveWorkloadProfile(
  accessToken: string,
  teamId: string,
  memberId: string,
  input: SaveWorkloadProfileRequest,
): Promise<void> {
  await sendWorkloadMutation(
    accessToken,
    `/teams/${encodeURIComponent(teamId)}/workload/profiles/${encodeURIComponent(memberId)}`,
    input,
  )
}

/**
 * Saves planned time off for one Team member.
 *
 * @param accessToken - Authenticated Workspace access token.
 * @param teamId - Team containing the member.
 * @param memberId - Member whose time off is saved.
 * @param timeOffId - Stable time-off identifier.
 * @param input - Time-off dates and optimistic-concurrency values.
 */
export async function saveWorkloadTimeOff(
  accessToken: string,
  teamId: string,
  memberId: string,
  timeOffId: string,
  input: SaveWorkloadTimeOffRequest,
): Promise<void> {
  await sendWorkloadMutation(
    accessToken,
    `/teams/${encodeURIComponent(teamId)}/workload/profiles/${encodeURIComponent(memberId)}/time-off/${encodeURIComponent(timeOffId)}`,
    { id: timeOffId, ...input },
  )
}

/**
 * Approves, rejects, reopens, or withdraws one member's time off without changing its dates.
 *
 * @param accessToken - Authenticated Workspace access token.
 * @param teamId - Team containing the member.
 * @param memberId - Member whose time off is reviewed.
 * @param timeOffId - Time-off identifier.
 * @param input - New status and optimistic-concurrency values.
 */
export async function reviewWorkloadTimeOff(
  accessToken: string,
  teamId: string,
  memberId: string,
  timeOffId: string,
  input: ReviewWorkloadTimeOffRequest,
): Promise<void> {
  await sendWorkloadMutation(
    accessToken,
    `/teams/${encodeURIComponent(teamId)}/workload/profiles/${encodeURIComponent(memberId)}/time-off/${encodeURIComponent(timeOffId)}`,
    input,
    'PATCH',
  )
}

/**
 * Creates a resource request for a Team.
 *
 * @param accessToken - Authenticated Workspace access token.
 * @param teamId - Team receiving the request.
 * @param input - Request details and optimistic-concurrency value.
 */
export async function createWorkloadRequest(
  accessToken: string,
  teamId: string,
  input: CreateWorkloadRequestRequest,
): Promise<void> {
  await sendWorkloadMutation(
    accessToken,
    `/teams/${encodeURIComponent(teamId)}/workload/requests`,
    input,
    'POST',
  )
}

/**
 * Changes or cancels a Team resource request.
 *
 * @param accessToken - Authenticated Workspace access token.
 * @param teamId - Team containing the request.
 * @param requestId - Request being changed.
 * @param input - Changed fields, an optional cancel status, and optimistic-concurrency values.
 */
export async function updateWorkloadRequest(
  accessToken: string,
  teamId: string,
  requestId: string,
  input: UpdateWorkloadRequestRequest,
): Promise<void> {
  await sendWorkloadMutation(
    accessToken,
    `/teams/${encodeURIComponent(teamId)}/workload/requests/${encodeURIComponent(requestId)}`,
    input,
    'PATCH',
  )
}

/**
 * Creates a resource assignment for a Team member.
 *
 * @param accessToken - Authenticated Workspace access token.
 * @param teamId - Team receiving the assignment.
 * @param input - Assignment details and optimistic-concurrency value.
 */
export async function createWorkloadAssignment(
  accessToken: string,
  teamId: string,
  input: CreateWorkloadAssignmentRequest,
): Promise<void> {
  await sendWorkloadMutation(
    accessToken,
    `/teams/${encodeURIComponent(teamId)}/workload/assignments`,
    input,
    'POST',
  )
}

/**
 * Updates a resource assignment after a drag/drop or explicit edit.
 *
 * @param accessToken - Authenticated Workspace access token.
 * @param teamId - Team containing the assignment.
 * @param assignmentId - Assignment being changed.
 * @param input - Changed fields and optimistic-concurrency values.
 */
export async function updateWorkloadAssignment(
  accessToken: string,
  teamId: string,
  assignmentId: string,
  input: UpdateWorkloadAssignmentRequest,
): Promise<void> {
  await sendWorkloadMutation(
    accessToken,
    `/teams/${encodeURIComponent(teamId)}/workload/assignments/${encodeURIComponent(assignmentId)}`,
    input,
    'PATCH',
  )
}

/**
 * Calculates a proposed resource assignment without persisting it.
 *
 * @param accessToken - Authenticated Workspace access token.
 * @param teamId - Team used for the preview.
 * @param input - Proposed assignment and snapshot range.
 * @returns A workload snapshot containing the proposed assignment.
 */
export async function previewWorkloadAssignment(
  accessToken: string,
  teamId: string,
  input: WorkloadWhatIfRequest,
): Promise<WorkloadSnapshot> {
  const response = await fetch(
    `${workloadApiBaseUrl}/teams/${encodeURIComponent(teamId)}/workload/what-if`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(input),
    },
  )
  const data = await readJson(response)
  if (!response.ok) throw new WorkloadApiError(response.status, readErrorMessage(data))
  if (!isWorkloadSnapshot(data)) throw new WorkloadApiError(502, 'Workload response is invalid.')
  return data
}

/** Sends a JSON workload mutation and maps its error response consistently. */
async function sendWorkloadMutation(
  accessToken: string,
  path: string,
  body: unknown,
  method: 'PATCH' | 'POST' | 'PUT' = 'PUT',
): Promise<void> {
  const response = await fetch(`${workloadApiBaseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  const data = await readJson(response)
  if (!response.ok) throw new WorkloadApiError(response.status, readErrorMessage(data))
}

/** Checks whether a response has the minimum workload snapshot shape. */
function isWorkloadSnapshot(value: unknown): value is WorkloadSnapshot {
  if (!isRecord(value) || value.schemaVersion !== CAPACITY_PLANNING_SCHEMA_VERSION ||
    typeof value.workspaceId !== 'string' || typeof value.teamId !== 'string' ||
    !isIsoDate(value.fromDate) || !isIsoDate(value.toDate) || value.fromDate > value.toDate ||
    !Array.isArray(value.members) || !Array.isArray(value.requests) || !Array.isArray(value.assignments) ||
    !isNonNegativeSafeInteger(value.redactedAssignmentCount) ||
    !isNonNegativeSafeInteger(value.redactedRequestCount) ||
    (value.unassignedRequestMinutes !== undefined && !(isRecord(value.unassignedRequestMinutes) &&
      Object.values(value.unassignedRequestMinutes).every(isNonNegativeSafeInteger))) ||
    !isNonNegativeSafeInteger(value.revision) || typeof value.generatedAt !== 'string' ||
    (value.granularity !== 'day' && value.granularity !== 'week' && value.granularity !== 'month')) return false
  return value.members.every((member): member is WorkloadMemberSummary => isRecord(member) &&
    typeof member.memberId === 'string' &&
    typeof member.timeZone === 'string' &&
    (member.effectiveTimeZone === undefined || typeof member.effectiveTimeZone === 'string') &&
    (member.calendarSource === undefined || isWorkloadCalendarSource(member.calendarSource)) &&
    Array.isArray(member.skills) && member.skills.every((skill) => typeof skill === 'string') &&
    isWorkingSchedule(member.schedule) &&
    Array.isArray(member.holidays) && member.holidays.every(isWorkloadHoliday) &&
    typeof member.profileRevision === 'number' &&
    Number.isSafeInteger(member.profileRevision) && member.profileRevision >= 0 &&
    Array.isArray(member.timeOff) && member.timeOff.every(isWorkloadTimeOff) &&
    Array.isArray(member.cells) && member.cells.every(isWorkloadCell) &&
    (member.tentativeAssignmentCells === undefined || (isRecord(member.tentativeAssignmentCells) &&
      Object.values(member.tentativeAssignmentCells).every((minutes) =>
        Array.isArray(minutes) && minutes.every(isNonNegativeSafeInteger)))) &&
    (member.approvedAbsences === undefined ||
      (Array.isArray(member.approvedAbsences) && member.approvedAbsences.every(isWorkloadAbsence))) &&
    isNonNegativeSafeInteger(member.capacityMinutes) &&
    isNonNegativeSafeInteger(member.allocatedMinutes) &&
    isNonNegativeSafeInteger(member.plannedEffortMinutes) &&
    isNonNegativeSafeInteger(member.actualMinutes) &&
    isNonNegativeSafeInteger(member.remainingEffortMinutes) &&
    typeof member.overloaded === 'boolean') &&
    value.requests.every(isResourceRequest) && value.assignments.every(isResourceAssignment) &&
    (value.viewer === undefined || (isRecord(value.viewer) &&
      typeof value.viewer.memberId === 'string' && typeof value.viewer.canManage === 'boolean'))
}

/** Checks one time-off row returned in a member summary. */
function isWorkloadTimeOff(value: unknown): value is WorkloadTimeOff {
  if (!isRecord(value)) return false
  return typeof value.id === 'string' && isIsoDate(value.fromDate) && isIsoDate(value.toDate) &&
    value.fromDate <= value.toDate &&
    (value.minutesPerDay === undefined || isNonNegativeSafeInteger(value.minutesPerDay)) &&
    (value.reason === undefined || typeof value.reason === 'string') &&
    (value.status === 'planned' || value.status === 'approved' || value.status === 'rejected' || value.status === 'canceled') &&
    (value.submittedAt === undefined || typeof value.submittedAt === 'string') &&
    (value.reviewedBy === undefined || typeof value.reviewedBy === 'string') &&
    (value.reviewedAt === undefined || typeof value.reviewedAt === 'string') &&
    isPositiveSafeInteger(value.revision)
}

/**
 * Checks one approved absence returned with a member row.
 *
 * @param value - Unknown JSON value.
 * @returns Whether the value has dates, minutes, and working days away.
 */
function isWorkloadAbsence(value: unknown): value is WorkloadAbsence {
  return isRecord(value) &&
    typeof value.fromDate === 'string' && typeof value.toDate === 'string' &&
    isNonNegativeSafeInteger(value.minutes) &&
    Array.isArray(value.days) && value.days.every((day) =>
      isRecord(day) && typeof day.date === 'string' && isNonNegativeSafeInteger(day.minutes))
}

/** Checks the required numeric and date fields of one workload cell. */
function isWorkloadCell(value: unknown): boolean {
  if (!isRecord(value)) return false
  return isIsoDate(value.fromDate) && isIsoDate(value.toDate) && value.fromDate <= value.toDate &&
    typeof value.label === 'string' &&
    isNonNegativeSafeInteger(value.capacityMinutes) &&
    isNonNegativeSafeInteger(value.pendingTimeOffMinutes) &&
    isNonNegativeSafeInteger(value.allocatedMinutes) &&
    isNonNegativeSafeInteger(value.tentativeAllocatedMinutes) &&
    isNonNegativeSafeInteger(value.plannedEffortMinutes) &&
    isNonNegativeSafeInteger(value.actualMinutes) &&
    isNonNegativeSafeInteger(value.remainingEffortMinutes) &&
    isNonNegativeSafeInteger(value.utilizationPercent) &&
    typeof value.varianceMinutes === 'number' && Number.isSafeInteger(value.varianceMinutes) &&
    isCellStatus(value.status) &&
    (value.workspaceCapacityMinutes === undefined || isNonNegativeSafeInteger(value.workspaceCapacityMinutes)) &&
    (value.workspaceAllocatedMinutes === undefined || isNonNegativeSafeInteger(value.workspaceAllocatedMinutes)) &&
    isCellStatus(value.workspaceStatus, true)
}

/**
 * Checks a cell status, allowing it to be absent when `optional` is set.
 *
 * @param value - Value from a response.
 * @param optional - Whether an absent status is accepted.
 * @returns Whether the value is a known status, or absent and allowed to be.
 */
export function isCellStatus(value: unknown, optional = false): boolean {
  if (value === undefined) return optional
  return value === 'under' || value === 'balanced' || value === 'over' || value === 'unavailable'
}

/** Checks one resource request returned by a workload snapshot. */
function isResourceRequest(value: unknown): boolean {
  if (!isRecord(value)) return false
  return typeof value.id === 'string' && typeof value.workspaceId === 'string' && typeof value.teamId === 'string' &&
    (value.projectId === undefined || typeof value.projectId === 'string') &&
    typeof value.title === 'string' && (value.role === undefined || typeof value.role === 'string') &&
    Array.isArray(value.skillIds) && value.skillIds.every((skill) => typeof skill === 'string') &&
    isIsoDate(value.fromDate) && isIsoDate(value.toDate) && value.fromDate <= value.toDate &&
    isNonNegativeSafeInteger(value.requestedMinutes) && typeof value.confidential === 'boolean' &&
    (value.status === 'open' || value.status === 'partially-filled' || value.status === 'filled' || value.status === 'canceled') &&
    isPositiveSafeInteger(value.revision) && typeof value.createdAt === 'string' && typeof value.updatedAt === 'string'
}

/** Checks one resource assignment returned by a workload snapshot. */
function isResourceAssignment(value: unknown): boolean {
  if (!isRecord(value)) return false
  return typeof value.id === 'string' && typeof value.workspaceId === 'string' && typeof value.teamId === 'string' &&
    (value.requestId === undefined || typeof value.requestId === 'string') &&
    (value.projectId === undefined || typeof value.projectId === 'string') &&
    (value.workItemId === undefined || typeof value.workItemId === 'string') &&
    (value.cycleId === undefined || typeof value.cycleId === 'string') &&
    (value.recurringWorkId === undefined || typeof value.recurringWorkId === 'string') &&
    typeof value.memberId === 'string' && (value.role === undefined || typeof value.role === 'string') &&
    Array.isArray(value.skillIds) && value.skillIds.every((skill) => typeof skill === 'string') &&
    isIsoDate(value.fromDate) && isIsoDate(value.toDate) && value.fromDate <= value.toDate &&
    isNonNegativeSafeInteger(value.allocationMinutes) && isNonNegativeSafeInteger(value.plannedEffortMinutes) &&
    typeof value.confidential === 'boolean' &&
    (value.status === 'tentative' || value.status === 'confirmed' || value.status === 'canceled') &&
    isPositiveSafeInteger(value.revision) && typeof value.createdAt === 'string' && typeof value.updatedAt === 'string'
}

/** Checks the seven-day working schedule included in a member summary. */
function isWorkingSchedule(value: unknown): value is WorkingSchedule {
  if (!isRecord(value)) return false
  return ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].every((day) => {
    const entry = value[day]
    return isRecord(entry) && typeof entry.enabled === 'boolean' &&
      typeof entry.minutes === 'number' && Number.isSafeInteger(entry.minutes) && entry.minutes >= 0
  })
}

/** Checks one holiday value at the workload API boundary. */
function isWorkloadHoliday(value: unknown): value is WorkloadHoliday {
  return isRecord(value) && typeof value.date === 'string' &&
    (value.label === undefined || typeof value.label === 'string')
}

/**
 * Checks a non-negative safe integer at the workload API boundary.
 *
 * @param value - Value from a response.
 * @returns Whether the value is a non-negative safe integer.
 */
export function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Checks a positive safe integer at the workload API boundary. */
function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/**
 * Checks a Gregorian calendar date at the workload API boundary.
 *
 * @param value - Value from a response.
 * @returns Whether the value is a `YYYY-MM-DD` date that exists.
 */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false
  const parsed = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value
}

/**
 * Reads a safe API error message.
 *
 * @param value - Error response body.
 * @returns The server message, or a generic one.
 */
export function readErrorMessage(value: unknown): string {
  return typeof value === 'object' && value !== null &&
    'message' in value && typeof value.message === 'string'
    ? value.message
    : 'Workload data could not be loaded.'
}

/**
 * Reads a JSON response body without assuming its runtime shape.
 *
 * @param response - Fetch response.
 * @returns The parsed body.
 */
export async function readJson(response: Response): Promise<unknown> {
  const text = await response.text()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    return {}
  }
}
