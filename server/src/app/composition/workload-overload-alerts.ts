import {
  DEFAULT_WORKSPACE_CALENDAR_SETTINGS,
  workspaceWeekContaining,
  type TenantProfile,
  type WorkItemScheduleCalendarPolicy,
  type WorkspaceWorkloadSnapshot,
} from '@mukuroji/contracts'
import type { WorkspaceWorkloadSnapshotInput } from '../../modules/capacity-planning'
import type {
  ScheduledWorkloadOverload,
  ScheduledWorkloadOverloadReader,
  WeeklyReportTeamRoster,
} from '../../modules/notifications'
import { isWorkspaceMemberRowActive } from '../../modules/workspace-access'

/** Weeks, the current one included, that the daily workload check looks at. */
export const WORKLOAD_OVERLOAD_LOOKAHEAD_WEEKS = 4

/** Viewer named on the schedule's Workspace workload read; it sees every Team in full. */
const SCHEDULE_VIEWER_ID = 'system:notification-schedule'

/** The parts of a Workspace member row that tell whether the member can still be notified. */
export type WorkloadAlertWorkspaceMember = {
  /** Member key. */
  memberKey: string
  /** Membership status; only `active` members are notified. */
  status: string
  /** Instant the member's access ends, when it is limited. */
  accessExpiresAt?: string
}

/** Reads the workload overload reader needs (ADR 0135). */
export type WorkloadOverloadReaderSources = {
  /** Reads the Workspace profile for its calendar and status. */
  readProfile(workspaceId: string): Promise<Pick<TenantProfile, 'calendar' | 'status'> | undefined>
  /** Lists Japanese national holidays as `YYYY-MM-DD` dates. */
  listNationalHolidays(): Promise<readonly string[]>
  /** Lists each Team's active Projects with their managers. */
  readTeamRosters(workspaceId: string): Promise<readonly WeeklyReportTeamRoster[]>
  /** Reads the Workspace-wide workload, as the workload API computes it. */
  readWorkspaceWorkload(input: WorkspaceWorkloadSnapshotInput): Promise<WorkspaceWorkloadSnapshot>
  /** Lists every member row of the Workspace, deactivated and expired members included. */
  listWorkspaceMembers(workspaceId: string): Promise<readonly WorkloadAlertWorkspaceMember[]>
}

/**
 * Returns the local date of an instant in a time zone.
 *
 * @param instant - Instant to convert.
 * @param timeZone - IANA time zone.
 * @returns The `YYYY-MM-DD` date.
 */
function localDate(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant)
}

/**
 * Adds days to a `YYYY-MM-DD` date.
 *
 * @param date - Calendar date.
 * @param days - Days to add.
 * @returns The resulting date.
 */
function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}

/**
 * Adapts the capacity planning service and the Project Directory to the schedule's workload
 * overload reader.
 *
 * The Workspace-wide workload of the coming weeks is read as the workload API reads it, with
 * calendar time off, and every week over capacity becomes one alert per Team the member works in,
 * addressed to that Team's Project managers who can still be notified. Members who left are
 * skipped. Weeks start on the
 * Workspace week start, so the same week keeps the same identity from day to day. A Workspace
 * being closed is not checked.
 *
 * @param sources - Profile, holidays, rosters, workload, and member reads.
 * @returns Reader of overloaded member weeks.
 */
export function createWorkloadOverloadReader(sources: WorkloadOverloadReaderSources): ScheduledWorkloadOverloadReader {
  return {
    async listOverloads(workspaceId, now) {
      const profile = await sources.readProfile(workspaceId)
      if (profile && profile.status !== 'active') return []
      const settings = profile?.calendar ?? DEFAULT_WORKSPACE_CALENDAR_SETTINGS
      const rosters = await sources.readTeamRosters(workspaceId)
      if (rosters.length === 0) return []
      const activeMembers = new Set((await sources.listWorkspaceMembers(workspaceId))
        .filter((member) => isWorkspaceMemberRowActive(member, now))
        .map((member) => member.memberKey.toLowerCase()))
      const managersByTeam = new Map(rosters.map((roster) => [
        roster.teamId,
        [...new Set(roster.projects.flatMap((project) => project.managerMemberKeys.map((key) => key.toLowerCase())))]
          .filter((key) => activeMembers.has(key))
          .sort(),
      ]))
      const nationalHolidays = settings.publicHolidays === 'japan' ? await sources.listNationalHolidays() : []
      const workspaceCalendar: WorkItemScheduleCalendarPolicy = {
        timeZone: settings.timeZone,
        workingWeekdays: [...settings.workingWeekdays],
        holidays: [...new Set([...settings.holidays, ...nationalHolidays])].sort(),
      }
      const fromDate = workspaceWeekContaining(localDate(now, settings.timeZone), settings.weekStartDay).from
      const snapshot = await sources.readWorkspaceWorkload({
        workspaceId,
        fromDate,
        toDate: addDays(fromDate, WORKLOAD_OVERLOAD_LOOKAHEAD_WEEKS * 7 - 1),
        granularity: 'week',
        viewerMemberId: SCHEDULE_VIEWER_ID,
        teams: rosters.map((roster) => ({ teamId: roster.teamId, name: roster.teamId, canViewConfidential: true })),
        workspaceCalendar,
        weekStartDay: settings.weekStartDay,
      })
      const overloads: ScheduledWorkloadOverload[] = []
      for (const member of snapshot.members) {
        // A member who left keeps assignments until they are moved, but is no one to act on.
        if (!activeMembers.has(member.memberId.toLowerCase())) continue
        for (const cell of member.cells) {
          if (cell.status !== 'over') continue
          const teamIds = new Set([
            ...member.teamIds,
            ...cell.teams.filter((share) => share.allocatedMinutes > 0).map((share) => share.teamId),
          ])
          for (const teamId of teamIds) {
            const managerMemberKeys = managersByTeam.get(teamId)
            if (!managerMemberKeys) continue
            overloads.push({
              teamId,
              memberKey: member.memberId.toLowerCase(),
              ...(member.displayName ? { displayName: member.displayName } : {}),
              weekStart: cell.fromDate,
              // A week with demand but no working time reads as 100%, yet it is still over.
              utilizationPercent: Math.max(cell.utilizationPercent, 101),
              managerMemberKeys,
            })
          }
        }
      }
      return overloads.sort((left, right) =>
        left.teamId.localeCompare(right.teamId) ||
        left.memberKey.localeCompare(right.memberKey) ||
        left.weekStart.localeCompare(right.weekStart))
    },
  }
}
