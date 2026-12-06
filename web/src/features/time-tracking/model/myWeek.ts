import type {
  CanonicalWorkItem,
  MyTimesheet,
  TimeEntry,
  TimeEntryCandidate,
  TimeEntryCandidates,
  TimeEntryCategory,
  TimeEntrySource,
  WeeklyReportResponse,
} from '@mukuroji/contracts'
import { buildPersonalWeeklyReport, type PersonalWeeklyReport, type PersonalWeeklyReportItem } from './personalWeeklyReport'
import { splitTimeEntryMinutesByDay } from './timeEntryLifecycle'
import { readIndirectMinutes, readLocalNoon } from './timePeriod'

/** One Team's stored weekly report of the week, as read. */
export type MyWeekReportRead =
  | {
      /** The report was read. */
      status: 'loaded'
      /** Saved notes and latest submission of the Team. */
      report: WeeklyReportResponse
    }
  | {
      /** The report could not be read. */
      status: 'failed'
      /** Error of the read, kept so a session failure can sign the member out. */
      error: unknown
    }

/** Stored weekly reports of the week, keyed by Team ID, for every Team that takes one. */
export type MyWeekReportReads = Readonly<Record<string, MyWeekReportRead>>

/** Fields of a Work Item that the week's time rows name. */
export type MyWeekWorkItem = Pick<CanonicalWorkItem, 'assignedProjectId' | 'id' | 'key' | 'teamId' | 'title'>

/** Inputs of {@link buildMyWeek}. */
export type MyWeekInput = {
  /** Local days of the week, week start day first, as `YYYY-MM-DD`. */
  days: readonly string[]
  /** Today's local date as `YYYY-MM-DD`. */
  today: string
  /** The member's own time of every Team they can view. */
  timesheet: MyTimesheet
  /** Work Items the member owns or contributes to, across Teams, as the server returned them. */
  workItems: readonly CanonicalWorkItem[]
  /** Other Work Items the member recorded time on, read only to name their rows. */
  otherWorkItems: readonly MyWeekWorkItem[]
  /** Stored weekly reports of the Teams that take one; undefined while they load. */
  reportReads: MyWeekReportReads | undefined
  /** Time candidates of the week; absent while they load or when they could not be read. */
  candidates?: TimeEntryCandidates
}

/** One Team's part of the member's week. */
export type MyWeekTeam = {
  /** Team ID. */
  teamId: string
  /** Team name. */
  name: string
  /** Whether the member records time and submits a weekly report in the Team. */
  canRecordTime: boolean
  /** Whether the member manages time in the Team. */
  canManageTeam: boolean
  /** Minutes the member recorded in the Team inside the week. */
  totalMinutes: number
  /** Draft and rejected entries, sent with the week's submission. */
  pendingEntries: TimeEntry[]
  /** Facts of the Team's weekly report, from the member's Work Items and entries in the Team. */
  facts: PersonalWeeklyReport
  /** The Team's stored weekly report; absent for a Team without one and while reports load. */
  report?: MyWeekReportRead
}

/** Fields every time row has. */
type MyWeekRowBase = {
  /** Stable row key across Teams. */
  key: string
  /** Team the time is recorded in. */
  teamId: string
  /** Team name. */
  teamName: string
  /** Minutes per local date inside the week. */
  minutesByDay: Readonly<Record<string, number>>
  /** Minutes of the row inside the week. */
  totalMinutes: number
  /** Entries of the row, oldest first. */
  entries: TimeEntry[]
  /** Whether a manager sent an entry of the row back. */
  hasRejected: boolean
}

/** Time recorded on one Work Item, or one kind of indirect work, in one Team. */
export type MyWeekRow =
  | (MyWeekRowBase & {
      /** Time on a Work Item. */
      kind: 'work-item'
      /** Work Item ID within the Team. */
      workItemId: string
      /** Short reference such as `ABC-123`, when known. */
      workItemKey?: string
      /** Work Item title, when the member can read the Work Item. */
      title?: string
      /** Project of the Work Item, when it has one. */
      projectId?: string
      /** Work category shared by every entry of the row, when they share one. */
      category?: TimeEntryCategory
      /** Candidates of days the row holds no time on yet, by date. */
      candidates: TimeEntryCandidate[]
    })
  | (MyWeekRowBase & {
      /** Indirect work without a Work Item, such as a meeting. */
      kind: 'indirect'
      /** Work category; absent for indirect work saved without one. */
      category?: TimeEntryCategory
      /** How the time was recorded. */
      source: TimeEntrySource
    })

/** A Work Item of the weekly report, with the Team it belongs to. */
export type MyWeekReportItem = PersonalWeeklyReportItem & {
  /** Team of the Work Item. */
  teamId: string
}

/** A Work Item listed under "done this week", with what happened to it. */
export type MyWeekDoneItem = MyWeekReportItem & {
  /** Completed in the week, started in the week, or only worked on. */
  progress: 'completed' | 'started' | 'worked'
}

/** Weekly report facts of every Team that takes a report, read as one draft. */
export type MyWeekReportFacts = {
  /** Work Items completed, started, or worked on in the week. */
  done: MyWeekDoneItem[]
  /** Work Items planned for next week. */
  next: MyWeekReportItem[]
  /** Open Work Items past their planned end. */
  overdue: MyWeekReportItem[]
}

/**
 * Time the member has not recorded yet, suggested from their own actions, in Teams where they
 * record time. Each candidate is on a day its Work Item holds no time on, so confirming one never
 * adds to recorded time of the same day and Work Item.
 */
export type MyWeekCandidates = {
  /** Candidates by date, then Team and Work Item. */
  items: TimeEntryCandidate[]
  /** Candidate minutes per local date, kept apart from recorded minutes. */
  minutesByDay: Readonly<Record<string, number>>
  /** Candidate minutes of the week. */
  totalMinutes: number
  /** False when the server stopped reading the member's actions at its limit, so some are missing. */
  complete: boolean
  /**
   * False while the candidates are not read, as before their first read or after it failed: an
   * empty list then does not mean the week has nothing to confirm.
   */
  loaded: boolean
}

/** State of the week's time: nothing recorded, waiting to be submitted, sent back, or submitted. */
export type MyWeekTimeState = 'empty' | 'draft' | 'rejected' | 'submitted'

/** The member's week across every Team. */
export type MyWeek = {
  /** Local days of the week, week start day first. */
  days: string[]
  /** Days shown as columns: weekdays, and a weekend day with time on it. */
  shownDays: string[]
  /** Teams in directory order. */
  teams: MyWeekTeam[]
  /** Time rows: Work Items first, then indirect work, largest first; a Work Item with only candidates has a row too. */
  rows: MyWeekRow[]
  /** Recorded minutes per local date across Teams. */
  minutesByDay: Readonly<Record<string, number>>
  /** Recorded minutes across Teams inside the week. */
  totalMinutes: number
  /** Time candidates still to confirm. */
  candidates: MyWeekCandidates
  /** State of the week's time. */
  timeState: MyWeekTimeState
  /** Weekly report facts across the Teams that take a report. */
  report: MyWeekReportFacts
  /** Stored weekly reports, passed through so the notes editor can follow new reads. */
  reportReads: MyWeekReportReads | undefined
}

/**
 * Builds the member's week across Teams: the time table with the candidates still to confirm,
 * each Team's weekly report facts and stored report, and one weekly report draft read across Teams.
 *
 * A candidate is kept only in a Team where the member records time, inside the week, and on a day
 * its Work Item holds no time on; a read of candidates older than the time read cannot then offer
 * time already recorded.
 *
 * The result is deterministic for the same inputs and reads only what the server returned to
 * the member.
 *
 * @param input - Week, today, time, Work Items, and stored reports.
 * @returns The week.
 */
export function buildMyWeek(input: MyWeekInput): MyWeek {
  const days = [...input.days]
  const workItems = new Map<string, MyWeekWorkItem>()
  for (const workItem of [...input.otherWorkItems, ...input.workItems]) {
    workItems.set(workItemKey(workItem.teamId, workItem.id), workItem)
  }
  const rows = new Map<string, MutableRow>()
  const minutesByDay: Record<string, number> = {}
  let totalMinutes = 0
  const teams: MyWeekTeam[] = []
  for (const team of input.timesheet.teams) {
    let teamMinutes = 0
    for (const entry of team.entries) {
      const split = splitTimeEntryMinutesByDay(entry, days)
      if (split.size === 0) continue
      const row = readRow(rows, team, entry, workItems)
      row.entries.push(entry)
      row.hasRejected ||= entry.status === 'rejected'
      if (row.kind === 'work-item' && row.category !== entry.category) row.mixedCategory = true
      for (const [day, minutes] of split) {
        row.minutesByDay[day] = (row.minutesByDay[day] ?? 0) + minutes
        row.totalMinutes += minutes
        minutesByDay[day] = (minutesByDay[day] ?? 0) + minutes
        teamMinutes += minutes
      }
    }
    totalMinutes += teamMinutes
    const report = team.canRecordTime ? input.reportReads?.[team.teamId] : undefined
    teams.push({
      teamId: team.teamId,
      name: team.name,
      canRecordTime: team.canRecordTime,
      canManageTeam: team.canManageTeam,
      totalMinutes: teamMinutes,
      pendingEntries: team.entries.filter((entry) => entry.status === 'draft' || entry.status === 'rejected'),
      facts: buildPersonalWeeklyReport({
        weekDays: days,
        today: input.today,
        workItems: input.workItems.filter((workItem) => workItem.teamId === team.teamId),
        entries: team.entries,
        workItemTitles: Object.fromEntries([...workItems.values()]
          .filter((workItem) => workItem.teamId === team.teamId)
          .map((workItem) => [workItem.id, workItem.title])),
      }),
      ...(report ? { report } : {}),
    })
  }
  const candidates = placeCandidates(rows, input, workItems)
  const entries = input.timesheet.teams.flatMap((team) => team.entries)
  return {
    days,
    shownDays: days.filter((day) => (minutesByDay[day] ?? 0) > 0 || (candidates.minutesByDay[day] ?? 0) > 0 || isWeekday(day)),
    teams,
    rows: [...rows.values()].map(toRow).sort(compareRows),
    minutesByDay,
    totalMinutes,
    candidates,
    timeState: entries.some((entry) => entry.status === 'rejected')
      ? 'rejected'
      : entries.some((entry) => entry.status === 'draft')
        ? 'draft'
        : entries.length > 0 ? 'submitted' : 'empty',
    report: mergeReportFacts(teams.filter((team) => team.canRecordTime), workItems),
    reportReads: input.reportReads,
  }
}

/** A row while entries are added to it. */
type MutableRow = (Extract<MyWeekRow, { kind: 'work-item' }> & {
  /** Whether the row's entries carry different categories. */
  mixedCategory: boolean
  /** Writable minutes per day. */
  minutesByDay: Record<string, number>
}) | (Extract<MyWeekRow, { kind: 'indirect' }> & {
  /** Writable minutes per day. */
  minutesByDay: Record<string, number>
})

/**
 * Keys a Work Item by Team, since Work Item IDs are unique only within their Team.
 *
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @returns The key.
 */
function workItemKey(teamId: string, workItemId: string): string {
  return `${teamId}\u0000${workItemId}`
}

/**
 * Finds or starts the row an entry belongs to: its Work Item, or its kind of indirect work.
 *
 * @param rows - Rows so far, keyed by row key.
 * @param team - Team of the entry.
 * @param team.teamId - Team ID.
 * @param team.name - Team name.
 * @param entry - Entry to place.
 * @param workItems - Known Work Items keyed by {@link workItemKey}.
 * @returns The row.
 */
function readRow(
  rows: Map<string, MutableRow>,
  team: { teamId: string; name: string },
  entry: TimeEntry,
  workItems: ReadonlyMap<string, MyWeekWorkItem>,
): MutableRow {
  const key = entry.workItemId === undefined
    ? `${team.teamId}\u0000indirect\u0000${entry.category ?? ''}`
    : workItemKey(team.teamId, entry.workItemId)
  const existing = rows.get(key)
  if (existing) return existing
  const base = { key, teamId: team.teamId, teamName: team.name, minutesByDay: {}, totalMinutes: 0, entries: [], hasRejected: false }
  if (entry.workItemId === undefined) {
    const row: MutableRow = { ...base, kind: 'indirect', source: entry.source, ...(entry.category === undefined ? {} : { category: entry.category }) }
    rows.set(key, row)
    return row
  }
  const row = createWorkItemRow(team, entry.workItemId, workItems, entry.projectId, entry.category)
  rows.set(key, row)
  return row
}

/**
 * Starts the row of a Work Item, named from the known Work Items.
 *
 * @param team - Team of the Work Item.
 * @param team.teamId - Team ID.
 * @param team.name - Team name.
 * @param workItemId - Work Item ID within the Team.
 * @param workItems - Known Work Items keyed by {@link workItemKey}.
 * @param projectId - Project recorded on the first entry, used when the Work Item is unknown.
 * @param category - Work category of the first entry.
 * @returns The empty row.
 */
function createWorkItemRow(
  team: { teamId: string; name: string },
  workItemId: string,
  workItems: ReadonlyMap<string, MyWeekWorkItem>,
  projectId?: string,
  category?: TimeEntryCategory,
): MutableRow {
  const key = workItemKey(team.teamId, workItemId)
  const workItem = workItems.get(key)
  const rowProjectId = workItem?.assignedProjectId ?? projectId
  return {
    key,
    teamId: team.teamId,
    teamName: team.name,
    minutesByDay: {},
    totalMinutes: 0,
    entries: [],
    hasRejected: false,
    kind: 'work-item',
    workItemId,
    ...(workItem?.key === undefined ? {} : { workItemKey: workItem.key }),
    ...(workItem === undefined ? {} : { title: workItem.title }),
    ...(rowProjectId === undefined ? {} : { projectId: rowProjectId }),
    ...(category === undefined ? {} : { category }),
    candidates: [],
    mixedCategory: false,
  }
}

/**
 * Places each candidate on its Work Item's row, starting a row for a Work Item without time.
 * Candidates outside the week, in a Team where the member does not record time, or on a day
 * their Work Item already holds time on are left out.
 *
 * @param rows - Rows of the recorded time, keyed by row key; candidates are added to them.
 * @param input - Week, time, and candidates.
 * @param workItems - Known Work Items keyed by {@link workItemKey}.
 * @returns The candidates kept, with their minutes per day.
 */
function placeCandidates(
  rows: Map<string, MutableRow>,
  input: MyWeekInput,
  workItems: ReadonlyMap<string, MyWeekWorkItem>,
): MyWeekCandidates {
  const days = new Set(input.days)
  const recordable = new Map(input.timesheet.teams.filter((team) => team.canRecordTime).map((team) => [team.teamId, team]))
  const items: TimeEntryCandidate[] = []
  const minutesByDay: Record<string, number> = {}
  let totalMinutes = 0
  for (const candidate of input.candidates?.candidates ?? []) {
    const team = recordable.get(candidate.teamId)
    if (!team || !days.has(candidate.date)) continue
    const key = workItemKey(candidate.teamId, candidate.workItemId)
    const row = rows.get(key) ?? createWorkItemRow(team, candidate.workItemId, workItems)
    if (row.kind !== 'work-item' || (row.minutesByDay[candidate.date] ?? 0) > 0) continue
    rows.set(key, row)
    row.candidates.push(candidate)
    items.push(candidate)
    minutesByDay[candidate.date] = (minutesByDay[candidate.date] ?? 0) + candidate.minutes
    totalMinutes += candidate.minutes
  }
  return { items, minutesByDay, totalMinutes, complete: input.candidates?.complete ?? true, loaded: input.candidates !== undefined }
}

/**
 * Finishes a row: a Work Item row whose entries disagree on the category shows none.
 *
 * @param row - Row with its entries.
 * @returns The row as shown.
 */
function toRow(row: MutableRow): MyWeekRow {
  if (row.kind === 'indirect') return row
  const { mixedCategory, category, ...rest } = row
  return mixedCategory || category === undefined ? rest : { ...rest, category }
}

/**
 * Orders Work Items before indirect work, then larger rows first, then by name.
 *
 * @param left - First row.
 * @param right - Second row.
 * @returns Sort order.
 */
function compareRows(left: MyWeekRow, right: MyWeekRow): number {
  if (left.kind !== right.kind) return left.kind === 'work-item' ? -1 : 1
  return right.totalMinutes - left.totalMinutes || left.key.localeCompare(right.key)
}

/**
 * Tells whether a local date falls on Monday to Friday.
 *
 * @param day - Local `YYYY-MM-DD` date.
 * @returns Whether it is a weekday.
 */
function isWeekday(day: string): boolean {
  const weekday = readLocalNoon(day).getDay()
  return weekday !== 0 && weekday !== 6
}

/**
 * Reads the Teams' weekly report facts as one draft: each Work Item once, under what happened to
 * it in the week.
 *
 * @param teams - Teams that take a weekly report.
 * @param workItems - Known Work Items keyed by {@link workItemKey}, for the key of a worked-on row.
 * @returns Done, next, and overdue Work Items.
 */
function mergeReportFacts(teams: readonly MyWeekTeam[], workItems: ReadonlyMap<string, MyWeekWorkItem>): MyWeekReportFacts {
  const done: MyWeekDoneItem[] = []
  const next: MyWeekReportItem[] = []
  const overdue: MyWeekReportItem[] = []
  for (const { teamId, facts } of teams) {
    const listed = new Set<string>()
    for (const item of facts.completed) {
      done.push({ ...item, teamId, progress: 'completed' })
      listed.add(item.id)
    }
    for (const item of facts.started) {
      done.push({ ...item, teamId, progress: 'started' })
      listed.add(item.id)
    }
    for (const row of facts.time) {
      if (row.indirect || listed.has(row.workItemId)) continue
      const key = workItems.get(workItemKey(teamId, row.workItemId))?.key
      done.push({ id: row.workItemId, ...(key === undefined ? {} : { key }), title: row.title, minutes: row.minutes, teamId, progress: 'worked' })
    }
    next.push(...facts.upcoming.map((item) => ({ ...item, teamId })))
    overdue.push(...facts.overdue.map((item) => ({ ...item, teamId })))
  }
  return { done, next: next.sort(compareReportItems), overdue: overdue.sort(compareReportItems) }
}

/**
 * Orders report items by planned end date (unscheduled last), then by key and title.
 *
 * @param left - First item.
 * @param right - Second item.
 * @returns Sort order.
 */
function compareReportItems(left: MyWeekReportItem, right: MyWeekReportItem): number {
  const leftDate = left.plannedEndDate ?? '9999-12-31'
  const rightDate = right.plannedEndDate ?? '9999-12-31'
  if (leftDate !== rightDate) return leftDate < rightDate ? -1 : 1
  return `${left.key ?? ''} ${left.title}`.localeCompare(`${right.key ?? ''} ${right.title}`)
}

/**
 * Chooses the day whose candidates a phone lists: the day the member picked, else today, else the
 * first day with candidates.
 *
 * @param candidates - Candidates of the week.
 * @param picked - Day the member picked, if any.
 * @param today - Today's local date.
 * @returns The day, or undefined when there are no candidates.
 */
export function chooseCandidateDay(candidates: MyWeekCandidates, picked: string | undefined, today: string): string | undefined {
  const days = new Set(candidates.items.map((candidate) => candidate.date))
  if (picked !== undefined && days.has(picked)) return picked
  if (days.has(today)) return today
  return candidates.items[0]?.date
}

/** Where a step of the week stands. */
export type MyWeekStepStatus = 'done' | 'current' | 'upcoming'

/** The three steps of finishing a week, in order. */
export type MyWeekSteps = {
  /** Checking the time. */
  time: MyWeekStepStatus
  /** Checking the weekly report. */
  report: MyWeekStepStatus
  /** Submitting both. */
  submit: MyWeekStepStatus
}

/**
 * Tells where the week stands in its three steps: the time is checked once the candidates were
 * read and nothing waits to be submitted or confirmed (also when the week holds no time), the
 * report once every Team holds the version on screen, and the week is submitted when both are.
 *
 * @param week - The week.
 * @param hasReportToSubmit - Whether a Team's weekly report differs from what it holds.
 * @returns Status of each step.
 */
export function describeMyWeekSteps(week: MyWeek, hasReportToSubmit: boolean): MyWeekSteps {
  // A week without time has nothing to submit, so only its candidates and report are left. Unread
  // candidates may still wait to be confirmed, so the time is not checked until they are read.
  const timeDone = (week.timeState === 'submitted' || week.timeState === 'empty') &&
    week.candidates.loaded && week.candidates.items.length === 0
  if (timeDone && !hasReportToSubmit) return { time: 'done', report: 'done', submit: 'done' }
  if (!timeDone) return { time: 'current', report: 'upcoming', submit: 'upcoming' }
  return { time: 'done', report: 'current', submit: 'upcoming' }
}

/** Candidates ready to confirm together, or the ones whose typed hours cannot be read. */
export type CandidateConfirmationPlan =
  | {
    /** The hours of every candidate could be read. */
    kind: 'ready'
    /** Each candidate with the minutes to record. */
    confirmations: Array<{
      /** Candidate to confirm. */
      candidate: TimeEntryCandidate
      /** Minutes to record. */
      minutes: number
    }>
  }
  | {
    /** Some typed hours could not be read, so nothing is confirmed. */
    kind: 'invalid'
    /** Candidates whose typed hours could not be read. */
    candidates: TimeEntryCandidate[]
  }

/**
 * Settles the minutes to record for candidates confirmed together: the hours typed in a candidate's
 * editor when there are any, otherwise its suggested minutes.
 *
 * @param list - Candidates to confirm.
 * @param typedHours - Hours typed per candidate ID.
 * @returns The confirmations, or the candidates whose typed hours are invalid.
 */
export function planCandidateConfirmations(
  list: readonly TimeEntryCandidate[],
  typedHours: Readonly<Record<string, string>>,
): CandidateConfirmationPlan {
  const confirmations: Array<{ candidate: TimeEntryCandidate, minutes: number }> = []
  const invalid: TimeEntryCandidate[] = []
  for (const candidate of list) {
    const typed = typedHours[candidate.id]
    const minutes = typed === undefined ? candidate.minutes : readIndirectMinutes(typed)
    if (minutes === undefined) invalid.push(candidate)
    else confirmations.push({ candidate, minutes })
  }
  return invalid.length > 0 ? { kind: 'invalid', candidates: invalid } : { kind: 'ready', confirmations }
}
