import type { TaskViewScope } from '@mukuroji/contracts'
import { useMemo } from 'react'
import { useWorkspaceWorkItems } from '../../../issues/queries/useWorkItems'
import { useSavedTaskViews } from '../../../task-views/queries/useSavedTaskViews'
import type { TimeWeekPeriod } from '../model/timePeriod'
import { useMyTimeEntryCandidates } from './useMyTimeEntryCandidates'
import { useMyTimesheet } from './useMyTimesheet'
import { useMyWeekWorkItems } from './useMyWeekWorkItems'
import { useRejectionReasons } from './useRejectionReasons'
import { useMyWeeklyReportForms, useMyWeeklyReports } from './useWeeklyReports'

/** Every Work Item the member owns or contributes to, across Teams. */
const mineFilter = { involvement: 'mine' } as const

/** Write scopes of every Team, read from the Workspace-wide Work Item list. */
const workspaceScope: TaskViewScope = { kind: 'workspace' }

/**
 * Reads everything the member's week needs: their time across Teams, the time candidates of the
 * week, their Work Items, the Work Items they may pick for time, the names of other Work Items
 * they recorded time or have candidates on, each Team's stored weekly report, where they may
 * record time, the questions their Projects ask, and why entries were sent back.
 *
 * @param accessToken - Bearer token, or undefined while signed out.
 * @param memberKey - The member's own key, or undefined while unknown.
 * @param week - Week shown, with the time zone the server splits days in.
 * @param enabled - Whether the reads may run.
 * @returns Each read's SWR state, and the errors that may mean the session ended.
 */
export function useMyWeekReads(
  accessToken: string | undefined,
  memberKey: string | undefined,
  week: TimeWeekPeriod & { timeZone: string },
  enabled: boolean,
) {
  const period = useMemo(() => ({ from: week.from, to: week.to, timeZone: week.timeZone }), [week.from, week.timeZone, week.to])
  const timesheet = useMyTimesheet(accessToken, period, enabled)
  const candidates = useMyTimeEntryCandidates(accessToken, period, enabled)
  const workItems = useWorkspaceWorkItems(accessToken, enabled, false, mineFilter)
  // Time can go on any Work Item the member may write, not only their own, so the picker reads all.
  const choiceWorkItems = useWorkspaceWorkItems(accessToken, enabled, false)
  const capabilities = useSavedTaskViews(accessToken, 'work-items', workspaceScope, enabled)
  const recordableTeamIds = useMemo(
    () => (timesheet.data?.teams ?? []).filter((team) => team.canRecordTime).map((team) => team.teamId),
    [timesheet.data],
  )
  const reports = useMyWeeklyReports(
    accessToken,
    memberKey,
    recordableTeamIds,
    week.days[0] ?? '',
    enabled && timesheet.data !== undefined,
  )
  const questions = useMyWeeklyReportForms(accessToken, recordableTeamIds, week.days[0] ?? '', enabled && timesheet.data !== undefined)
  // Rows name their Work Item; one the member does not own is read from its Team, only for Teams
  // that hold such time or candidates and only once the member's own Work Items are known.
  const otherTeamIds = useMemo(() => {
    if (!timesheet.data || !workItems.data) return []
    const own = new Set(workItems.data.map((workItem) => `${workItem.teamId}\u0000${workItem.id}`))
    const teamIds = new Set<string>()
    for (const team of timesheet.data.teams) {
      for (const entry of team.entries) {
        if (entry.workItemId !== undefined && !own.has(`${team.teamId}\u0000${entry.workItemId}`)) teamIds.add(team.teamId)
      }
    }
    for (const candidate of candidates.data?.candidates ?? []) {
      if (!own.has(`${candidate.teamId}\u0000${candidate.workItemId}`)) teamIds.add(candidate.teamId)
    }
    return timesheet.data.teams.filter((team) => teamIds.has(team.teamId)).map((team) => team.teamId)
  }, [candidates.data, timesheet.data, workItems.data])
  const otherWorkItems = useMyWeekWorkItems(enabled ? accessToken : undefined, otherTeamIds)
  // Until those rows are named, a row could pass for one the Team already holds, so the report
  // waits for them.
  const isLoadingOtherWorkItems = otherTeamIds.length > 0 && otherWorkItems.data === undefined && !otherWorkItems.error
  const entries = useMemo(() => (timesheet.data?.teams ?? []).flatMap((team) => team.entries), [timesheet.data])
  const rejectionReasons = useRejectionReasons(enabled ? accessToken : undefined, entries)

  return {
    timesheet,
    candidates,
    workItems,
    choiceWorkItems,
    capabilities,
    reports,
    questions,
    otherWorkItems,
    isLoadingOtherWorkItems,
    rejectionReasons,
    sessionErrors: [
      timesheet.error,
      candidates.error,
      workItems.error,
      choiceWorkItems.error,
      capabilities.error,
      reports.error,
      ...Object.values(reports.data ?? {}).flatMap((read) => read.status === 'failed' ? [read.error] : []),
      questions.error,
      ...Object.values(questions.data ?? {}).flatMap((read) => read.status === 'failed' ? [read.error] : []),
      otherWorkItems.error,
      rejectionReasons.error,
    ],
  }
}

/** Reads of the member's week, as {@link useMyWeekReads} returns them. */
export type MyWeekReads = ReturnType<typeof useMyWeekReads>
