import {
  DEFAULT_WORKSPACE_CALENDAR_SETTINGS,
  toWorkspaceLocalDate,
  workspaceWeekContaining,
  type TenantProfile,
  type WorkItemScheduleCalendarPolicy,
  type WorkspaceWeekStartDay,
  type WorkspaceWorkloadSnapshot,
} from '@mukuroji/contracts'
import type { WeeklyReportTeamRoster } from './weekly-report-reminders'

/** Weeks, the current one included, that the daily workload check looks at. */
export const WORKLOAD_OVERLOAD_LOOKAHEAD_WEEKS = 4

/**
 * A member whose Workspace-wide allocation exceeds their capacity in one week, with the managers
 * of one Team the member works in (ADR 0135).
 */
export type ScheduledWorkloadOverload = {
  /** Team whose managers are told. */
  teamId: string
  /** Lower-case member key of the overloaded member. */
  memberKey: string
  /** Display name of the member, when a workload profile holds one. */
  displayName?: string
  /** Inclusive first date of the overloaded week, in `YYYY-MM-DD` form. */
  weekStart: string
  /**
   * Workspace-wide allocation as a percentage of capacity, rounded as the workload screen shows
   * it. A week just over capacity, or with demand but no working time, can read as 100.
   */
  utilizationPercent: number
  /** Lower-case member keys of the managers of the Team's Projects the member belongs to. */
  managerMemberKeys: readonly string[]
}

/** Reads the weeks in which members are allocated beyond their capacity. */
export type ScheduledWorkloadOverloadReader = {
  /**
   * Lists the overloaded members of a Workspace in the coming weeks.
   *
   * @param workspaceId - Workspace to read.
   * @param now - Schedule execution instant.
   * @returns One entry per Team, member, and week, ordered by Team, member, and week.
   */
  listOverloads(workspaceId: string, now: Date): Promise<ScheduledWorkloadOverload[]>
}

/** One overloaded week to tell a Team's managers about. */
export type WorkloadOverloadAlertCandidate = ScheduledWorkloadOverload & {
  /** Workspace of the member. */
  workspaceId: string
  /** Managers to notify, unique and sorted. */
  recipientMemberKeys: string[]
}

/**
 * Chooses the overloaded weeks to tell Team managers about. Every entry is already over capacity,
 * as the workload calculation decided, so the rounded percentage is not checked again. A week
 * whose Team has no manager is left out, because nobody could act on it.
 *
 * @param workspaceId - Workspace of the overloads.
 * @param overloads - Overloaded weeks read for the Workspace.
 * @returns One candidate per Team, member, and week with at least one manager.
 */
export function evaluateWorkloadOverloadAlerts(
  workspaceId: string,
  overloads: readonly ScheduledWorkloadOverload[],
): WorkloadOverloadAlertCandidate[] {
  return overloads.flatMap((overload) => {
    const recipientMemberKeys = [...new Set(overload.managerMemberKeys.map((key) => key.toLowerCase()))].sort()
    if (recipientMemberKeys.length === 0) return []
    return [{ ...overload, memberKey: overload.memberKey.toLowerCase(), workspaceId, recipientMemberKeys }]
  })
}

/** The Workspace-wide workload read the overload check asks for, in whole weeks. */
export type WorkloadOverloadWeeksInput = {
  /** Workspace to read. */
  workspaceId: string
  /** Inclusive first date, a Workspace week start. */
  fromDate: string
  /** Inclusive last date. */
  toDate: string
  /** Every Team that is not archived; each counts in full, saved workload state or not. */
  teamIds: readonly string[]
  /** Workspace calendar that inheriting profiles follow, holidays included. */
  workspaceCalendar: WorkItemScheduleCalendarPolicy
  /** Day weekly buckets start on. */
  weekStartDay: WorkspaceWeekStartDay
}

/** Reads the workload overload check needs (ADR 0135). */
export type WorkloadOverloadReaderPorts = {
  /** Reads the Workspace profile for its calendar and status. */
  readProfile(workspaceId: string): Promise<Pick<TenantProfile, 'calendar' | 'status'> | undefined>
  /** Lists Japanese national holidays as `YYYY-MM-DD` dates. */
  listNationalHolidays(): Promise<readonly string[]>
  /** Lists each Team's active Projects with their managers. */
  readTeamRosters(workspaceId: string): Promise<readonly WeeklyReportTeamRoster[]>
  /** Lists the Teams of the Workspace that are not archived. */
  listActiveTeamIds(workspaceId: string): Promise<readonly string[]>
  /** Lists the keys of the members who can still be notified at `now`. */
  listActiveMemberKeys(workspaceId: string, now: Date): Promise<readonly string[]>
  /** Reads the Workspace-wide workload, with calendar time off, as the workload API computes it. */
  readWorkloadWeeks(input: WorkloadOverloadWeeksInput): Promise<WorkspaceWorkloadSnapshot>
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
 * Creates the reader of overloaded member weeks.
 *
 * The Workspace-wide workload of the coming weeks is read for every Team that is not archived, as
 * the workload API reads it, with calendar time off. Every week over capacity of a member who can
 * still be notified becomes one entry per Team the member works in, addressed to the managers,
 * who can still be notified, of that Team's Projects the member belongs to; the workload screen
 * shows a Project manager only those members. Weeks start on the Workspace week start, so the same
 * week keeps the same identity from day to day. A Workspace being closed is not checked.
 *
 * @param ports - Profile, holidays, rosters, Teams, members, and workload reads.
 * @returns Reader of overloaded member weeks.
 */
export function createWorkloadOverloadReader(ports: WorkloadOverloadReaderPorts): ScheduledWorkloadOverloadReader {
  return {
    /**
     * Lists, for the coming weeks of a Workspace, each Team, member, and week over capacity.
     *
     * @param workspaceId - Workspace to read.
     * @param now - Schedule execution instant; the check starts at the Workspace week holding it.
     * @returns Overloaded weeks with their managers, ordered by Team, member, and week.
     */
    async listOverloads(workspaceId, now) {
      const profile = await ports.readProfile(workspaceId)
      if (profile && profile.status !== 'active') return []
      const settings = profile?.calendar ?? DEFAULT_WORKSPACE_CALENDAR_SETTINGS
      const rosters = await ports.readTeamRosters(workspaceId)
      const teamIds = [...await ports.listActiveTeamIds(workspaceId)].sort()
      // Without a manager to tell or a Team to read, there is nothing to check.
      if (rosters.length === 0 || teamIds.length === 0) return []
      const activeMembers = new Set((await ports.listActiveMemberKeys(workspaceId, now)).map((key) => key.toLowerCase()))
      // A Project manager sees in the workload screen only the members of the Projects they can
      // view, so each member is told only to the managers of the Projects the member belongs to.
      const managersByTeamMember = new Map(rosters.map((roster) => {
        const byMember = new Map<string, Set<string>>()
        for (const project of roster.projects) {
          const managers = project.managerMemberKeys.map((key) => key.toLowerCase()).filter((key) => activeMembers.has(key))
          for (const writer of project.writers) {
            const memberKey = writer.memberKey.toLowerCase()
            const known = byMember.get(memberKey) ?? new Set<string>()
            for (const manager of managers) known.add(manager)
            byMember.set(memberKey, known)
          }
        }
        return [roster.teamId, byMember]
      }))
      const nationalHolidays = settings.publicHolidays === 'japan' ? await ports.listNationalHolidays() : []
      const fromDate = workspaceWeekContaining(toWorkspaceLocalDate(now, settings.timeZone), settings.weekStartDay).from
      const snapshot = await ports.readWorkloadWeeks({
        workspaceId,
        fromDate,
        toDate: addDays(fromDate, WORKLOAD_OVERLOAD_LOOKAHEAD_WEEKS * 7 - 1),
        teamIds,
        workspaceCalendar: {
          timeZone: settings.timeZone,
          workingWeekdays: [...settings.workingWeekdays],
          holidays: [...new Set([...settings.holidays, ...nationalHolidays])].sort(),
        },
        weekStartDay: settings.weekStartDay,
      })
      const overloads: ScheduledWorkloadOverload[] = []
      for (const member of snapshot.members) {
        // A member who left keeps assignments until they are moved, but is no one to act on.
        if (!activeMembers.has(member.memberId.toLowerCase())) continue
        for (const cell of member.cells) {
          if (cell.status !== 'over') continue
          const memberTeamIds = new Set([
            ...member.teamIds,
            ...cell.teams.filter((share) => share.allocatedMinutes > 0).map((share) => share.teamId),
          ])
          for (const teamId of memberTeamIds) {
            const managerMemberKeys = [...managersByTeamMember.get(teamId)?.get(member.memberId.toLowerCase()) ?? []].sort()
            if (managerMemberKeys.length === 0) continue
            overloads.push({
              teamId,
              memberKey: member.memberId.toLowerCase(),
              ...(member.displayName ? { displayName: member.displayName } : {}),
              weekStart: cell.fromDate,
              // The over status decides the alert; the percentage stays as the workload screen shows it.
              utilizationPercent: cell.utilizationPercent,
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
