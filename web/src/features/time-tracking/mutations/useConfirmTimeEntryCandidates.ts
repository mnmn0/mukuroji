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
 * Builds the Idempotency-Key of one confirmation of a candidate. The candidate's id stays the same
 * when the member deletes the draft it became and the candidate is offered again, so the key also
 * carries an attempt: a press or retry of the same attempt replays the first result, and a new
 * attempt records the regenerated candidate instead of replaying an entry that no longer exists.
 *
 * @param candidate - Candidate to confirm.
 * @param attempt - Identifier of this confirmation attempt.
 * @returns The key.
 */
export function createTimeEntryCandidateIdempotencyKey(candidate: Pick<TimeEntryCandidate, 'id'>, attempt: string): string {
  return `time-entry-candidate:${candidate.id}:${attempt}`
}

/**
 * Records candidates as ordinary draft entries of a date and minutes, one request per candidate
 * and one after another, so the Team's daily checks see each in turn. A failed candidate does not
 * stop the rest.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param timeZone - Timezone the candidates' dates were split in.
 * @param confirmations - Candidates and their minutes.
 * @param attemptOf - Attempt of each candidate's confirmation, part of its Idempotency-Key.
 * @returns The entries recorded and the candidates that failed.
 */
export async function confirmTimeEntryCandidates(
  accessToken: string,
  timeZone: string,
  confirmations: readonly TimeEntryCandidateConfirmation[],
  attemptOf: (candidate: TimeEntryCandidate) => string,
): Promise<TimeEntryCandidateConfirmResult> {
  const result: TimeEntryCandidateConfirmResult = { saved: [], failures: [] }
  for (const { candidate, minutes } of confirmations) {
    const idempotencyKey = createTimeEntryCandidateIdempotencyKey(candidate, attemptOf(candidate))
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

/** Attempts of candidate confirmations, kept for one page. */
export type TimeEntryCandidateAttempts = {
  /** Returns the candidate's current attempt, starting one when it has none. */
  attemptOf: (candidate: Pick<TimeEntryCandidate, 'id'>) => string
  /** Ends the attempt of every candidate the run recorded, keeping the attempts of the failed ones. */
  settle: (confirmations: readonly TimeEntryCandidateConfirmation[], result: TimeEntryCandidateConfirmResult) => void
}

/**
 * Creates the attempts of candidate confirmations. A candidate keeps its attempt until it is
 * recorded, so pressing again after a failure cannot record it twice; once recorded, the next
 * confirmation of the same candidate, offered again after its draft was deleted, starts a new one.
 *
 * @param createAttempt - Creates a new attempt identifier.
 * @returns The attempts.
 */
export function createTimeEntryCandidateAttempts(createAttempt: () => string = () => globalThis.crypto.randomUUID()): TimeEntryCandidateAttempts {
  const attempts = new Map<string, string>()
  return {
    attemptOf: (candidate) => {
      const known = attempts.get(candidate.id)
      if (known) return known
      const attempt = createAttempt()
      attempts.set(candidate.id, attempt)
      return attempt
    },
    settle: (confirmations, result) => {
      const failed = new Set(result.failures.map((failure) => failure.candidate.id))
      for (const { candidate } of confirmations) if (!failed.has(candidate.id)) attempts.delete(candidate.id)
    },
  }
}

/**
 * Confirms time candidates and then reads every time tracking query again once, so the new drafts
 * appear and their candidates leave. A press while a confirmation runs shares that run, and each
 * candidate's Idempotency-Key follows `createTimeEntryCandidateAttempts`.
 *
 * @param accessToken - Bearer token, or undefined while signed out.
 * @returns Whether candidates are being confirmed, and the confirm action.
 */
export function useConfirmTimeEntryCandidates(accessToken: string | undefined) {
  const refresh = useRefreshTimeTrackingQueries()
  const [isConfirming, setConfirming] = useState(false)
  const running = useRef<Promise<TimeEntryCandidateConfirmResult> | undefined>(undefined)
  const [attempts] = useState(createTimeEntryCandidateAttempts)
  const confirm = useCallback((timeZone: string, confirmations: readonly TimeEntryCandidateConfirmation[]) => {
    if (running.current) return running.current
    if (!accessToken) return Promise.reject(new Error('A signed-in session is required.'))
    setConfirming(true)
    const run = (async () => {
      try {
        const result = await confirmTimeEntryCandidates(accessToken, timeZone, confirmations, attempts.attemptOf)
        attempts.settle(confirmations, result)
        await refresh()
        return result
      } finally {
        running.current = undefined
        setConfirming(false)
      }
    })()
    running.current = run
    return run
  }, [accessToken, attempts, refresh])
  return { isConfirming, confirm }
}
