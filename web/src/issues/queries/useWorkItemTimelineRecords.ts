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
 * @returns Records loaded so far; a source that failed or is loading is left out.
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
  return useMemo(() => ({
    ...(runs.data ? { runs: runs.data.items } : {}),
    ...(entries.data ? { timeEntries: entries.data.entries } : {}),
  }), [entries.data, runs.data])
}
