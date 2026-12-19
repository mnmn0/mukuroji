import type { CanonicalWorkItem, WorkItemScheduleOperation, WorkspaceWeekStartDay } from '@mukuroji/contracts'
import type { MessageKey } from '../../../shared/i18n/i18n'
import { unscheduleTaskSchedule } from '../../../tasks/model/taskSchedule'
import { addDays, type PlanRow } from './planRows'

/** Plan lines laid out on one calendar month. */
export type PlanCalendarMonth = {
  /**
   * Cells of the month grid, row by row, seven to a week starting on the Workspace week start day.
   * A cell outside the month is undefined.
   */
  cells: (string | undefined)[]
  /** Lines placed on each date of the month, keyed by `YYYY-MM-DD`. */
  linesByDate: ReadonlyMap<string, PlanRow[]>
  /** Lines with no dates; they are listed apart so a date can be given to them. */
  unscheduled: PlanRow[]
}

/** Short weekday labels, Sunday first. */
export const planWeekdayKeys = [
  'plan.calendar.day.sun',
  'plan.calendar.day.mon',
  'plan.calendar.day.tue',
  'plan.calendar.day.wed',
  'plan.calendar.day.thu',
  'plan.calendar.day.fri',
  'plan.calendar.day.sat',
] as const satisfies readonly MessageKey[]

/** A card being moved from the keyboard, before the move is reviewed. */
export type PlanCalendarDraft = {
  /** Key of the line being moved, as {@link createPlanRowKey} builds it. */
  rowKey: string
  /** Signed number of days the card has moved. */
  days: number
  /**
   * Date a card with no dates was placed on before it moved, when it is being given a date from
   * the keyboard.
   */
  from?: string
}

/**
 * Builds the key that names one plan line across Teams.
 *
 * @param row - Plan line.
 * @returns `teamId:workItemId`.
 */
export function createPlanRowKey(row: PlanRow): string {
  return `${row.workItem.teamId}:${row.workItem.id}`
}

/**
 * Finds the date a line sits on in the calendar: the start of a date range, otherwise the
 * deadline or milestone date. Moving the card moves this date.
 *
 * @param row - Plan line.
 * @returns The date in `YYYY-MM-DD` form, or undefined when the line has no dates.
 */
export function resolvePlanCalendarDate(row: PlanRow): string | undefined {
  if (!row.planned) return undefined
  return row.workItem.schedule.mode === 'date-range' ? row.planned.startDate : row.planned.endDate
}

/**
 * Lays plan lines out on a month. A line being moved from the keyboard is drawn on the date it
 * is being moved to, even when that date is in another month.
 *
 * @param rows - Plan lines in display order.
 * @param month - Month in `YYYY-MM` form.
 * @param weekStartDay - Day the Workspace week starts on; 0 is Sunday.
 * @param draft - Card being moved, if any.
 * @returns The month grid, the lines on each date, and the lines with no dates.
 */
export function createPlanCalendarMonth(
  rows: readonly PlanRow[],
  month: string,
  weekStartDay: WorkspaceWeekStartDay,
  draft?: PlanCalendarDraft,
): PlanCalendarMonth {
  const first = `${month}-01`
  const dates: string[] = []
  for (let date = first; date.startsWith(month); date = addDays(date, 1)) dates.push(date)
  const leading = (new Date(`${first}T00:00:00.000Z`).getUTCDay() - weekStartDay + 7) % 7
  const cells: (string | undefined)[] = [...Array.from({ length: leading }, () => undefined), ...dates]
  while (cells.length % 7 !== 0) cells.push(undefined)

  const linesByDate = new Map<string, PlanRow[]>()
  const unscheduled: PlanRow[] = []
  for (const row of rows) {
    const placing = draft?.rowKey === createPlanRowKey(row) ? draft.from : undefined
    const date = resolvePlanCalendarDate(row) ?? placing
    if (!date) {
      unscheduled.push(row)
      continue
    }
    const shown = draft?.rowKey === createPlanRowKey(row) ? addDays(date, draft.days) : date
    if (!shown.startsWith(month)) continue
    const lines = linesByDate.get(shown)
    if (lines) lines.push(row)
    else linesByDate.set(shown, [row])
  }
  return { cells, linesByDate, unscheduled }
}

/**
 * Builds the schedule change of dropping a card on a date: a line with dates moves so that its
 * calendar date lands there, and a line with no dates gets that date as its deadline.
 *
 * @param row - Line whose card was dropped.
 * @param date - Date dropped on, in `YYYY-MM-DD` form.
 * @returns The operation to preview, or undefined when the card did not move.
 */
export function createPlanCalendarDropOperation(row: PlanRow, date: string): WorkItemScheduleOperation | undefined {
  const current = resolvePlanCalendarDate(row)
  if (current === date) return undefined
  if (current) return { type: 'move', targetDate: date }
  return { type: 'replace', schedule: createDeadlineSchedule(row.workItem.schedule, date) }
}

/**
 * Builds the schedule change of a card moved a number of days from the keyboard.
 *
 * @param row - Line whose card was moved.
 * @param days - Signed number of days.
 * @returns The operation to preview, or undefined when the line has no dates or did not move.
 */
export function createPlanCalendarShiftOperation(row: PlanRow, days: number): WorkItemScheduleOperation | undefined {
  const current = resolvePlanCalendarDate(row)
  if (!current || days === 0) return undefined
  return { type: 'move', targetDate: addDays(current, days) }
}

/**
 * Builds the schedule change of taking a line's dates away, keeping its calendar policy and
 * planned effort.
 *
 * @param row - Line dropped on the "no dates" list.
 * @returns The operation to preview, or undefined when the line already has no dates.
 */
export function createPlanCalendarUnscheduleOperation(row: PlanRow): WorkItemScheduleOperation | undefined {
  if (!row.planned) return undefined
  return { type: 'replace', schedule: unscheduleTaskSchedule(row.workItem.schedule) }
}

/**
 * Moves a month by a signed number of months.
 *
 * @param month - Month in `YYYY-MM` form.
 * @param delta - Signed number of months.
 * @returns The moved month in `YYYY-MM` form.
 */
export function shiftPlanMonth(month: string, delta: number): string {
  const [year = 0, monthNumber = 1] = month.split('-').map(Number)
  const index = year * 12 + monthNumber - 1 + delta
  const nextYear = Math.floor(index / 12)
  const nextMonth = index - nextYear * 12 + 1
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`
}

/**
 * Gives an unscheduled schedule a deadline, keeping its calendar policy and planned effort.
 *
 * @param schedule - Current schedule.
 * @param date - New deadline.
 * @returns A deadline schedule.
 */
function createDeadlineSchedule(schedule: CanonicalWorkItem['schedule'], date: string): CanonicalWorkItem['schedule'] {
  return {
    calendarPolicy: schedule.calendarPolicy,
    dueDate: date,
    mode: 'due-date',
    ...(schedule.plannedEffortMinutes === undefined ? {} : { plannedEffortMinutes: schedule.plannedEffortMinutes }),
  }
}

/** How the plan is drawn: as lines on a timeline, or as cards on a month calendar. */
export type PlanLayout = 'timeline' | 'calendar'

/** Layouts the plan offers, in the order the switch shows them. */
export const planLayouts: readonly PlanLayout[] = ['timeline', 'calendar']

/**
 * Reads the plan layout from the URL's `layout` parameter.
 *
 * @param searchParams - Current search parameters.
 * @returns `calendar` when the URL asks for it, otherwise `timeline`.
 */
export function readPlanLayout(searchParams: URLSearchParams): PlanLayout {
  return searchParams.get('layout') === 'calendar' ? 'calendar' : 'timeline'
}

/**
 * Writes the plan layout into the URL's `layout` parameter, leaving it out for the timeline.
 *
 * @param searchParams - Current search parameters, left unchanged.
 * @param layout - Layout to show.
 * @returns New search parameters.
 */
export function writePlanLayout(searchParams: URLSearchParams, layout: PlanLayout): URLSearchParams {
  const next = new URLSearchParams(searchParams)
  if (layout === 'calendar') next.set('layout', 'calendar')
  else next.delete('layout')
  return next
}
