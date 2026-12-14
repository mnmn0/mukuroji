import type { CanonicalWorkItem, WorkItemScheduleCalendarPolicy, WorkItemScheduleOperation } from '@mukuroji/contracts'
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
 * resize never moves the end before the start, so the shortest range is one day.
 *
 * @param workItem - Work Item whose bar is changed.
 * @param planned - Range planned now.
 * @param draft - Change being made.
 * @returns The range to draw in place of the planned one.
 */
export function applyPlanBarDraft(workItem: CanonicalWorkItem, planned: PlanDateRange, draft: PlanBarDraft): PlanDateRange {
  if (draft.kind === 'move') {
    const startDate = addDays(planned.startDate, draft.days)
    const { schedule } = workItem
    const endDate = schedule.mode === 'date-range'
      ? findWorkingDayEnd(startDate, schedule.durationDays, schedule.calendarPolicy) ?? addDays(planned.endDate, draft.days)
      : addDays(planned.endDate, draft.days)
    return { startDate, endDate }
  }
  const endDate = addDays(planned.endDate, draft.days)
  return { startDate: planned.startDate, endDate: endDate < planned.startDate ? planned.startDate : endDate }
}

/** Longest span, in calendar days, searched for the last working day of a moved range. */
const MAX_WORKING_DAY_SEARCH_DAYS = 3660

/**
 * Finds the date that holds the last of a number of working days counted from a start date.
 *
 * @param startDate - First date counted.
 * @param durationDays - Working days the range holds.
 * @param policy - Working weekdays and holidays.
 * @returns The end date, or undefined when the policy has no working day within reach.
 */
function findWorkingDayEnd(
  startDate: string,
  durationDays: number,
  policy: WorkItemScheduleCalendarPolicy,
): string | undefined {
  if (durationDays <= 0) return undefined
  const holidays = new Set(policy.holidays)
  const weekdays = new Set(policy.workingWeekdays)
  let remaining = durationDays
  for (let offset = 0; offset < MAX_WORKING_DAY_SEARCH_DAYS; offset += 1) {
    const date = addDays(startDate, offset)
    const weekday = weekdayNames[new Date(`${date}T00:00:00.000Z`).getUTCDay()]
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
    if (draft.days === 0) return undefined
    return { type: 'move', targetDate: workItem.schedule.mode === 'date-range' ? next.startDate : next.endDate }
  }
  if (next.endDate === planned.endDate) return undefined
  return { type: 'resize', endDate: next.endDate }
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
 * last date of the plan still shows where it goes. The scale stays the same during a drag
 * because the window depends only on the saved plan.
 *
 * @param window - Range of the saved plan.
 * @returns The same range with {@link PLAN_EDIT_MARGIN_DAYS} more days on each side.
 */
export function widenPlanWindowForEditing(window: PlanDateRange): PlanDateRange {
  return {
    startDate: addDays(window.startDate, -PLAN_EDIT_MARGIN_DAYS),
    endDate: addDays(window.endDate, PLAN_EDIT_MARGIN_DAYS),
  }
}
