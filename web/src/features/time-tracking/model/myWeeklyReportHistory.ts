import type { WeeklyReportHistoryEntry } from '@mukuroji/contracts'

/** One Team's history of the member's weekly reports, as read. */
export type MyWeeklyReportTeamHistory = {
  /** Team ID. */
  teamId: string
  /** Team name. */
  name: string
  /** The Team's weeks, newest first; undefined when the read failed. */
  weeks?: readonly WeeklyReportHistoryEntry[]
}

/** One week of the member's weekly reports across Teams. */
export type MyWeeklyReportHistoryWeek = {
  /** First day of the stored week as `YYYY-MM-DD`. */
  weekStart: string
  /** Each Team that holds a report of the week, in Team order. */
  teams: Array<{
    /** Team ID. */
    teamId: string
    /** Team name. */
    name: string
    /** Versions submitted; 0 when only notes were saved. */
    submissionCount: number
  }>
}

/**
 * Merges the Teams' histories by week, newest first, so one week reads as one row.
 *
 * @param histories - Each Team's history in Team order.
 * @returns The weeks, and the names of the Teams whose history could not be read.
 */
export function mergeMyWeeklyReportHistory(histories: readonly MyWeeklyReportTeamHistory[]): {
  /** Weeks, newest first. */
  weeks: MyWeeklyReportHistoryWeek[]
  /** Teams whose history could not be read. */
  failedTeamNames: string[]
} {
  const weeks = new Map<string, MyWeeklyReportHistoryWeek>()
  const failedTeamNames: string[] = []
  for (const history of histories) {
    if (!history.weeks) {
      failedTeamNames.push(history.name)
      continue
    }
    for (const entry of history.weeks) {
      const week = weeks.get(entry.weekStart) ?? { weekStart: entry.weekStart, teams: [] }
      week.teams.push({ teamId: history.teamId, name: history.name, submissionCount: entry.submissionCount })
      weeks.set(entry.weekStart, week)
    }
  }
  return {
    weeks: [...weeks.values()].sort((left, right) => right.weekStart.localeCompare(left.weekStart)),
    failedTeamNames,
  }
}
