import {
  WORK_ITEM_SCHEDULE_MAX_DATE_SPAN_DAYS,
  WORK_ITEM_SCHEDULE_MIN_YEAR,
  type CanonicalWorkItem,
  type WorkItemScheduleCalendarPolicy,
  type WorkItemScheduleOperation,
} from '@mukuroji/contracts'
import { addDays, countDaysBetween, type PlanDateRange } from './planRows'

/** How a plan bar is being changed: moved as a whole, or its end dragged. */
export type PlanBarEditKind = 'move' | 'resize'

/** A bar change the person is making, before the server has previewed it. */
export type PlanBarDraft = {
  /** Whether the bar is moved or its end changed. */
  kind: PlanBarEditKind
  /** Calendar days the bar moves, or its end moves; negative moves back. */
  days: number
}

/**
 * Tells whether a Work Item's end can be changed on its own, which only a date range allows; a
 * deadline or a milestone is a single date and can only be moved.
 *
 * @param workItem - Work Item whose bar is changed.
 * @returns Whether the bar's end can be dragged.
 */
export function canResizePlanBar(workItem: CanonicalWorkItem): boolean {
  return workItem.schedule.mode === 'date-range'
}

/**
 * Works out the range a bar shows while it is being changed.
 *
 * A moved date range keeps its working days, as the server does: the end is the date that holds
 * its last working day counted from the new start under the Work Item's calendar policy. A
 * resized date range keeps at least one working day: its end never goes before the first working
 * day from its start. A change the server could not place leaves the planned range as it is.
 *
 * @param workItem - Work Item whose bar is changed.
 * @param planned - Range planned now.
 * @param draft - Change being made.
 * @returns The range to draw in place of the planned one.
 */
export function applyPlanBarDraft(workItem: CanonicalWorkItem, planned: PlanDateRange, draft: PlanBarDraft): PlanDateRange {
  if (draft.days === 0) return planned
  const { schedule } = workItem
  if (draft.kind === 'move') {
    const startDate = addDays(planned.startDate, draft.days)
    if (schedule.mode !== 'date-range') {
      const endDate = addDays(planned.endDate, draft.days)
      return isPlanDateInRange(startDate) && isPlanDateInRange(endDate) ? { startDate, endDate } : planned
    }
    const endDate = isPlanDateInRange(startDate)
      ? findWorkingDayEnd(startDate, schedule.durationDays, schedule.calendarPolicy)
      : undefined
    return endDate && isPlanDateInRange(endDate) ? { startDate, endDate } : planned
  }
  const endDate = addDays(planned.endDate, draft.days)
  if (!isPlanDateInRange(endDate)) return planned
  const earliestEnd = schedule.mode === 'date-range'
    ? findWorkingDayEnd(planned.startDate, 1, schedule.calendarPolicy) ?? planned.startDate
    : planned.startDate
  return { startDate: planned.startDate, endDate: endDate < earliestEnd ? earliestEnd : endDate }
}

/** First date the server accepts in a schedule. */
const PLAN_MIN_DATE = `${String(WORK_ITEM_SCHEDULE_MIN_YEAR).padStart(4, '0')}-01-01`

/** Last date the server accepts in a schedule. */
const PLAN_MAX_DATE = '9999-12-31'

/**
 * Tells whether a date lies within the dates the server accepts in a schedule.
 *
 * @param date - Date as `YYYY-MM-DD`.
 * @returns Whether the date can be planned.
 */
function isPlanDateInRange(date: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= PLAN_MIN_DATE && date <= PLAN_MAX_DATE
}

/**
 * Finds the date that holds the last of a number of working days counted from a start date,
 * searching as far as the server does.
 *
 * @param startDate - First date counted.
 * @param durationDays - Working days the range holds.
 * @param policy - Working weekdays and holidays.
 * @returns The end date, or undefined when the policy has no such working day within reach.
 */
function findWorkingDayEnd(
  startDate: string,
  durationDays: number,
  policy: WorkItemScheduleCalendarPolicy,
): string | undefined {
  if (durationDays <= 0) return undefined
  const holidays = new Set(policy.holidays)
  const weekdays = new Set(policy.workingWeekdays)
  if (weekdays.size === 0) return undefined
  const start = new Date(`${startDate}T00:00:00.000Z`)
  let remaining = durationDays
  for (let offset = 0; offset < WORK_ITEM_SCHEDULE_MAX_DATE_SPAN_DAYS; offset += 1) {
    const day = new Date(start)
    day.setUTCDate(start.getUTCDate() + offset)
    const date = day.toISOString().slice(0, 10)
    if (date > PLAN_MAX_DATE) return undefined
    const weekday = weekdayNames[day.getUTCDay()]
    if (weekday && weekdays.has(weekday) && !holidays.has(date)) {
      remaining -= 1
      if (remaining === 0) return date
    }
  }
  return undefined
}

/** Calendar policy weekday names, Sunday first, as `Date#getUTCDay` numbers them. */
const weekdayNames: readonly WorkItemScheduleCalendarPolicy['workingWeekdays'][number][] = [
  'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday',
]

/**
 * Turns a bar change into the schedule operation the server previews and confirms.
 *
 * A move names the new start of a date range, or the new date of a deadline or milestone; a
 * resize names the new end of a date range.
 *
 * @param workItem - Work Item whose bar is changed.
 * @param planned - Range planned now.
 * @param draft - Change being made.
 * @returns The operation, or undefined when the change moves nothing or is not allowed.
 */
export function createPlanScheduleOperation(
  workItem: CanonicalWorkItem,
  planned: PlanDateRange,
  draft: PlanBarDraft,
): WorkItemScheduleOperation | undefined {
  if (draft.kind === 'resize' && !canResizePlanBar(workItem)) return undefined
  const next = applyPlanBarDraft(workItem, planned, draft)
  if (draft.kind === 'move') {
    if (next.startDate === planned.startDate && next.endDate === planned.endDate) return undefined
    return { type: 'move', targetDate: workItem.schedule.mode === 'date-range' ? next.startDate : next.endDate }
  }
  if (next.endDate === planned.endDate) return undefined
  return { type: 'resize', endDate: next.endDate }
}

/** What a date typed for a line's first bar allows: a bar on it, or why not. */
export type PlanPlaceDateCheck =
  | {
      /** The date is a working day the bar can start and end on. */
      kind: 'ready'
      /** The checked date, as `YYYY-MM-DD`. */
      date: string
    }
  | {
      /** The date is still being typed, or lies outside the dates the server accepts. */
      kind: 'incomplete'
    }
  | {
      /** The date is a day off under the Work Item's calendar. */
      kind: 'non-working'
    }

/**
 * Checks a date typed for a line's first bar. A date still being typed, or one the server does not
 * accept, is incomplete; a day off under the Work Item's calendar would leave a range with no
 * working day, which the server refuses.
 *
 * @param workItem - Work Item with no dates.
 * @param value - Value of the date field.
 * @returns Whether the date can carry the bar.
 */
export function checkPlanPlaceDate(workItem: CanonicalWorkItem, value: string): PlanPlaceDateCheck {
  if (!isPlanDateInRange(value)) return { kind: 'incomplete' }
  const parsed = new Date(`${value}T00:00:00.000Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return { kind: 'incomplete' }
  return findWorkingDayEnd(value, 1, workItem.schedule.calendarPolicy) === value ? { kind: 'ready', date: value } : { kind: 'non-working' }
}

/**
 * Builds the schedule change that gives a line with no dates a one-day bar on a chosen date. The
 * calendar and effort stay; the server works out the duration again when it previews the change.
 *
 * @param workItem - Work Item with no dates.
 * @param date - Day the bar starts and ends on, in `YYYY-MM-DD` form.
 * @returns The operation to preview, or undefined when the Work Item already has dates.
 */
export function createPlanPlaceBarOperation(workItem: CanonicalWorkItem, date: string): WorkItemScheduleOperation | undefined {
  const { schedule } = workItem
  if (schedule.mode !== 'unscheduled') return undefined
  return {
    type: 'replace',
    schedule: {
      calendarPolicy: schedule.calendarPolicy,
      durationDays: 1,
      endDate: date,
      mode: 'date-range',
      startDate: date,
      ...(schedule.plannedEffortMinutes === undefined ? {} : { plannedEffortMinutes: schedule.plannedEffortMinutes }),
    },
  }
}

/**
 * Converts a pointer movement across the timeline into whole calendar days.
 *
 * @param deltaPixels - Horizontal pointer movement in pixels.
 * @param trackWidth - Width of the timeline in pixels.
 * @param window - Range the timeline covers.
 * @returns The movement in days, rounded to the nearest day.
 */
export function pixelsToPlanDays(deltaPixels: number, trackWidth: number, window: PlanDateRange): number {
  if (trackWidth <= 0) return 0
  const totalDays = countDaysBetween(window.startDate, window.endDate) + 1
  const days = Math.round((deltaPixels / trackWidth) * totalDays)
  return Object.is(days, -0) ? 0 : days
}

/** Days of room the timeline keeps before and after the plan while bars can be edited. */
export const PLAN_EDIT_MARGIN_DAYS = 7

/**
 * Widens the timeline while bars can be edited, so a bar moved or stretched past the first or
 * last date of the plan still shows where it goes, without going past the dates the server
 * accepts. The scale stays the same during a drag
 * because the window depends only on the saved plan.
 *
 * @param window - Range of the saved plan.
 * @returns The same range with {@link PLAN_EDIT_MARGIN_DAYS} more days on each side.
 */
export function widenPlanWindowForEditing(window: PlanDateRange): PlanDateRange {
  const startDate = addDays(window.startDate, -PLAN_EDIT_MARGIN_DAYS)
  const endDate = addDays(window.endDate, PLAN_EDIT_MARGIN_DAYS)
  return {
    startDate: isPlanDateInRange(startDate) ? startDate : PLAN_MIN_DATE,
    endDate: isPlanDateInRange(endDate) ? endDate : PLAN_MAX_DATE,
  }
}
