import {
  workspaceWeekContaining,
  type ResourceAssignment,
  type WorkloadCell,
  type WorkloadMemberSummary,
  type WorkloadSnapshot,
  type WorkspaceWeekStartDay,
} from '@mukuroji/contracts'
import { addWorkloadCalendarDays, countWorkloadCalendarDays } from './dateRange'

/** Number of weeks the Team member screen shows. */
export const TEAM_CAPACITY_WEEK_COUNT = 6

/** Share of the capacity from which a week counts as full. */
const FULL_LOAD_RATIO = 0.85

/** One week column of the Team member screen. */
export type CapacityWeek = {
  /** First local date of the week. */
  fromDate: string
  /** Last local date of the week. */
  toDate: string
}

/**
 * How loaded a member is in one week.
 *
 * - `free`: room left after confirmed and tentative work.
 * - `full`: confirmed and tentative work fill most of the capacity.
 * - `over-if-tentative`: confirmed work fits, but confirming the tentative work would exceed it.
 * - `over`: confirmed work already exceeds the capacity.
 * - `unavailable`: no working time and no work.
 */
export type CapacityLoadState = 'free' | 'full' | 'over-if-tentative' | 'over' | 'unavailable'

/** Load of one member in one week. */
export type CapacityWeekLoad = {
  /** Working time left after holidays and time off. */
  capacityMinutes: number
  /** Confirmed work in this Team. */
  confirmedMinutes: number
  /** Tentative work in this Team. */
  tentativeMinutes: number
  /** Work in other Teams, known only as a total. Zero when unknown. */
  otherTeamsMinutes: number
  /** Time off that falls in the week. */
  timeOffMinutes: number
  /** Load state that decides the color of the week. */
  state: CapacityLoadState
}

/** One row of the six-week grid. */
export type MemberCapacityRow = {
  /** Member key shared by the workload API and the directory. */
  memberId: string
  /** Name shown on the row. */
  name: string
  /** Role from the workload profile, such as QA. */
  role?: string
  /** Weekly loads in column order, or undefined when the member has no working schedule yet. */
  weeks?: CapacityWeekLoad[]
}

/** Demand and supply of one role in one week. */
export type RoleWeekBalance = {
  /** Requested time not yet assigned to anyone. */
  demandMinutes: number
  /** Time members with this role still have free. */
  freeMinutes: number
  /** Demand the free time cannot cover. */
  shortMinutes: number
}

/** Shortage of one role across the six weeks. */
export type RoleShortage = {
  /** Role name as written on profiles and requests. */
  role: string
  /** Members whose profile has this role. */
  memberCount: number
  /** Weekly balance in column order. */
  weeks: RoleWeekBalance[]
  /** Sum of the weekly shortages. */
  shortMinutes: number
}

/** Change to the load that the screen shows before the grid. */
export type CapacityImpact =
  | {
    /** Days a member is away, joined into one absence. */
    kind: 'time-off'
    /** Stable key of the row. */
    id: string
    /** Member who is away. */
    memberId: string
    /** First day away. */
    fromDate: string
    /** Last day away. */
    toDate: string
    /** Working time the absence removes inside the shown weeks. */
    minutes: number
    /** Indexes of the weeks that end up over capacity. */
    overWeekIndexes: number[]
    /** Assignments of the member that overlap the absence and may need another owner. */
    assignments: ResourceAssignment[]
  }
  | {
    /** Tentative assignment that is not yet confirmed. */
    kind: 'tentative'
    /** Stable key of the row. */
    id: string
    /** Member the assignment is planned for. */
    memberId: string
    /** First day of the assignment. */
    fromDate: string
    /** Last day of the assignment. */
    toDate: string
    /** Planned time of the assignment. */
    minutes: number
    /** Indexes of the weeks that would go over capacity when it is confirmed. */
    overWeekIndexes: number[]
    /** The tentative assignment itself. */
    assignment: ResourceAssignment
  }

/** Everything the Team member screen shows, derived from one workload snapshot. */
export type TeamCapacityOverview = {
  /** Week columns in display order. */
  weeks: CapacityWeek[]
  /** Member rows: members with a schedule first, by name. */
  rows: MemberCapacityRow[]
  /** Roles with a shortage first, then the other roles by name. */
  roles: RoleShortage[]
  /** Impacts that push a week over capacity first, then by start date. */
  impacts: CapacityImpact[]
  /** Confirmed assignments inside the six weeks, by start date, so a manager can return or cancel them. */
  confirmedAssignments: ResourceAssignment[]
  /** Whether work in other Teams is unknown, so the loads count this Team only. */
  workspaceTotalsUnavailable: boolean
}

/** A directory member that may not have a workload profile yet. */
export type CapacityDirectoryMember = {
  /** Member key shared by the workload API and the directory. */
  id: string
  /** Name shown on the row. */
  name: string
}

/**
 * Returns the date range that covers the six weeks starting with the week that contains today.
 *
 * @param today - Local `YYYY-MM-DD` date.
 * @param weekStartDay - Day the Workspace week starts on.
 * @returns Inclusive first and last dates of the six weeks.
 */
export function createTeamCapacityRange(today: string, weekStartDay: WorkspaceWeekStartDay): CapacityWeek {
  const fromDate = workspaceWeekContaining(today, weekStartDay).from
  return { fromDate, toDate: addWorkloadCalendarDays(fromDate, TEAM_CAPACITY_WEEK_COUNT * 7 - 1) }
}

/**
 * Builds the six-week view of a Team from a weekly workload snapshot.
 *
 * @param snapshot - Workload snapshot read with week granularity for {@link createTeamCapacityRange}.
 * @param directoryMembers - Team members from the directory, so members without a schedule still get a row.
 * @returns Weeks, member rows, role shortages, and impacts.
 */
export function createTeamCapacityOverview(
  snapshot: WorkloadSnapshot,
  directoryMembers: readonly CapacityDirectoryMember[],
): TeamCapacityOverview {
  const weeks = listWeeks(snapshot.fromDate)
  const activeAssignments = snapshot.assignments.filter((assignment) => assignment.status !== 'canceled')
  const loadsByMember = new Map(snapshot.members.map((member) => [member.memberId, createWeekLoads(member, weeks)]))
  const rows = createRows(snapshot.members, directoryMembers, loadsByMember)
  return {
    weeks,
    rows,
    roles: createRoleShortages(snapshot, weeks, loadsByMember, activeAssignments),
    impacts: createImpacts(snapshot.members, weeks, loadsByMember, activeAssignments),
    confirmedAssignments: activeAssignments
      .filter((assignment) =>
        assignment.status === 'confirmed' &&
        assignment.fromDate <= (weeks.at(-1)?.toDate ?? '') &&
        assignment.toDate >= (weeks[0]?.fromDate ?? '')
      )
      .sort((left, right) => left.fromDate.localeCompare(right.fromDate) || left.id.localeCompare(right.id)),
    workspaceTotalsUnavailable: snapshot.workspaceTotalsUnavailable === true,
  }
}

/**
 * Lists the week columns that start on a week start date.
 *
 * @param fromDate - First date of the first week.
 * @returns Six consecutive weeks.
 */
function listWeeks(fromDate: string): CapacityWeek[] {
  return Array.from({ length: TEAM_CAPACITY_WEEK_COUNT }, (_, index) => {
    const weekFrom = addWorkloadCalendarDays(fromDate, index * 7)
    return { fromDate: weekFrom, toDate: addWorkloadCalendarDays(weekFrom, 6) }
  })
}

/**
 * Reads the weekly loads of one member from the snapshot cells.
 *
 * @param member - Member summary with weekly cells.
 * @param weeks - Week columns.
 * @returns One load per week; a week without a cell counts as empty.
 */
function createWeekLoads(member: WorkloadMemberSummary, weeks: readonly CapacityWeek[]): CapacityWeekLoad[] {
  const cellsByStart = new Map(member.cells.map((cell) => [cell.fromDate, cell]))
  const days = listTimeOffDays(member, weeks)
  return weeks.map((week) => toWeekLoad(
    cellsByStart.get(week.fromDate),
    days.reduce((sum, day) => day.date >= week.fromDate && day.date <= week.toDate ? sum + day.minutes : sum, 0),
  ))
}

/**
 * Converts a weekly snapshot cell into a load with its state.
 *
 * @param cell - Weekly cell, or undefined when the snapshot has none.
 * @param timeOffMinutes - Time off inside the week.
 * @returns The load of the week.
 */
function toWeekLoad(cell: WorkloadCell | undefined, timeOffMinutes: number): CapacityWeekLoad {
  const teamCapacityMinutes = cell?.capacityMinutes ?? 0
  // Time off saved in another Team lowers the Workspace-wide capacity, and it limits this Team too.
  const capacityMinutes = Math.min(teamCapacityMinutes, cell?.workspaceCapacityMinutes ?? teamCapacityMinutes)
  const allocatedMinutes = cell?.allocatedMinutes ?? 0
  // `allocatedMinutes` already holds the tentative part, so confirmed work is the rest.
  const tentativeMinutes = Math.min(allocatedMinutes, cell?.tentativeAllocatedMinutes ?? 0)
  const confirmedMinutes = allocatedMinutes - tentativeMinutes
  const otherTeamsMinutes = Math.max(0, (cell?.workspaceAllocatedMinutes ?? allocatedMinutes) - allocatedMinutes)
  return {
    capacityMinutes,
    confirmedMinutes,
    tentativeMinutes,
    otherTeamsMinutes,
    timeOffMinutes,
    state: classifyLoad(capacityMinutes, confirmedMinutes + otherTeamsMinutes, tentativeMinutes),
  }
}

/**
 * Decides the load state of a week.
 *
 * @param capacityMinutes - Working time left after time off.
 * @param confirmedMinutes - Confirmed work in all Teams.
 * @param tentativeMinutes - Tentative work in this Team.
 * @returns The state that decides the week's color.
 */
function classifyLoad(capacityMinutes: number, confirmedMinutes: number, tentativeMinutes: number): CapacityLoadState {
  if (capacityMinutes <= 0 && confirmedMinutes + tentativeMinutes <= 0) return 'unavailable'
  if (confirmedMinutes > capacityMinutes) return 'over'
  if (confirmedMinutes + tentativeMinutes > capacityMinutes) return 'over-if-tentative'
  if (confirmedMinutes + tentativeMinutes >= capacityMinutes * FULL_LOAD_RATIO) return 'full'
  return 'free'
}

/** Working time a member is away on one day. */
type TimeOffDay = {
  /** Local `YYYY-MM-DD` date. */
  date: string
  /** Working minutes removed on that day. */
  minutes: number
}

/**
 * Lists the days inside the shown weeks on which a member is away, one row per working day.
 *
 * @param member - Member with schedule and time off.
 * @param weeks - Week columns.
 * @returns Days in date order; days off the schedule are left out.
 */
function listTimeOffDays(member: WorkloadMemberSummary, weeks: readonly CapacityWeek[]): TimeOffDay[] {
  const first = weeks[0]?.fromDate ?? ''
  const last = weeks.at(-1)?.toDate ?? ''
  const minutesByDate = new Map<string, number>()
  const holidays = new Set(member.holidays.map((holiday) => holiday.date))
  for (const timeOff of member.timeOff) {
    // Only approved time off lowers the capacity the server reports, so pending leave is left out.
    if (timeOff.status !== 'approved') continue
    for (const date of listOverlapDates(timeOff.fromDate, timeOff.toDate, first, last)) {
      const day = member.schedule[weekdayName(date)]
      if (!day.enabled || holidays.has(date)) continue
      const minutes = Math.min(day.minutes, timeOff.minutesPerDay ?? day.minutes)
      minutesByDate.set(date, Math.min(day.minutes, (minutesByDate.get(date) ?? 0) + minutes))
    }
  }
  return [...minutesByDate.entries()]
    .filter(([, minutes]) => minutes > 0)
    .map(([date, minutes]) => ({ date, minutes }))
    .sort((left, right) => left.date.localeCompare(right.date))
}

/**
 * Joins days off into absences when only days off the schedule lie between them, so a weekend does not split
 * an absence but a working day does.
 *
 * @param days - Days off in date order.
 * @param schedule - Working schedule of the member.
 * @returns Absences with their first day, last day, and total minutes.
 */
function groupAbsences(
  days: readonly TimeOffDay[],
  schedule: WorkloadMemberSummary['schedule'],
): Array<{ fromDate: string; toDate: string; minutes: number }> {
  const absences: Array<{ fromDate: string; toDate: string; minutes: number }> = []
  const onlyDaysOffBetween = (fromDate: string, toDate: string) => {
    for (let date = addWorkloadCalendarDays(fromDate, 1); date < toDate; date = addWorkloadCalendarDays(date, 1)) {
      if (schedule[weekdayName(date)].enabled) return false
    }
    return true
  }
  for (const day of days) {
    const current = absences.at(-1)
    if (current && onlyDaysOffBetween(current.toDate, day.date)) {
      current.toDate = day.date
      current.minutes += day.minutes
    } else {
      absences.push({ fromDate: day.date, toDate: day.date, minutes: day.minutes })
    }
  }
  return absences
}

/**
 * Estimates how much of an assignment falls in each shown week. Like the server, it spreads the minutes evenly
 * over the days the member has working time left after holidays and approved time off, or over every day when
 * none has any.
 *
 * @param assignment - Assignment to split.
 * @param member - Member with schedule, holidays, and time off.
 * @param weeks - Week columns.
 * @returns Minutes per week in column order.
 */
function splitAssignmentByWeek(
  assignment: ResourceAssignment,
  member: WorkloadMemberSummary,
  weeks: readonly CapacityWeek[],
): number[] {
  const dates = listOverlapDates(assignment.fromDate, assignment.toDate, assignment.fromDate, assignment.toDate)
  const available = dates.filter((date) => availableMinutesOn(member, date) > 0)
  const spread = available.length > 0 ? available : dates
  if (spread.length === 0) return weeks.map(() => 0)
  const base = Math.floor(assignment.allocationMinutes / spread.length)
  const remainder = assignment.allocationMinutes % spread.length
  // The first `remainder` days get one extra minute, the same way the server keeps every minute.
  const minutesOn = (index: number) => base + (index < remainder ? 1 : 0)
  return weeks.map((week) =>
    spread.reduce((sum, date, index) => date >= week.fromDate && date <= week.toDate ? sum + minutesOn(index) : sum, 0)
  )
}

/**
 * Returns the working minutes a member has left on a date, by the same rule as the server's capacity.
 *
 * @param member - Member with schedule, holidays, and time off.
 * @param date - Local `YYYY-MM-DD` date.
 * @returns Scheduled minutes less approved time off, or zero on days off and holidays.
 */
function availableMinutesOn(member: WorkloadMemberSummary, date: string): number {
  const day = member.schedule[weekdayName(date)]
  if (!day.enabled || day.minutes === 0) return 0
  if (member.holidays.some((holiday) => holiday.date === date)) return 0
  const away = member.timeOff
    .filter((timeOff) => timeOff.status === 'approved' && timeOff.fromDate <= date && timeOff.toDate >= date)
    .reduce((sum, timeOff) => sum + Math.min(day.minutes, timeOff.minutesPerDay ?? day.minutes), 0)
  return Math.max(0, day.minutes - away)
}

/** Schedule keys in `Date#getUTCDay` order. */
const weekdayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const

/**
 * Returns the schedule key of a local date.
 *
 * @param date - Local `YYYY-MM-DD` date.
 * @returns The weekday name used by working schedules.
 */
function weekdayName(date: string): (typeof weekdayNames)[number] {
  return weekdayNames[new Date(`${date}T12:00:00Z`).getUTCDay()] ?? 'sunday'
}

/**
 * Lists the dates two inclusive ranges share.
 *
 * @param fromDate - First date of the first range.
 * @param toDate - Last date of the first range.
 * @param rangeFrom - First date of the second range.
 * @param rangeTo - Last date of the second range.
 * @returns Shared dates in order; empty when the ranges do not meet.
 */
function listOverlapDates(fromDate: string, toDate: string, rangeFrom: string, rangeTo: string): string[] {
  const dates: string[] = []
  const last = toDate < rangeTo ? toDate : rangeTo
  for (let date = fromDate > rangeFrom ? fromDate : rangeFrom; date <= last; date = addWorkloadCalendarDays(date, 1)) {
    dates.push(date)
  }
  return dates
}

/**
 * Builds the member rows from profiled members and directory members.
 *
 * @param members - Members with a workload profile.
 * @param directoryMembers - Team members from the directory.
 * @param loadsByMember - Weekly loads of profiled members.
 * @returns Rows with a schedule first, each group by name.
 */
function createRows(
  members: readonly WorkloadMemberSummary[],
  directoryMembers: readonly CapacityDirectoryMember[],
  loadsByMember: ReadonlyMap<string, CapacityWeekLoad[]>,
): MemberCapacityRow[] {
  const namesById = new Map(directoryMembers.map((member) => [member.id, member.name]))
  const profiled = members.map((member): MemberCapacityRow => ({
    memberId: member.memberId,
    name: member.displayName ?? namesById.get(member.memberId) ?? member.memberId,
    ...(member.role?.trim() ? { role: member.role.trim() } : {}),
    weeks: loadsByMember.get(member.memberId) ?? [],
  }))
  const profiledIds = new Set(members.map((member) => member.memberId))
  const unprofiled = directoryMembers
    .filter((member) => !profiledIds.has(member.id))
    .map((member): MemberCapacityRow => ({ memberId: member.id, name: member.name }))
  const byName = (left: MemberCapacityRow, right: MemberCapacityRow) => left.name.localeCompare(right.name)
  return [...profiled.sort(byName), ...unprofiled.sort(byName)]
}

/**
 * Compares unassigned requested time with the free time of members of the same role.
 *
 * @param snapshot - Snapshot with members and requests.
 * @param weeks - Week columns.
 * @param loadsByMember - Weekly loads of profiled members.
 * @param assignments - Assignments that are not canceled.
 * @returns Roles with a shortage first, then by name.
 */
function createRoleShortages(
  snapshot: WorkloadSnapshot,
  weeks: readonly CapacityWeek[],
  loadsByMember: ReadonlyMap<string, CapacityWeekLoad[]>,
  assignments: readonly ResourceAssignment[],
): RoleShortage[] {
  const roles = new Map<string, { role: string; memberCount: number; demand: number[]; free: number[] }>()
  const roleEntry = (role: string) => {
    const key = role.toLocaleLowerCase()
    const existing = roles.get(key)
    if (existing) return existing
    const created = { role, memberCount: 0, demand: weeks.map(() => 0), free: weeks.map(() => 0) }
    roles.set(key, created)
    return created
  }
  for (const member of snapshot.members) {
    const role = member.role?.trim()
    if (!role) continue
    const entry = roleEntry(role)
    entry.memberCount += 1
    for (const [index, load] of (loadsByMember.get(member.memberId) ?? []).entries()) {
      const used = load.confirmedMinutes + load.tentativeMinutes + load.otherTeamsMinutes
      entry.free[index] = (entry.free[index] ?? 0) + Math.max(0, load.capacityMinutes - used)
    }
  }
  const assignedByRequest = new Map<string, number>()
  for (const assignment of assignments) {
    if (!assignment.requestId) continue
    assignedByRequest.set(assignment.requestId, (assignedByRequest.get(assignment.requestId) ?? 0) + assignment.allocationMinutes)
  }
  for (const request of snapshot.requests) {
    const role = request.role?.trim()
    if (!role || (request.status !== 'open' && request.status !== 'partially-filled')) continue
    // The server total also counts confidential assignments the viewer cannot see.
    const unassigned = snapshot.unassignedRequestMinutes?.[request.id] ??
      Math.max(0, request.requestedMinutes - (assignedByRequest.get(request.id) ?? 0))
    if (unassigned === 0) continue
    const entry = roleEntry(role)
    const totalDays = countWorkloadCalendarDays(request.fromDate, request.toDate)
    for (const [index, week] of weeks.entries()) {
      const days = listOverlapDates(request.fromDate, request.toDate, week.fromDate, week.toDate).length
      entry.demand[index] = (entry.demand[index] ?? 0) + Math.round(unassigned * days / totalDays)
    }
  }
  return [...roles.values()]
    .map((entry): RoleShortage => {
      const balances = weeks.map((_, index): RoleWeekBalance => {
        const demandMinutes = entry.demand[index] ?? 0
        const freeMinutes = entry.free[index] ?? 0
        return { demandMinutes, freeMinutes, shortMinutes: Math.max(0, demandMinutes - freeMinutes) }
      })
      return {
        role: entry.role,
        memberCount: entry.memberCount,
        weeks: balances,
        shortMinutes: balances.reduce((sum, balance) => sum + balance.shortMinutes, 0),
      }
    })
    .sort((left, right) => right.shortMinutes - left.shortMinutes || left.role.localeCompare(right.role))
}

/**
 * Lists the time off and tentative assignments inside the shown weeks with their effect on the load.
 *
 * @param members - Members with time off.
 * @param weeks - Week columns.
 * @param loadsByMember - Weekly loads of profiled members.
 * @param assignments - Assignments that are not canceled.
 * @returns Impacts that push a week over capacity first, then by start date.
 */
function createImpacts(
  members: readonly WorkloadMemberSummary[],
  weeks: readonly CapacityWeek[],
  loadsByMember: ReadonlyMap<string, CapacityWeekLoad[]>,
  assignments: readonly ResourceAssignment[],
): CapacityImpact[] {
  const first = weeks[0]?.fromDate ?? ''
  const last = weeks.at(-1)?.toDate ?? ''
  const overlaps = (fromDate: string, toDate: string) => fromDate <= last && toDate >= first
  const weekIndexesOf = (fromDate: string, toDate: string) =>
    weeks.flatMap((week, index) => fromDate <= week.toDate && toDate >= week.fromDate ? [index] : [])
  const impacts: CapacityImpact[] = []
  for (const member of members) {
    const loads = loadsByMember.get(member.memberId) ?? []
    for (const absence of groupAbsences(listTimeOffDays(member, weeks), member.schedule)) {
      impacts.push({
        kind: 'time-off',
        id: `time-off:${member.memberId}:${absence.fromDate}`,
        memberId: member.memberId,
        fromDate: absence.fromDate,
        toDate: absence.toDate,
        minutes: absence.minutes,
        overWeekIndexes: weekIndexesOf(absence.fromDate, absence.toDate)
          .filter((index) => loads[index]?.state === 'over' || loads[index]?.state === 'over-if-tentative'),
        assignments: assignments.filter((assignment) =>
          assignment.memberId === member.memberId &&
          assignment.fromDate <= absence.toDate &&
          assignment.toDate >= absence.fromDate
        ),
      })
    }
  }
  const membersById = new Map(members.map((member) => [member.memberId, member]))
  for (const assignment of assignments) {
    if (assignment.status !== 'tentative' || !overlaps(assignment.fromDate, assignment.toDate)) continue
    const loads = loadsByMember.get(assignment.memberId) ?? []
    const member = membersById.get(assignment.memberId)
    const weeklyShares = member ? splitAssignmentByWeek(assignment, member, weeks) : []
    impacts.push({
      kind: 'tentative',
      id: `tentative:${assignment.id}`,
      memberId: assignment.memberId,
      fromDate: assignment.fromDate,
      toDate: assignment.toDate,
      minutes: assignment.allocationMinutes,
      overWeekIndexes: weekIndexesOf(assignment.fromDate, assignment.toDate)
        .filter((index) => {
          const load = loads[index]
          if (!load) return false
          if (load.state === 'over') return true
          // Only this assignment is confirmed, so other tentative work in the week does not count.
          const share = Math.min(load.tentativeMinutes, weeklyShares[index] ?? 0)
          return load.confirmedMinutes + load.otherTeamsMinutes + share > load.capacityMinutes
        }),
      assignment,
    })
  }
  return impacts.sort((left, right) =>
    Number(right.overWeekIndexes.length > 0) - Number(left.overWeekIndexes.length > 0) ||
    left.fromDate.localeCompare(right.fromDate) ||
    left.id.localeCompare(right.id)
  )
}
