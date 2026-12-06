import type { TimeEntryCandidate } from '@mukuroji/contracts'
import { useCallback, useRef, useState } from 'react'
import { getMyTimeEntryCandidates } from '../api/timeEntryCandidates'
import { createWorkItemDayTimeEntry, type SavedTimeEntry } from '../api/timeEntries'
import { TimeTrackingApiError } from '../api/timeTrackingRequest'
import { useRefreshTimeTrackingQueries } from './refreshTimeTrackingQueries'

/** A candidate to confirm, with the minutes the member settled on. */
export type TimeEntryCandidateConfirmation = {
  /** Candidate as read. */
  candidate: TimeEntryCandidate
  /** Minutes to record, the candidate's own or the member's change of them. */
  minutes: number
}

/** Outcome of confirming candidates. */
export type TimeEntryCandidateConfirmResult = {
  /** Draft entries recorded, in the order the candidates were given. */
  saved: SavedTimeEntry[]
  /** Candidates that were not recorded, with the error of each. */
  failures: Array<{
    /** Candidate not recorded. */
    candidate: TimeEntryCandidate
    /** Error of its request. */
    error: unknown
  }>
}

/** Most keys one candidate tries when the entries its earlier keys created were deleted or moved. */
const MAX_CANDIDATE_KEY_GENERATIONS = 20

/**
 * Builds the Idempotency-Key of a candidate. It is the same for every press, retry, tab, and
 * device, so the candidate is recorded once: a repeat replays the first result, and a repeat with
 * other minutes is refused while the first holds. When the member deleted or moved the draft a key created
 * and the candidate is offered again, the server refuses that key, and the next generation is used.
 *
 * @param candidate - Candidate to confirm.
 * @param generation - Generation of the key, from 1.
 * @returns The key.
 */
export function createTimeEntryCandidateIdempotencyKey(candidate: Pick<TimeEntryCandidate, 'id'>, generation = 1): string {
  return generation === 1 ? `time-entry-candidate:${candidate.id}` : `time-entry-candidate:${candidate.id}:${generation}`
}

/**
 * Tells whether the server refused a key because the entry it created was deleted or moved.
 *
 * @param error - Failure of a candidate request.
 * @returns True when the next key generation should be tried.
 */
function isStaleCreationReplay(error: unknown): boolean {
  return error instanceof TimeTrackingApiError && error.status === 409 && error.code === 'TimeEntryCreationReplayStale'
}

/**
 * Tells whether the server refused a key because it was used with other minutes.
 *
 * @param error - Failure of a candidate request.
 * @returns True when the key's first request had other minutes.
 */
function isReusedKey(error: unknown): boolean {
  return error instanceof TimeTrackingApiError && error.status === 409 && error.code === 'IdempotencyKeyConflict'
}

/**
 * Tells whether the server still offers a candidate. It offers none for a Work Item that already
 * has time that day, so an offered candidate means the entry an earlier key created is gone and a
 * new key records no second entry.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param timeZone - Timezone the candidates' dates were split in.
 * @param candidate - Candidate whose key was refused.
 * @returns Whether a fresh read still offers it.
 */
async function isStillOffered(accessToken: string, timeZone: string, candidate: TimeEntryCandidate): Promise<boolean> {
  // A day on each side covers the candidate's local day in any timezone.
  const day = Date.parse(`${candidate.date}T00:00:00.000Z`)
  const dayMilliseconds = 24 * 60 * 60 * 1000
  const read = await getMyTimeEntryCandidates(accessToken, {
    from: new Date(day - dayMilliseconds).toISOString(),
    to: new Date(day + 2 * dayMilliseconds).toISOString(),
    timeZone,
  })
  return read.candidates.some((offered) => offered.id === candidate.id)
}

/**
 * Records candidates as ordinary draft entries of a date and minutes, one request per candidate
 * and one after another, so the Team's daily checks see each in turn. A failed candidate does not
 * stop the rest.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param timeZone - Timezone the candidates' dates were split in.
 * @param confirmations - Candidates and their minutes.
 * @returns The entries recorded and the candidates that failed.
 */
export async function confirmTimeEntryCandidates(
  accessToken: string,
  timeZone: string,
  confirmations: readonly TimeEntryCandidateConfirmation[],
): Promise<TimeEntryCandidateConfirmResult> {
  const result: TimeEntryCandidateConfirmResult = { saved: [], failures: [] }
  for (const { candidate, minutes } of confirmations) {
    for (let generation = 1; ; generation += 1) {
      try {
        result.saved.push(await createWorkItemDayTimeEntry(
          accessToken,
          candidate.teamId,
          { workItemId: candidate.workItemId, date: candidate.date, minutes, timeZone, billable: false },
          { idempotencyKey: createTimeEntryCandidateIdempotencyKey(candidate, generation), correlationId: globalThis.crypto.randomUUID() },
        ))
        break
      } catch (error) {
        if (generation < MAX_CANDIDATE_KEY_GENERATIONS) {
          if (isStaleCreationReplay(error)) continue
          // A key first sent with other minutes is refused before the server can tell whether its
          // entry was deleted, so a fresh read of the candidates decides instead.
          if (isReusedKey(error) && await isStillOffered(accessToken, timeZone, candidate).catch(() => false)) continue
        }
        result.failures.push({ candidate, error })
        break
      }
    }
  }
  return result
}

/**
 * Confirms time candidates and then reads every time tracking query again once, so the new drafts
 * appear and their candidates leave. A press while a confirmation runs shares that run.
 *
 * @param accessToken - Bearer token, or undefined while signed out.
 * @returns Whether candidates are being confirmed, and the confirm action.
 */
export function useConfirmTimeEntryCandidates(accessToken: string | undefined) {
  const refresh = useRefreshTimeTrackingQueries()
  const [isConfirming, setConfirming] = useState(false)
  const running = useRef<Promise<TimeEntryCandidateConfirmResult> | undefined>(undefined)
  const confirm = useCallback((timeZone: string, confirmations: readonly TimeEntryCandidateConfirmation[]) => {
    if (running.current) return running.current
    if (!accessToken) return Promise.reject(new Error('A signed-in session is required.'))
    setConfirming(true)
    const run = (async () => {
      try {
        const result = await confirmTimeEntryCandidates(accessToken, timeZone, confirmations)
        await refresh()
        return result
      } finally {
        running.current = undefined
        setConfirming(false)
      }
    })()
    running.current = run
    return run
  }, [accessToken, refresh])
  return { isConfirming, confirm }
}
