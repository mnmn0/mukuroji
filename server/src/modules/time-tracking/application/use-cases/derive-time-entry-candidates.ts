import { createHash } from 'node:crypto'
import {
  TIME_ENTRY_CANDIDATE_DAY_MINUTES,
  TIME_ENTRY_CANDIDATE_MAX_MINUTES,
  TIME_ENTRY_CANDIDATE_SOURCES,
  TIME_ENTRY_CANDIDATE_STEP_MINUTES,
  type TimeEntryCandidate,
  type TimeEntryCandidateSource,
} from '@mukuroji/contracts'

/** One action the member took on a Work Item, read from their own audit timeline. */
export type OwnWorkItemAction = {
  /** Team the Work Item belongs to. */
  teamId: string
  /** Work Item the action changed. */
  workItemId: string
  /** ISO 8601 instant of the action. */
  occurredAt: string
  /** Kind of action. */
  source: TimeEntryCandidateSource
}

/** Minutes the member already recorded on one local date. */
export type RecordedDayMinutes = {
  /** Local date as `YYYY-MM-DD`. */
  date: string
  /** Team the entry is stored in. */
  teamId: string
  /** Work Item of the entry; absent for indirect work. */
  workItemId?: string
  /** Minutes the entry adds to the date. */
  minutes: number
}

/** Input of the candidate derivation. */
export type DeriveTimeEntryCandidatesInput = {
  /** The member's own actions in the period. */
  actions: readonly OwnWorkItemAction[]
  /** Time the member already recorded in the period, split by local date. */
  recorded: readonly RecordedDayMinutes[]
  /** IANA timezone that defines the days. */
  timeZone: string
}

/** Actions of one Work Item on one local date. */
type DayWorkItemActions = {
  /** Local date. */
  date: string
  /** Team of the Work Item. */
  teamId: string
  /** Work Item. */
  workItemId: string
  /** Epoch milliseconds of the actions. */
  times: number[]
  /** Kinds of action seen. */
  sources: Set<TimeEntryCandidateSource>
}

/**
 * Suggests time for each Work Item the member acted on during a day, so the member confirms time
 * instead of typing it.
 *
 * A Work Item gets the span from its first to its last action that day, rounded up to the step,
 * at least one step and at most `TIME_ENTRY_CANDIDATE_MAX_MINUTES`. A Work Item the member already
 * recorded time against that day gets no candidate. When the candidates and the recorded time of a
 * day exceed `TIME_ENTRY_CANDIDATE_DAY_MINUTES`, the candidates shrink in proportion, in whole
 * steps, and a candidate that shrinks to nothing is dropped.
 *
 * @param input - Actions, recorded time, and timezone.
 * @returns Candidates ordered by date, Team, and Work Item.
 */
export function deriveTimeEntryCandidates(input: DeriveTimeEntryCandidatesInput): TimeEntryCandidate[] {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: input.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  const groups = new Map<string, DayWorkItemActions>()
  for (const action of input.actions) {
    const time = Date.parse(action.occurredAt)
    if (!Number.isFinite(time)) continue
    const date = formatter.format(time)
    const key = groupKey(date, action.teamId, action.workItemId)
    const group = groups.get(key) ?? {
      date,
      teamId: action.teamId,
      workItemId: action.workItemId,
      times: [],
      sources: new Set<TimeEntryCandidateSource>(),
    }
    group.times.push(time)
    group.sources.add(action.source)
    groups.set(key, group)
  }

  const recordedKeys = new Set<string>()
  const recordedByDate = new Map<string, number>()
  for (const entry of input.recorded) {
    if (entry.minutes <= 0) continue
    if (entry.workItemId) recordedKeys.add(groupKey(entry.date, entry.teamId, entry.workItemId))
    recordedByDate.set(entry.date, (recordedByDate.get(entry.date) ?? 0) + entry.minutes)
  }

  const byDate = new Map<string, TimeEntryCandidate[]>()
  for (const [key, group] of groups) {
    if (recordedKeys.has(key)) continue
    const spanMinutes = (Math.max(...group.times) - Math.min(...group.times)) / 60_000
    const minutes = Math.min(
      TIME_ENTRY_CANDIDATE_MAX_MINUTES,
      Math.max(TIME_ENTRY_CANDIDATE_STEP_MINUTES, roundUpToStep(spanMinutes)),
    )
    const candidates = byDate.get(group.date) ?? []
    candidates.push({
      id: candidateId(group.date, group.teamId, group.workItemId),
      teamId: group.teamId,
      workItemId: group.workItemId,
      date: group.date,
      minutes,
      sources: TIME_ENTRY_CANDIDATE_SOURCES.filter((source) => group.sources.has(source)),
    })
    byDate.set(group.date, candidates)
  }

  const result: TimeEntryCandidate[] = []
  for (const [date, candidates] of byDate) {
    const available = TIME_ENTRY_CANDIDATE_DAY_MINUTES - (recordedByDate.get(date) ?? 0)
    result.push(...fitIntoDay(candidates, available))
  }
  return result.sort((left, right) =>
    left.date.localeCompare(right.date) ||
    left.teamId.localeCompare(right.teamId) ||
    left.workItemId.localeCompare(right.workItemId)
  )
}

/**
 * Shrinks a day's candidates in proportion so they fit the minutes left in the day.
 *
 * @param candidates - Candidates of one date.
 * @param available - Minutes left after recorded time.
 * @returns Candidates that fit, without any of zero minutes.
 */
function fitIntoDay(candidates: readonly TimeEntryCandidate[], available: number): TimeEntryCandidate[] {
  const total = candidates.reduce((sum, candidate) => sum + candidate.minutes, 0)
  if (total <= available) return [...candidates]
  if (available < TIME_ENTRY_CANDIDATE_STEP_MINUTES) return []
  const ratio = available / total
  return candidates
    .map((candidate) => ({ ...candidate, minutes: roundDownToStep(candidate.minutes * ratio) }))
    .filter((candidate) => candidate.minutes > 0)
}

/**
 * Rounds minutes up to the candidate step.
 *
 * @param minutes - Minutes to round.
 * @returns A multiple of the step.
 */
function roundUpToStep(minutes: number): number {
  return Math.ceil(minutes / TIME_ENTRY_CANDIDATE_STEP_MINUTES) * TIME_ENTRY_CANDIDATE_STEP_MINUTES
}

/**
 * Rounds minutes down to the candidate step.
 *
 * @param minutes - Minutes to round.
 * @returns A multiple of the step.
 */
function roundDownToStep(minutes: number): number {
  return Math.floor(minutes / TIME_ENTRY_CANDIDATE_STEP_MINUTES) * TIME_ENTRY_CANDIDATE_STEP_MINUTES
}

/**
 * Builds the grouping key of one Work Item on one date.
 *
 * @param date - Local date.
 * @param teamId - Team.
 * @param workItemId - Work Item.
 * @returns Key unique per date, Team, and Work Item.
 */
function groupKey(date: string, teamId: string, workItemId: string): string {
  return JSON.stringify([date, teamId, workItemId])
}

/**
 * Builds the stable identifier of a candidate, so confirming it twice records it once.
 *
 * @param date - Local date.
 * @param teamId - Team.
 * @param workItemId - Work Item.
 * @returns Identifier that does not reveal the inputs.
 */
function candidateId(date: string, teamId: string, workItemId: string): string {
  return `tec_${createHash('sha256').update(groupKey(date, teamId, workItemId)).digest('hex').slice(0, 32)}`
}
