import type { WorkItemSchedule } from '@mukuroji/contracts'
import {
  countTaskSchedulePolicyWorkingDays,
  createDefaultDateRangeTaskSchedule,
  createDefaultDueDateTaskSchedule,
  createDefaultMilestoneTaskSchedule,
  createDefaultUnscheduledTaskSchedule,
} from '../../tasks/model/taskSchedule'

/** Dates and mode entered in a Work Item's schedule editor. */
export type TeamIssueScheduleDraft = {
  /** Schedule mode chosen. */
  mode: WorkItemSchedule['mode']
  /** Start of a date range, or the date of a milestone, as `YYYY-MM-DD`; empty when not entered. */
  startDate: string
  /** End of a date range, or a deadline, as `YYYY-MM-DD`; empty when not entered. */
  endDate: string
}

/**
 * Narrows a schedule-mode select value to one schedule mode.
 *
 * @param value - Value of the select.
 * @returns The mode, or unscheduled for anything else.
 */
export function readTeamIssueScheduleMode(value: string): WorkItemSchedule['mode'] {
  if (value === 'due-date' || value === 'date-range' || value === 'milestone') return value
  return 'unscheduled'
}

/**
 * Builds the schedule a Work Item's editor asks for. The planned effort and the calendar the
 * schedule was counted with stay as they are: the effort has its own editor, and the calendar is
 * the Work Item's.
 *
 * @param draft - Mode and dates entered.
 * @param current - Schedule the Work Item has now.
 * @returns The new schedule, or undefined when a date is missing or invalid, a range ends before
 * it starts, or a range has no working day.
 */
export function createEditedTeamIssueSchedule(
  draft: TeamIssueScheduleDraft,
  current: WorkItemSchedule,
): WorkItemSchedule | undefined {
  const { plannedEffortMinutes } = current
  const calendarPolicy = {
    ...current.calendarPolicy,
    holidays: [...current.calendarPolicy.holidays],
    workingWeekdays: [...current.calendarPolicy.workingWeekdays],
  }
  try {
    if (draft.mode === 'unscheduled') {
      return { ...createDefaultUnscheduledTaskSchedule(plannedEffortMinutes), calendarPolicy }
    }
    if (draft.mode === 'due-date') {
      return { ...createDefaultDueDateTaskSchedule(draft.endDate, plannedEffortMinutes), calendarPolicy }
    }
    if (draft.mode === 'milestone') {
      return { ...createDefaultMilestoneTaskSchedule(draft.startDate, plannedEffortMinutes), calendarPolicy }
    }
    const range = createDefaultDateRangeTaskSchedule(draft.startDate, draft.endDate, plannedEffortMinutes)
    if (range.endDate < range.startDate) return undefined
    const durationDays = countTaskSchedulePolicyWorkingDays(range.startDate, range.endDate, calendarPolicy)
    return durationDays > 0 ? { ...range, calendarPolicy, durationDays } : undefined
  } catch {
    return undefined
  }
}
