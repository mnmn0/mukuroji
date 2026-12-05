import {
  isWeeklyReportDate,
  TIME_ENTRY_CANDIDATE_SOURCES,
  type TimeEntryCandidate,
  type TimeEntryCandidates,
  type TimeEntryCandidateSource,
} from '@mukuroji/contracts'
import { isRecord } from '../../../shared/api/jsonValidation'
import { createInvalidTimeTrackingResponseError, requestTimeTrackingJson, timeTrackingApiBaseUrl } from './timeTrackingRequest'

/**
 * Reads time the caller has not recorded yet, suggested from their own status changes and
 * comments on Work Items. Candidates are computed on every read and never stored.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param period - Inclusive start and exclusive end as ISO 8601 instants, at most 31 days apart, and the timezone that splits days.
 * @returns Candidates by date, then Team and Work Item, and whether every action was read.
 */
export async function getMyTimeEntryCandidates(
  accessToken: string,
  period: { from: string; to: string; timeZone: string },
): Promise<TimeEntryCandidates> {
  const query = new URLSearchParams({ from: period.from, to: period.to, timeZone: period.timeZone })
  const data = await requestTimeTrackingJson(`${timeTrackingApiBaseUrl}/time-tracking/my-candidates?${query.toString()}`, accessToken)
  if (!isRecord(data) || typeof data.timeZone !== 'string' || typeof data.complete !== 'boolean' || !Array.isArray(data.candidates)) {
    throw createInvalidTimeTrackingResponseError('Time entry candidates')
  }
  const candidates: TimeEntryCandidate[] = []
  for (const value of data.candidates) {
    const candidate = readCandidate(value)
    if (!candidate) throw createInvalidTimeTrackingResponseError('Time entry candidates')
    candidates.push(candidate)
  }
  return { timeZone: data.timeZone, candidates, complete: data.complete }
}

/**
 * Reads one candidate of the response. A source of a kind this client does not know, such as one
 * a newer server adds, is dropped, since the candidate stands either way.
 *
 * @param value - Untrusted candidate.
 * @returns The candidate, or undefined when it is malformed.
 */
function readCandidate(value: unknown): TimeEntryCandidate | undefined {
  if (
    !isRecord(value) || typeof value.id !== 'string' || typeof value.teamId !== 'string' ||
    typeof value.workItemId !== 'string' || !isWeeklyReportDate(value.date) ||
    typeof value.minutes !== 'number' || !Number.isInteger(value.minutes) || value.minutes <= 0 ||
    !Array.isArray(value.sources)
  ) {
    return undefined
  }
  const sent = value.sources
  const sources: TimeEntryCandidateSource[] = TIME_ENTRY_CANDIDATE_SOURCES.filter((source) => sent.includes(source))
  return { id: value.id, teamId: value.teamId, workItemId: value.workItemId, date: value.date, minutes: value.minutes, sources }
}
