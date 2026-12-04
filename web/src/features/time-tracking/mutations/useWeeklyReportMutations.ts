import type { SubmitWeeklyReportRequest, WeeklyReportNotes } from '@mukuroji/contracts'
import { useCallback, useMemo, useRef, useState } from 'react'
import { createMutationFingerprint, createMutationRequestRunner } from '../../../shared/api/mutationHeaders'
import { saveWeeklyReportDraft, submitWeeklyReport } from '../api/weeklyReports'
import { TimeTrackingApiError } from '../api/timeTrackingRequest'
import type { WeeklyReportActionResult } from '../model/myWeekSubmission'
import {
  selectWeeklyReportSubmission,
  weeklyReportSubmissionContent,
  type PendingWeeklyReportSubmission,
} from './pendingWeeklyReportSubmission'
import { useRefreshTimeTrackingQueries } from './refreshTimeTrackingQueries'
import { createWeeklyReportDraftSaveQueue } from './weeklyReportDraftSaveQueue'

/** Saves and submits the signed-in member's weekly reports of one week, one Team at a time. */
export type WeeklyReportMutations = {
  /**
   * Saves the notes into each named Team's draft without submitting, then reads the reports again.
   * A save asked for while another runs waits for it and saves the latest notes from the revisions
   * it produced; every caller meanwhile gets the outcome of the last save.
   *
   * @param targets - Teams to save into, each with the draft revision the save expects.
   * @param notes - Notes to save.
   * @returns `done` when every Team saved, `conflict` when a Team holds notes saved elsewhere,
   *   otherwise `failed`.
   */
  saveDrafts: (targets: ReadonlyArray<{ teamId: string; expectedRevision: number }>, notes: WeeklyReportNotes) => Promise<WeeklyReportActionResult>
  /**
   * Submits a new version of one Team's report. The caller reads the reports again afterwards.
   *
   * @param teamId - Team the report goes to.
   * @param input - Work Item references, time, notes, and the expected submission count.
   * @returns The outcome.
   */
  submit: (teamId: string, input: SubmitWeeklyReportRequest) => Promise<WeeklyReportActionResult>
}

/**
 * Tells whether a failed request never reached the API, so a retry must reuse its Idempotency-Key.
 *
 * @param error - Thrown error.
 * @returns Whether the request context should be kept.
 */
function isUnreachable(error: unknown) {
  return error instanceof TimeTrackingApiError && error.status === 0
}

/**
 * Maps a save or submission failure to the outcome the member is told.
 *
 * @param error - Thrown error.
 * @returns The outcome.
 */
function toActionResult(error: unknown): Exclude<WeeklyReportActionResult, 'done'> {
  if (error instanceof TimeTrackingApiError) {
    if (error.code === 'WeeklyReportSubmissionLimit') return 'limit'
    if (error.status === 409) return 'conflict'
  }
  return 'failed'
}

/**
 * Creates the save and submit actions of the member's weekly reports for one week. A retry of the
 * same input after a network failure reuses the Idempotency-Key, so a submission that reached the
 * server is not submitted twice. A submission whose result is unknown is retried as first sent,
 * even after a refresh read new counts, unless the member changed what it says.
 *
 * @param accessToken - Bearer token, or undefined while signed out.
 * @param memberKey - The member's own key, or undefined while unknown.
 * @param weekStart - First day of the week.
 * @returns The actions.
 */
export function useWeeklyReportMutations(
  accessToken: string | undefined,
  memberKey: string | undefined,
  weekStart: string,
): WeeklyReportMutations {
  const refresh = useRefreshTimeTrackingQueries()
  const [runner] = useState(() => createMutationRequestRunner())
  const pendingSubmissions = useRef(new Map<string, PendingWeeklyReportSubmission>())

  const saveDrafts = useMemo(() => createWeeklyReportDraftSaveQueue(async ({ teamId, expectedRevision }, notes) => {
    if (!accessToken || !memberKey) return { teamId, result: 'failed' }
    const fingerprint = await createMutationFingerprint(String(expectedRevision), notes.issues, notes.reflection)
    try {
      const saved = await runner.run(`draft:${teamId}:${weekStart}`, fingerprint, (context) =>
        saveWeeklyReportDraft(accessToken, teamId, memberKey, weekStart, { expectedRevision, notes }, context), isUnreachable)
      return { teamId, result: 'done', ...(saved.draft ? { revision: saved.draft.revision } : {}) }
    } catch (error) {
      return { teamId, result: toActionResult(error) }
    }
  }, refresh), [accessToken, memberKey, refresh, runner, weekStart])

  /**
   * Submits one Team's weekly report, resending a submission whose result is still unknown.
   *
   * @param teamId - Team ID.
   * @param input - Submission to send.
   * @returns Result of the action.
   */
  const submit = useCallback(async (teamId: string, input: SubmitWeeklyReportRequest): Promise<WeeklyReportActionResult> => {
    if (!accessToken || !memberKey) return 'failed'
    const scope = `submit:${teamId}:${weekStart}`
    const effective = selectWeeklyReportSubmission(pendingSubmissions.current.get(teamId) ?? null, scope, input)
    const fingerprint = await createMutationFingerprint(JSON.stringify(effective))
    try {
      await runner.run(scope, fingerprint, (context) =>
        submitWeeklyReport(accessToken, teamId, memberKey, weekStart, effective, context), isUnreachable)
      pendingSubmissions.current.delete(teamId)
      return 'done'
    } catch (error) {
      if (isUnreachable(error)) {
        pendingSubmissions.current.set(teamId, { scope, content: weeklyReportSubmissionContent(effective), input: effective })
      } else {
        pendingSubmissions.current.delete(teamId)
      }
      return toActionResult(error)
    }
  }, [accessToken, memberKey, runner, weekStart])

  return useMemo(() => ({ saveDrafts, submit }), [saveDrafts, submit])
}
