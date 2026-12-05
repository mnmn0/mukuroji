import type { MyTimesheetSubmitEntry } from '@mukuroji/contracts'
import { useCallback, useState } from 'react'
import { createMutationRequestRunner, type MutationRequestRunner } from '../../../shared/api/mutationHeaders'
import { submitMyTimesheet } from '../api/myTimesheet'
import type { MyWeekSubmissionPlan, MyWeekSubmitOutcome, MyWeekTimeSubmitResult } from '../model/myWeekSubmission'
import { useRefreshTimeTrackingQueries } from './refreshTimeTrackingQueries'
import type { WeeklyReportMutations } from './useWeeklyReportMutations'

/**
 * Submits the member's week with one press: the pending time of every Team, then each weekly
 * report that changed, one Team at a time. A Team that fails is reported with its outcome and the
 * others still go through; pressing again plans only what is still missing. Every time tracking
 * query is read again afterwards, whether the submission succeeded or not.
 *
 * @param accessToken - Bearer token, or undefined while signed out.
 * @param reports - Weekly report actions of the same week.
 * @returns Submission state, the outcome lookup by week, and the submit action.
 */
export function useSubmitMyWeek(accessToken: string | undefined, reports: WeeklyReportMutations) {
  const refresh = useRefreshTimeTrackingQueries()
  const [runner] = useState(createMutationRequestRunner)
  const [isSubmitting, setSubmitting] = useState(false)
  const [outcome, setOutcome] = useState<MyWeekSubmitOutcome>()
  /**
   * Submits the week's time and each Team's weekly report, then reads the week again.
   *
   * @param weekStart - First day of the week.
   * @param period - Dates the time entries cover.
   * @param plan - What to submit.
   */
  const submit = useCallback(async (weekStart: string, period: { from: string; to: string }, plan: MyWeekSubmissionPlan) => {
    if (!accessToken || isSubmitting) return
    setSubmitting(true)
    setOutcome(undefined)
    try {
      const time = plan.entries.length > 0 ? await submitEntries(runner, accessToken, period, plan.entries) : undefined
      const results: MyWeekSubmitOutcome['reports'] = []
      for (const { teamId, request } of plan.reports) results.push({ teamId, result: await reports.submit(teamId, request) })
      setOutcome({
        weekStart,
        ...(time ? { time } : {}),
        reports: results,
        ...(plan.unconfirmedCandidates === undefined ? { candidatesUnread: true } : {}),
        ...(plan.unconfirmedCandidates ? { unconfirmedCandidates: plan.unconfirmedCandidates } : {}),
      })
    } finally {
      // Stay busy until the week is read again, so a second press cannot send what was just
      // submitted at its old revisions.
      try {
        await refresh()
      } finally {
        setSubmitting(false)
      }
    }
  }, [accessToken, isSubmitting, refresh, reports, runner])
  /**
   * Looks up the outcome of the latest submission for a week.
   *
   * @param weekStart - First day of the week.
   * @returns Outcome, or undefined when the latest submission was for another week.
   */
  const outcomeFor = useCallback(
    (weekStart: string) => outcome?.weekStart === weekStart ? outcome : undefined,
    [outcome],
  )
  return { isSubmitting, outcomeFor, submit }
}

/** Most entries one cross-Team submit request may name, matching the server limit. */
const MY_TIMESHEET_SUBMIT_BATCH_SIZE = 500

/**
 * Submits entries across Teams in batches the server accepts. Each batch keeps its own retry
 * identity, and a failed batch counts its entries as failed.
 *
 * @param runner - Mutation runner that keeps a retry's Idempotency-Key.
 * @param accessToken - Bearer token.
 * @param period - Inclusive start and exclusive end of the week as ISO instants.
 * @param entries - Entries to submit, at the revision shown.
 * @returns The outcome of the time.
 */
async function submitEntries(
  runner: MutationRequestRunner,
  accessToken: string,
  period: { from: string; to: string },
  entries: readonly MyTimesheetSubmitEntry[],
): Promise<MyWeekTimeSubmitResult> {
  let count = 0
  let failed = 0
  let failedBatches = 0
  const batches: MyTimesheetSubmitEntry[][] = []
  for (let start = 0; start < entries.length; start += MY_TIMESHEET_SUBMIT_BATCH_SIZE) {
    batches.push(entries.slice(start, start + MY_TIMESHEET_SUBMIT_BATCH_SIZE))
  }
  for (const [index, batch] of batches.entries()) {
    const request = { from: period.from, to: period.to, entries: batch }
    try {
      const result = await runner.run(
        `my-timesheet:submit:${index}`,
        JSON.stringify(request),
        (context) => submitMyTimesheet(accessToken, request, context),
      )
      count += result.count
      // A Team that could not be processed lists every entry it was sent as failed.
      failed += result.failedEntryIds.length
    } catch {
      failedBatches += 1
      failed += batch.length
    }
  }
  if (failedBatches === batches.length) return { kind: 'error' }
  return failed > 0 ? { kind: 'partial', count, failed } : { kind: 'submitted', count }
}
