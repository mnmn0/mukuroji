import { useMemo } from 'react'
import type { AgentRunView, TimeEntry } from '@mukuroji/contracts'
import { workItemActualPeriodDays } from '../../features/time-tracking/queries/useWorkItemActualMinutes'
import { useTimeEntries } from '../../features/time-tracking/queries/useTimeEntries'
import { createTrailingPeriod, readLocalNoon } from '../../features/time-tracking/model/timePeriod'
import { useLocalToday } from '../../features/time-tracking/ui/useNow'
import { useWorkItemAgentRuns } from '../../work-items/queries/useWorkItemAgentRuns'

/** Agent Runs and time entries that the Work Item timeline places between its comments and activity. */
export type WorkItemTimelineRecords = {
  /** The newest Agent Runs, newest first; absent when the deployment has no Software factory. */
  runs?: readonly AgentRunView[]
  /** Time entries the viewer may read on the Work Item over the last year. */
  timeEntries?: readonly TimeEntry[]
  /** Whether the time entries stopped at the page budget, so some of them are missing. */
  timeEntriesPartial?: boolean
  /** Whether the runs or the time entries could not be read, so their rows are missing. */
  hasLoadError?: boolean
  /** Reads the failed sources again. */
  retry?: () => void
}

/** Inputs of {@link useWorkItemTimelineRecords}. */
export type UseWorkItemTimelineRecordsInput = {
  /** Session access token; nothing is read without it. */
  accessToken: string | undefined
  /** Team that owns the Work Item. */
  teamId: string | undefined
  /** Work Item ID. */
  workItemId: string
  /** Whether to read Agent Runs, which only Software factory deployments serve. */
  includeRuns: boolean
}

/**
 * Reads the Agent Runs and time entries of a Work Item for its timeline.
 *
 * Runs share the cache of the run panel, so they are read once. Time entries are read for the same
 * one-year window that the Work Item's actual time counts; a member reads their own entries and a
 * Team manager reads every member's entries in the Projects they manage.
 *
 * @param input - Work Item and session.
 * @returns Records loaded so far, with a failure flag and retry when a source could not be read.
 */
export function useWorkItemTimelineRecords({
  accessToken,
  includeRuns,
  teamId,
  workItemId,
}: UseWorkItemTimelineRecordsInput): WorkItemTimelineRecords {
  const today = useLocalToday()
  const period = useMemo(() => createTrailingPeriod(workItemActualPeriodDays, readLocalNoon(today)), [today])
  const runs = useWorkItemAgentRuns(includeRuns && teamId ? accessToken : undefined, teamId ?? '', workItemId)
  const entries = useTimeEntries(accessToken, teamId, period, { workItemId })
  const runsFailed = runs.error !== undefined
  const entriesFailed = entries.error !== undefined
  const { mutate: reloadRuns } = runs
  const { mutate: reloadEntries } = entries
  return useMemo(() => ({
    ...(runs.data ? { runs: runs.data.items } : {}),
    ...(entries.data ? { timeEntries: entries.data.entries } : {}),
    ...(entries.data && !entries.data.complete ? { timeEntriesPartial: true } : {}),
    ...(runsFailed || entriesFailed
      ? {
          hasLoadError: true,
          retry: () => {
            if (runsFailed) void reloadRuns()
            if (entriesFailed) void reloadEntries()
          },
        }
      : {}),
  }), [entries.data, entriesFailed, reloadEntries, reloadRuns, runs.data, runsFailed])
}
