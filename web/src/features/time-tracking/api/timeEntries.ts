import {
  readTimeEntryPolicyWarning,
  type TimeEntry,
  type TimeEntryCategory,
  type TimeEntryHistory,
  type TimeEntryPolicyWarning,
  type TimeEntryStatus,
} from '@mukuroji/contracts'
import { isRecord, isStringArray } from '../../../shared/api/jsonValidation'
import { createMutationHeaders, type MutationRequestContext } from '../../../shared/api/mutationHeaders'
import {
  createInvalidTimeTrackingResponseError,
  createTeamTimeTrackingUrl,
  requestTimeTrackingJson,
} from './timeTrackingRequest'
import { sortTimeEntries } from '../model/timeEntryLifecycle'
import { readTimeEntries, readTimeEntry, readTimeEntryHistory } from './timeTrackingValidation'

/** Filters of a time entry list request. */
export type ListTimeEntriesInput = {
  /** Inclusive range start as an ISO 8601 instant. */
  from: string
  /** Exclusive range end as an ISO 8601 instant. */
  to: string
  /** Member whose entries are read; managers may read another member, others always read their own. */
  userId?: string
  /** Lifecycle state to keep. */
  status?: TimeEntryStatus
  /** Work Item whose entries are read. */
  workItemId?: string
}

/** Fields of a manual time entry. */
export type TimeEntryDraftInput = {
  /** Canonical Work Item the time was spent on. */
  workItemId: string
  /** Inclusive interval start as an ISO 8601 instant. */
  startAt: string
  /** Exclusive interval end as an ISO 8601 instant. */
  endAt: string
  /** Optional explanation; an empty string clears it on update. */
  description: string
  /** Whether the interval is chargeable. */
  billable: boolean
}

/** Fields of time on a Work Item entered as a date and minutes, without times of day. */
export type WorkItemDayTimeEntryInput = {
  /** Canonical Work Item the time was spent on. */
  workItemId: string
  /** Local work date as `YYYY-MM-DD`. */
  date: string
  /** Worked minutes within the date. */
  minutes: number
  /** IANA timezone that defines the local date. */
  timeZone: string
  /** Whether the time is chargeable. */
  billable: boolean
}

/** Fields of indirect work, such as a meeting: time without a Work Item, entered as a date and minutes. */
export type IndirectTimeEntryInput = {
  /** Work category, which names the indirect work. */
  category: TimeEntryCategory
  /** Project the time belongs to; omitted for Team-level work. */
  projectId?: string
  /** Local work date as `YYYY-MM-DD`. */
  date: string
  /** Worked minutes within the date. */
  minutes: number
  /** IANA timezone that defines the local date. */
  timeZone: string
  /** Optional explanation; an empty string clears it on update. */
  description: string
  /** Whether the time is chargeable. */
  billable: boolean
  /**
   * `true` when editing an entry recorded with start and end times whose date and hours were left
   * unchanged: the update then keeps its interval instead of turning it into a date-and-minutes
   * entry, and `date` and `minutes` are not sent. Ignored on creation.
   */
  keepRecordedInterval?: true
}

/** Single-entry lifecycle action. */
export type TimeEntryTransitionAction = 'submit' | 'approve' | 'reject' | 'lock' | 'return'

/** Lifecycle action that can be applied to every eligible entry of a period. */
export type TimesheetTransitionAction = Exclude<TimeEntryTransitionAction, 'return'>

/** Result of a period-wide lifecycle action. */
export type TimesheetTransitionResult = {
  /** Number of entries that changed state. */
  count: number
  /** Entries that could not change state and need a later retry. */
  failedEntryIds: string[]
  /** Whether some eligible entries failed. */
  partialFailure: boolean
  /** Entries that changed state. */
  entries: TimeEntry[]
}

/** Entries of a period, with whether every matching entry was read. */
export type TimeEntryListResult = {
  /** Entries ordered by start time. */
  entries: TimeEntry[]
  /** False when the period holds more entries than the client reads, so the list is partial. */
  complete: boolean
}

/** Largest page the list endpoint returns. */
const timeEntryPageSize = 500

/** Most pages read for one period before the list is reported as partial. */
const maxTimeEntryPages = 20

/**
 * Lists every time entry of a Team that overlaps a period.
 *
 * The endpoint returns at most one page of entries, earliest start first, with no cursor. A full
 * page continues from the start of its last entry; entries that overlap that instant come back
 * again and are skipped by identifier. The list is reported as partial when a page brings nothing
 * new or the page budget runs out, so callers never present it as the whole period.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param teamId - Team that owns the entries.
 * @param input - Period and filters.
 * @returns Entries ordered by start time and whether the list is complete.
 */
export async function listTimeEntries(
  accessToken: string,
  teamId: string,
  input: ListTimeEntriesInput,
): Promise<TimeEntryListResult> {
  const entries = new Map<string, TimeEntry>()
  let from = input.from
  for (let page = 0; page < maxTimeEntryPages; page += 1) {
    const pageEntries = await listTimeEntryPage(accessToken, teamId, { ...input, from })
    const sizeBefore = entries.size
    for (const entry of pageEntries) entries.set(entry.id, entry)
    if (pageEntries.length < timeEntryPageSize) return { entries: sortTimeEntries([...entries.values()]), complete: true }
    const nextFrom = pageEntries.at(-1)?.startAt
    if (entries.size === sizeBefore || !nextFrom || !(Date.parse(nextFrom) > Date.parse(from))) break
    from = nextFrom
  }
  return { entries: sortTimeEntries([...entries.values()]), complete: false }
}

/**
 * Reads one page of time entries.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param teamId - Team that owns the entries.
 * @param input - Period and filters.
 * @returns Entries ordered by start time.
 */
async function listTimeEntryPage(
  accessToken: string,
  teamId: string,
  input: ListTimeEntriesInput,
): Promise<TimeEntry[]> {
  const query = new URLSearchParams({ from: input.from, to: input.to, limit: String(timeEntryPageSize) })
  if (input.userId) query.set('userId', input.userId)
  if (input.status) query.set('status', input.status)
  if (input.workItemId) query.set('workItemId', input.workItemId)
  const data = await requestTimeTrackingJson(
    createTeamTimeTrackingUrl(teamId, `/time-entries?${query.toString()}`),
    accessToken,
  )
  const entries = isRecord(data) ? readTimeEntries(data.entries) : undefined
  if (!entries) throw createInvalidTimeTrackingResponseError('Time entry list')
  return entries
}

/**
 * Creates a manual draft entry.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param teamId - Team that owns the Work Item.
 * @param input - Entry fields.
 * @param context - Mutation identity shared by retries.
 * @returns Created draft and the Team checks it broke.
 */
export async function createTimeEntry(
  accessToken: string,
  teamId: string,
  input: TimeEntryDraftInput,
  context: MutationRequestContext,
): Promise<SavedTimeEntry> {
  const description = input.description.trim()
  const data = await requestTimeTrackingJson(createTeamTimeTrackingUrl(teamId, '/time-entries'), accessToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...createMutationHeaders(context) },
    body: JSON.stringify({
      workItemId: input.workItemId,
      startAt: input.startAt,
      endAt: input.endAt,
      ...(description ? { description } : {}),
      billable: input.billable,
    }),
  })
  return readSavedEntryEnvelope(data, 'Time entry creation')
}

/**
 * Records time on a Work Item as a draft of a date and minutes, which the server stores from
 * local midnight and marks `durationOnly`.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param teamId - Team that owns the Work Item.
 * @param input - Work Item, date, minutes, and timezone.
 * @param context - Mutation identity shared by retries.
 * @returns Created draft and the Team checks it broke.
 */
export async function createWorkItemDayTimeEntry(
  accessToken: string,
  teamId: string,
  input: WorkItemDayTimeEntryInput,
  context: MutationRequestContext,
): Promise<SavedTimeEntry> {
  const data = await requestTimeTrackingJson(createTeamTimeTrackingUrl(teamId, '/time-entries'), accessToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...createMutationHeaders(context) },
    body: JSON.stringify({
      workItemId: input.workItemId,
      date: input.date,
      minutes: input.minutes,
      timeZone: input.timeZone,
      billable: input.billable,
    }),
  })
  return readSavedEntryEnvelope(data, 'Time entry creation')
}

/**
 * Edits a draft or rejected entry with optimistic concurrency.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param entry - Entry being edited, whose revision is expected.
 * @param input - Replacement fields.
 * @param context - Mutation identity shared by retries.
 * @returns Updated entry and the Team checks its new time broke.
 */
export async function updateTimeEntry(
  accessToken: string,
  entry: Pick<TimeEntry, 'id' | 'revision' | 'teamId'>,
  input: TimeEntryDraftInput,
  context: MutationRequestContext,
): Promise<SavedTimeEntry> {
  const description = input.description.trim()
  const data = await requestTimeTrackingJson(
    createTeamTimeTrackingUrl(entry.teamId, `/time-entries/${encodeURIComponent(entry.id)}`),
    accessToken,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...createMutationHeaders(context) },
      body: JSON.stringify({
        expectedRevision: entry.revision,
        workItemId: input.workItemId,
        startAt: input.startAt,
        endAt: input.endAt,
        description: description || null,
        billable: input.billable,
      }),
    },
  )
  return readSavedEntryEnvelope(data, 'Time entry update')
}

/**
 * Records indirect work as a draft entry without a Work Item.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param teamId - Team the time belongs to.
 * @param input - Category, Project, date, and minutes.
 * @param context - Mutation identity shared by retries.
 * @returns Created draft and the Team checks it broke.
 */
export async function createIndirectTimeEntry(
  accessToken: string,
  teamId: string,
  input: IndirectTimeEntryInput,
  context: MutationRequestContext,
): Promise<SavedTimeEntry> {
  const description = input.description.trim()
  const data = await requestTimeTrackingJson(createTeamTimeTrackingUrl(teamId, '/time-entries'), accessToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...createMutationHeaders(context) },
    body: JSON.stringify({
      category: input.category,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      date: input.date,
      minutes: input.minutes,
      timeZone: input.timeZone,
      ...(description ? { description } : {}),
      billable: input.billable,
    }),
  })
  return readSavedEntryEnvelope(data, 'Indirect time entry creation')
}

/**
 * Edits a draft or rejected indirect-work entry. The entry becomes a date-and-minutes entry unless
 * `input.keepRecordedInterval` keeps its recorded start and end.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param entry - Entry being edited, whose revision is expected.
 * @param input - Replacement fields.
 * @param context - Mutation identity shared by retries.
 * @returns Updated entry and the Team checks its new time broke.
 */
export async function updateIndirectTimeEntry(
  accessToken: string,
  entry: Pick<TimeEntry, 'id' | 'revision' | 'teamId'>,
  input: IndirectTimeEntryInput,
  context: MutationRequestContext,
): Promise<SavedTimeEntry> {
  const description = input.description.trim()
  const data = await requestTimeTrackingJson(
    createTeamTimeTrackingUrl(entry.teamId, `/time-entries/${encodeURIComponent(entry.id)}`),
    accessToken,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...createMutationHeaders(context) },
      body: JSON.stringify({
        expectedRevision: entry.revision,
        category: input.category,
        projectId: input.projectId ?? null,
        ...(input.keepRecordedInterval ? {} : { date: input.date, minutes: input.minutes, timeZone: input.timeZone }),
        description: description || null,
        billable: input.billable,
      }),
    },
  )
  return readSavedEntryEnvelope(data, 'Indirect time entry update')
}

/**
 * Deletes the member's own draft or rejected entry.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param entry - Entry to delete, whose revision is expected.
 * @param context - Mutation identity shared by retries.
 */
export async function deleteTimeEntry(
  accessToken: string,
  entry: Pick<TimeEntry, 'id' | 'revision' | 'teamId'>,
  context: MutationRequestContext,
): Promise<void> {
  const query = new URLSearchParams({ expectedRevision: String(entry.revision) })
  await requestTimeTrackingJson(
    createTeamTimeTrackingUrl(entry.teamId, `/time-entries/${encodeURIComponent(entry.id)}?${query.toString()}`),
    accessToken,
    { method: 'DELETE', headers: createMutationHeaders(context) },
  )
}

/**
 * Applies one lifecycle action to one entry.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param entry - Entry whose revision is expected.
 * @param action - Lifecycle action.
 * @param context - Mutation identity shared by retries.
 * @param reason - Rejection or return reason.
 * @returns Entry in its new state.
 */
export async function transitionTimeEntry(
  accessToken: string,
  entry: Pick<TimeEntry, 'id' | 'revision' | 'teamId'>,
  action: TimeEntryTransitionAction,
  context: MutationRequestContext,
  reason?: string,
): Promise<TimeEntry> {
  const trimmedReason = reason?.trim()
  const data = await requestTimeTrackingJson(
    createTeamTimeTrackingUrl(entry.teamId, `/time-entries/${encodeURIComponent(entry.id)}/${action}`),
    accessToken,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...createMutationHeaders(context) },
      body: JSON.stringify({
        expectedRevision: entry.revision,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      }),
    },
  )
  return readEntryEnvelope(data, 'Time entry transition')
}

/**
 * Applies a lifecycle action to every eligible entry in a period.
 *
 * Submit covers the caller's own draft and rejected entries; approve and reject cover submitted
 * entries; lock covers approved entries. Entries that fail are listed for a later retry.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param teamId - Team that owns the entries.
 * @param action - Lifecycle action.
 * @param period - Inclusive start and exclusive end as ISO 8601 instants.
 * @param context - Mutation identity shared by retries.
 * @returns Changed entries and the entries that still need a retry.
 */
export async function transitionTimesheet(
  accessToken: string,
  teamId: string,
  action: TimesheetTransitionAction,
  period: { from: string; to: string },
  context: MutationRequestContext,
): Promise<TimesheetTransitionResult> {
  const data = await requestTimeTrackingJson(createTeamTimeTrackingUrl(teamId, `/timesheet/${action}`), accessToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...createMutationHeaders(context) },
    body: JSON.stringify({ from: period.from, to: period.to }),
  })
  const entries = isRecord(data) ? readTimeEntries(data.entries) : undefined
  if (
    !isRecord(data) || !entries || typeof data.count !== 'number' ||
    !isStringArray(data.failedEntryIds) || typeof data.partialFailure !== 'boolean'
  ) {
    throw createInvalidTimeTrackingResponseError('Timesheet transition')
  }
  return { count: data.count, failedEntryIds: data.failedEntryIds, partialFailure: data.partialFailure, entries }
}

/**
 * Reads the immutable lifecycle history of one entry.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param teamId - Team that owns the entry.
 * @param entryId - Entry identifier.
 * @returns History records in the order the API returns them.
 */
export async function listTimeEntryHistory(
  accessToken: string,
  teamId: string,
  entryId: string,
): Promise<TimeEntryHistory[]> {
  const data = await requestTimeTrackingJson(
    createTeamTimeTrackingUrl(teamId, `/time-entries/${encodeURIComponent(entryId)}/history`),
    accessToken,
  )
  const history = isRecord(data) && Array.isArray(data.history) ? data.history.map(readTimeEntryHistory) : undefined
  if (!history || history.some((record) => record === undefined)) {
    throw createInvalidTimeTrackingResponseError('Time entry history')
  }
  return history.filter((record) => record !== undefined)
}

/** A saved entry with the checks it broke in a Team that only warns about them. */
export type SavedTimeEntry = {
  /** Saved entry. */
  entry: TimeEntry
  /** Broken checks; empty when there are none. */
  warnings: TimeEntryPolicyWarning[]
}

/**
 * Reads a saved entry and its warnings. Warnings of a kind this client does not know are dropped,
 * since the entry was saved either way.
 *
 * @param data - Response body.
 * @param subject - Operation name used in the error.
 * @returns The entry and its known warnings.
 */
function readSavedEntryEnvelope(data: unknown, subject: string): SavedTimeEntry {
  const entry = readEntryEnvelope(data, subject)
  const rawWarnings = isRecord(data) && Array.isArray(data.warnings) ? data.warnings : []
  return {
    entry,
    warnings: rawWarnings.flatMap((warning) => {
      const known = readTimeEntryPolicyWarning(warning)
      return known ? [known] : []
    }),
  }
}

/**
 * Reads the `{ entry }` envelope of an entry mutation.
 *
 * @param data - Untrusted response body.
 * @param subject - Endpoint subject for the error message.
 * @returns Validated entry.
 */
function readEntryEnvelope(data: unknown, subject: string): TimeEntry {
  const entry = isRecord(data) ? readTimeEntry(data.entry) : undefined
  if (!entry) throw createInvalidTimeTrackingResponseError(subject)
  return entry
}
