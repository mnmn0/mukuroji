import type { TimeEntryCandidate } from '@mukuroji/contracts'
import { useCallback, useRef, useState } from 'react'
import { createWorkItemDayTimeEntry, type SavedTimeEntry } from '../api/timeEntries'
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

/**
 * Builds the Idempotency-Key of a candidate. It is the same for every press, retry, tab, and
 * device, so the candidate is recorded once: a repeat replays the first result, and a repeat with
 * other minutes is refused while the first holds.
 *
 * @param candidate - Candidate to confirm.
 * @returns The key.
 */
export function createTimeEntryCandidateIdempotencyKey(candidate: Pick<TimeEntryCandidate, 'id'>): string {
  return `time-entry-candidate:${candidate.id}`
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
    const idempotencyKey = createTimeEntryCandidateIdempotencyKey(candidate)
    try {
      result.saved.push(await createWorkItemDayTimeEntry(
        accessToken,
        candidate.teamId,
        { workItemId: candidate.workItemId, date: candidate.date, minutes, timeZone, billable: false },
        { idempotencyKey, correlationId: globalThis.crypto.randomUUID() },
      ))
    } catch (error) {
      result.failures.push({ candidate, error })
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
