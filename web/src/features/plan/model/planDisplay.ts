import type { CanonicalWorkItem, TaskViewDefinition, WorkItemConfiguration } from '@mukuroji/contracts'
import { resolveTaskScheduleEndDate, resolveTaskScheduleStartDate } from '../../../tasks/model/taskSchedule'
import {
  createTaskGanttScaledColumns,
  resolveTaskGanttColumnWidth,
  resolveTaskGanttProgressVarianceDays,
  type TaskCalendarPeriods,
  type TaskGanttScale,
  type TaskGanttTimelineColumn,
} from '../../../tasks/model/taskGanttTimeline'
import type { TaskGanttDisplaySettings } from '../../../tasks/model/taskGanttDisplay'
import { resolveWorkItemEffortColumnValue } from '../../../work-items/model/workItemEffort'
import { addDays, countDaysBetween, type PlanDateRange } from './planRows'

/** How the plan's timeline is drawn: its scale, one-line lines, and the progress line. */
export type PlanDisplay = TaskGanttDisplaySettings

/** The display of a timeline fitted to the width, with neither one-line lines nor the progress line. */
export const defaultPlanDisplay: PlanDisplay = { scale: 'auto', isCompact: false, showsProgressLine: false }

/**
 * Reads the timeline's display from a view, so a saved view keeps its scale, one-line lines, and
 * progress line as the Gantt chart of the lists did.
 *
 * @param definition - Effective view.
 * @returns The display, with the defaults for what the view leaves out.
 */
export function readPlanDisplay(definition: TaskViewDefinition): PlanDisplay {
  const { ganttCompactRows, ganttProgressLine, ganttScale } = definition.layout.displayOptions
  return { scale: ganttScale ?? 'auto', isCompact: ganttCompactRows ?? false, showsProgressLine: ganttProgressLine ?? false }
}

/**
 * Writes the timeline's display into a view.
 *
 * @param definition - Effective view.
 * @param display - Display to keep.
 * @returns The view with the display in its display options.
 */
export function writePlanDisplay(definition: TaskViewDefinition, display: PlanDisplay): TaskViewDefinition {
  return {
    ...definition,
    layout: {
      ...definition.layout,
      displayOptions: {
        ...definition.layout.displayOptions,
        ganttCompactRows: display.isCompact,
        ganttProgressLine: display.showsProgressLine,
        ganttScale: display.scale,
      },
    },
  }
}

/** A timeline drawn on a calendar scale: a fixed width per day, scrolling sideways. */
export type PlanTimelineScale = {
  /** Scale used, coarser than asked for when the range needs too many columns. */
  scale: Exclude<TaskGanttScale, 'auto'>
  /** Columns from the first to the last, each a day, week, month, or quarter. */
  columns: readonly TaskGanttTimelineColumn[]
  /** Range from the first column's first day to the last column's last day. */
  range: PlanDateRange
  /** Width of the timeline in pixels. */
  width: number
}

/**
 * Lays the timeline out on a calendar scale. The range widens to whole columns, so the bars,
 * which are placed by day, line up with the column edges.
 *
 * @param timeline - Range the plan's lines cover.
 * @param scale - Scale asked for; `auto` fits the timeline to the width instead.
 * @param periods - Week start day and fiscal year start month of the Workspace.
 * @returns The scaled timeline, or `undefined` for `auto`.
 */
export function createPlanTimelineScale(
  timeline: PlanDateRange,
  scale: TaskGanttScale,
  periods: TaskCalendarPeriods,
): PlanTimelineScale | undefined {
  if (scale === 'auto') return undefined
  const scaled = createTaskGanttScaledColumns(timeline, scale, periods)
  const first = scaled.columns[0]
  const last = scaled.columns[scaled.columns.length - 1]
  if (!first || !last) return undefined
  return {
    scale: scaled.scale,
    columns: scaled.columns,
    range: { startDate: first.startDate, endDate: last.endDate },
    width: (countDaysBetween(first.startDate, last.endDate) + 1) * resolvePlanDayWidth(scaled.scale),
  }
}

/** Average days in one column of each calendar scale. */
const planColumnDays: Readonly<Record<Exclude<TaskGanttScale, 'auto'>, number>> = {
  day: 1,
  week: 7,
  month: 365.25 / 12,
  quarter: 365.25 / 4,
}

/**
 * Gives the width of one day on a calendar scale. The bars, today's line, and the progress line
 * are placed by day, so the timeline keeps one width per day and the column headings follow it: a
 * month or quarter column is as wide as its days, and the same month is equally wide whatever range
 * is shown.
 *
 * @param scale - Calendar scale shown.
 * @returns Pixels per day, so an average column is as wide as the scale's column width.
 */
function resolvePlanDayWidth(scale: Exclude<TaskGanttScale, 'auto'>): number {
  return resolveTaskGanttColumnWidth(scale) / planColumnDays[scale]
}

/** Planned dates and progress rate of a plan line, as the progress line reads them. */
export type PlanRowProgress = {
  /** First planned day, or the last one when only that is set. */
  startDate?: string
  /** Last planned day, or the first one when only that is set. */
  endDate?: string
  /** Progress rate from 0 through 100, when the Team's settings define one. */
  progressPercent?: number
}

/**
 * Reads where a plan line's work stands.
 *
 * @param workItem - Work Item of the line.
 * @param configuration - Settings of the Work Item's Team that say how progress is counted, or
 *   `null` while they are not read.
 * @returns Only the values the line has.
 */
export function resolvePlanRowProgress(
  workItem: CanonicalWorkItem,
  configuration: Pick<WorkItemConfiguration, 'progressMode'> | null,
): PlanRowProgress {
  // Without the Team's settings the rate is unknown, so the line sits on today's line rather than
  // at a rate counted another way.
  const progressPercent = configuration ? resolveWorkItemEffortColumnValue(workItem, 'progress', configuration) : undefined
  const startDate = resolveTaskScheduleStartDate(workItem.schedule) ?? resolveTaskScheduleEndDate(workItem.schedule)
  const endDate = resolveTaskScheduleEndDate(workItem.schedule) ?? startDate
  return {
    ...(startDate ? { startDate } : {}),
    ...(endDate ? { endDate } : {}),
    ...(progressPercent === undefined ? {} : { progressPercent }),
  }
}

/**
 * Places a line's point of the progress line (イナズマ線) on the timeline, in percent of its width.
 * The point sits where the done share of the planned days ends, so a point left of today means the
 * line is behind. A line without dates or a rate, one finished before today, and one not due to
 * start yet sit on today's line, as on the Gantt chart of the lists.
 *
 * @param progress - Planned dates and rate of the line.
 * @param today - Today as `YYYY-MM-DD`.
 * @param timeline - Range the timeline covers.
 * @returns The point's position from the left edge, from 0 through 100.
 */
export function placePlanProgressPoint(progress: PlanRowProgress, today: string, timeline: PlanDateRange): number {
  const total = countDaysBetween(timeline.startDate, timeline.endDate) + 1
  /** Turns days from the timeline's start into percent, kept inside the timeline. */
  const toPercent = (days: number) => (Math.min(Math.max(days, 0), total) / total) * 100
  // Today's line is drawn at the start of today, as on each line's timeline.
  const todayPercent = toPercent(countDaysBetween(timeline.startDate, today))
  const { startDate, endDate, progressPercent } = progress
  if (startDate === undefined || endDate === undefined || progressPercent === undefined || endDate < startDate) return todayPercent
  const rate = Math.min(Math.max(progressPercent, 0), 100)
  if (rate >= 100 && endDate < today) return todayPercent
  if (rate <= 0 && today < startDate) return todayPercent
  const doneDays = ((countDaysBetween(startDate, endDate) + 1) * rate) / 100
  return toPercent(countDaysBetween(timeline.startDate, startDate) + doneDays)
}

/** How one plan line stands on the progress line, told in words. */
export type PlanProgressStanding = {
  /** Title of the line's Work Item. */
  title: string
  /** Days ahead (positive) or behind (negative), or `undefined` without dates or a rate. */
  varianceDays?: number
}

/**
 * Tells how far a line's work is from today, for those who cannot see the drawn line.
 *
 * @param title - Title of the line's Work Item.
 * @param progress - Planned dates and rate of the line.
 * @param today - Today as `YYYY-MM-DD`.
 * @returns The line's standing.
 */
export function describePlanProgressStanding(title: string, progress: PlanRowProgress, today: string): PlanProgressStanding {
  const varianceDays = resolveTaskGanttProgressVarianceDays({ today, ...progress })
  return { title, ...(varianceDays === undefined ? {} : { varianceDays }) }
}

/**
 * Counts the lines behind, ahead, and on schedule. A line without dates or a rate is in none of
 * the counts: its point sits on today's line, but whether it is on schedule is not known.
 *
 * @param standings - Standings of the lines.
 * @returns The three counts.
 */
export function countPlanProgressStandings(standings: readonly PlanProgressStanding[]): { behind: number; ahead: number; onSchedule: number } {
  let behind = 0
  let ahead = 0
  let onSchedule = 0
  for (const { varianceDays } of standings) {
    if (varianceDays === undefined) continue
    if (varianceDays < 0) behind += 1
    else if (varianceDays > 0) ahead += 1
    else onSchedule += 1
  }
  return { behind, ahead, onSchedule }
}

/**
 * Lists the days of a day-scale timeline that are not working days, so the timeline can shade
 * them. A week or coarser column mixes working and non-working days, so it is not shaded.
 *
 * @param scaled - Scaled timeline.
 * @param isWorkingDate - Tells whether a day is a working day.
 * @returns The non-working days, in order.
 */
export function listPlanNonWorkingDates(scaled: PlanTimelineScale, isWorkingDate: (date: string) => boolean): string[] {
  if (scaled.scale !== 'day') return []
  const dates: string[] = []
  for (let date = scaled.range.startDate; date <= scaled.range.endDate; date = addDays(date, 1)) {
    if (!isWorkingDate(date)) dates.push(date)
  }
  return dates
}
