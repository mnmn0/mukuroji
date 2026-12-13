import useSWR from 'swr'
import {
  getMyWeeklyReportForms,
  getTeamMonthlySummary,
  getTeamWeeklyReportStatus,
  getTeamWeeklySummary,
  getWeeklyReport,
  listWeeklyReportHistory,
} from '../api/weeklyReports'
import type { MyWeekReportRead, MyWeekReportReads } from '../model/myWeek'
import { mergeMyWeeklyReportHistory, type MyWeeklyReportTeamHistory } from '../model/myWeeklyReportHistory'
import type { MyWeekQuestionRead, MyWeekQuestionReads } from '../model/myWeekQuestions'
import { timeTrackingQueryConfig, timeTrackingQueryKeyRoot } from './timeTrackingQueryKeys'

/**
 * Loads one member's week: the latest submission and, for the author, the saved notes.
 *
 * @param accessToken - Bearer token, or undefined while signed out.
 * @param teamId - Team the report belongs to.
 * @param memberKey - Author's member key, or undefined while unknown.
 * @param weekStart - First day of the week.
 * @returns SWR state of the report.
 */
export function useWeeklyReport(
  accessToken: string | undefined,
  teamId: string,
  memberKey: string | undefined,
  weekStart: string,
) {
  const key = accessToken && memberKey
    ? [timeTrackingQueryKeyRoot, 'weekly-report', accessToken, teamId, memberKey, weekStart] as const
    : null
  return useSWR(key, ([, , token, team, member, week]) => getWeeklyReport(token, team, member, week), timeTrackingQueryConfig)
}

/**
 * Loads the signed-in member's stored weekly report of one week from every Team that takes one.
 * Each Team is read on its own, so one Team that fails does not hide the others.
 *
 * @param accessToken - Bearer token, or undefined while signed out.
 * @param memberKey - The member's own key, or undefined while unknown.
 * @param teamIds - Teams the member submits weekly reports to.
 * @param weekStart - First day of the week.
 * @param enabled - Whether the query may run.
 * @returns SWR state of each Team's report, keyed by Team ID.
 */
export function useMyWeeklyReports(
  accessToken: string | undefined,
  memberKey: string | undefined,
  teamIds: readonly string[],
  weekStart: string,
  enabled: boolean,
) {
  const key = accessToken && memberKey && enabled
    ? [timeTrackingQueryKeyRoot, 'my-weekly-reports', accessToken, memberKey, weekStart, teamIds.join('\u0000')] as const
    : null
  return useSWR(key, async ([, , token, member, week]): Promise<MyWeekReportReads> => {
    const reads = await Promise.all(teamIds.map(async (teamId): Promise<[string, MyWeekReportRead]> => {
      try {
        return [teamId, { status: 'loaded', report: await getWeeklyReport(token, teamId, member, week) }]
      } catch (error) {
        return [teamId, { status: 'failed', error }]
      }
    }))
    return Object.fromEntries(reads)
  }, timeTrackingQueryConfig)
}

/**
 * Loads the questions the member's Projects ask in a week, from every Team that takes a weekly
 * report. Each Team is read on its own, so one Team that fails does not hide the others.
 *
 * @param accessToken - Bearer token, or undefined while signed out.
 * @param teamIds - Teams the member submits weekly reports to.
 * @param weekStart - First day of the week.
 * @param enabled - Whether the query may run.
 * @returns SWR state of each Team's questions, keyed by Team ID.
 */
export function useMyWeeklyReportForms(
  accessToken: string | undefined,
  teamIds: readonly string[],
  weekStart: string,
  enabled: boolean,
) {
  const key = accessToken && enabled
    ? [timeTrackingQueryKeyRoot, 'my-weekly-report-forms', accessToken, weekStart, teamIds.join('\u0000')] as const
    : null
  return useSWR(key, async ([, , token, week]): Promise<MyWeekQuestionReads> => {
    const reads = await Promise.all(teamIds.map(async (teamId): Promise<[string, MyWeekQuestionRead]> => {
      try {
        return [teamId, { status: 'loaded', forms: await getMyWeeklyReportForms(token, teamId, week) }]
      } catch (error) {
        return [teamId, { status: 'failed', error }]
      }
    }))
    return Object.fromEntries(reads)
  }, timeTrackingQueryConfig)
}

/**
 * Loads the signed-in member's recent weeks from every Team, merged by week, newest first.
 *
 * @param accessToken - Bearer token, or undefined while signed out.
 * @param memberKey - The member's own key, or undefined while unknown.
 * @param teams - Teams the member submits weekly reports to, in Team order.
 * @param enabled - Whether the query may run, so the history is read only once it is opened.
 * @returns SWR state of the merged weeks and the Teams that could not be read.
 */
export function useMyWeeklyReportHistory(
  accessToken: string | undefined,
  memberKey: string | undefined,
  teams: readonly { teamId: string; name: string }[],
  enabled: boolean,
) {
  const key = accessToken && memberKey && enabled
    ? [timeTrackingQueryKeyRoot, 'my-weekly-report-history', accessToken, memberKey, teams.map((team) => `${team.teamId}\u0000${team.name}`).join('\u0001')] as const
    : null
  return useSWR(key, async ([, , token, member]) => mergeMyWeeklyReportHistory(await Promise.all(
    teams.map(async (team): Promise<MyWeeklyReportTeamHistory> => {
      try {
        return { ...team, weeks: (await listWeeklyReportHistory(token, team.teamId, member)).weeks }
      } catch {
        return team
      }
    }),
  )), timeTrackingQueryConfig)
}

/**
 * Loads who submitted a report for a week among the members the manager may read.
 *
 * @param accessToken - Bearer token, or undefined while signed out.
 * @param teamId - Team ID.
 * @param weekStart - First day of the week.
 * @returns SWR state of the Team status.
 */
export function useTeamWeeklyReportStatus(accessToken: string | undefined, teamId: string, weekStart: string) {
  const key = accessToken ? [timeTrackingQueryKeyRoot, 'team-weekly-reports', accessToken, teamId, weekStart] as const : null
  return useSWR(key, ([, , token, team, week]) => getTeamWeeklyReportStatus(token, team, week), timeTrackingQueryConfig)
}

/**
 * Loads the week of the Team and of each Project the signed-in member may read.
 *
 * @param accessToken - Bearer token, or undefined while signed out.
 * @param teamId - Team ID.
 * @param weekStart - First day of the week.
 * @returns SWR state of the summary.
 */
export function useTeamWeeklySummary(accessToken: string | undefined, teamId: string, weekStart: string) {
  const key = accessToken ? [timeTrackingQueryKeyRoot, 'team-weekly-summary', accessToken, teamId, weekStart] as const : null
  return useSWR(key, ([, , token, team, week]) => getTeamWeeklySummary(token, team, week), timeTrackingQueryConfig)
}

/**
 * Loads a calendar month of the Team and of each Project the signed-in member may read.
 *
 * @param accessToken - Bearer token, or undefined while signed out.
 * @param teamId - Team ID.
 * @param month - Month as `YYYY-MM`.
 * @returns SWR state of the summary.
 */
export function useTeamMonthlySummary(accessToken: string | undefined, teamId: string, month: string) {
  const key = accessToken ? [timeTrackingQueryKeyRoot, 'team-monthly-summary', accessToken, teamId, month] as const : null
  return useSWR(key, ([, , token, team, value]) => getTeamMonthlySummary(token, team, value), timeTrackingQueryConfig)
}
