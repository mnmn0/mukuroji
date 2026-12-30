import type { TaskViewExportTable } from '../../../task-views/model/taskViewExport'
import {
  createTaskGanttImage,
  type TaskGanttImage,
  type TaskGanttImageBar,
  type TaskGanttImageColumn,
} from '../../../tasks/model/taskGanttImage'
import { resolveWorkItemAssignee } from '../../../work-items/model/workItemDisplay'
import { addDays, countDaysBetween, type PlanDateRange, type PlanRow } from './planRows'

/**
 * Fills the `{name}` placeholders of a translated text in one pass, so a value is written as it is:
 * a view name holding `$&` or `{date}` is neither read as a replacement pattern nor filled again.
 * A placeholder without a value stays as written.
 *
 * @param template - Translated text with `{name}` placeholders.
 * @param values - Text for each placeholder, by name.
 * @returns The text with every known placeholder filled.
 */
export function fillPlanText(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/gu, (placeholder: string, name: string) =>
    Object.hasOwn(values, name) ? (values[name] ?? placeholder) : placeholder)
}

/** Headings and texts the plan's exports print, already translated. */
export type PlanExportLabels = {
  /** WBS column heading. */
  wbs: string
  /** Work Item key column heading. */
  key: string
  /** Task column heading. */
  title: string
  /** Assignee column heading; an unassigned line leaves the cell empty. */
  assignee: string
  /** Planned start column heading. */
  start: string
  /** Planned end column heading. */
  end: string
  /** Baseline start column heading. */
  baselineStart: string
  /** Baseline end column heading. */
  baselineEnd: string
  /** Days behind the baseline column heading. */
  baselineDelay: string
  /** Actual start column heading. */
  actualStart: string
  /** Actual end column heading. */
  actualEnd: string
  /** Days the actual end is after the planned end column heading. */
  completionDelay: string
  /** Changes awaiting approval column heading. */
  pending: string
  /** Text of a move awaiting approval, with `{date}`. */
  pendingMove: string
  /** Text of a new end awaiting approval, with `{date}`. */
  pendingResize: string
  /** View column heading. */
  view: string
}

/**
 * Lays the plan's lines out as a table for a CSV or Excel download: one line per Work Item with
 * its WBS number, dates, baseline, actual dates, and changes awaiting approval. Each line also names the view it
 * came from, since a table file has no title, so a reader can tell a filtered plan from the whole.
 *
 * @param rows - Plan lines in display order.
 * @param labels - Translated headings and texts.
 * @param viewName - Name of the view the lines come from.
 * @returns The table to download.
 */
export function createPlanExportTable(rows: readonly PlanRow[], labels: PlanExportLabels, viewName: string): TaskViewExportTable {
  return {
    columns: [
      labels.wbs,
      labels.key,
      labels.title,
      labels.assignee,
      labels.start,
      labels.end,
      labels.baselineStart,
      labels.baselineEnd,
      labels.baselineDelay,
      labels.actualStart,
      labels.actualEnd,
      labels.completionDelay,
      labels.pending,
      labels.view,
    ],
    rows: rows.map((row) => [
      row.wbsNumber ?? '',
      row.workItem.key ?? '',
      row.workItem.title,
      row.workItem.assigneeUserId ? resolveWorkItemAssignee(row.workItem) ?? '' : '',
      row.planned?.startDate ?? '',
      row.planned?.endDate ?? '',
      row.baseline?.startDate ?? '',
      row.baseline?.endDate ?? '',
      row.baselineEndDelayDays ?? '',
      row.actual?.startDate ?? '',
      row.actual?.endDate ?? '',
      row.completionDelayDays ?? '',
      row.pendingChanges
        .map((change) => `${change.title}: ${(change.type === 'move' ? labels.pendingMove : labels.pendingResize).replace('{date}', change.date)}`)
        .join(' / '),
      viewName,
    ]),
  }
}

/** Texts the plan's image prints, already translated. */
export type PlanImageLabels = {
  /** Title printed above the chart; it should name the period with years, as columns show only months and days. */
  title: string
  /** Heading of the label column. */
  labelHeader: string
}

/** Days per timeline column: one day while the plan is short, a week once it is long. */
const PLAN_IMAGE_DAY_LIMIT = 92
const PLAN_IMAGE_DAY_COLUMN_WIDTH = 34
const PLAN_IMAGE_WEEK_COLUMN_WIDTH = 56
const PLAN_IMAGE_LABEL_WIDTH = 360
const PLAN_IMAGE_ROW_HEIGHT = 32
const PLAN_IMAGE_BAR_TOP = 6
const PLAN_IMAGE_BAR_HEIGHT = 14
const PLAN_IMAGE_BASELINE_TOP = 23
const PLAN_IMAGE_BASELINE_HEIGHT = 5
const PLAN_IMAGE_INDENT = 14

/**
 * Draws the plan's timeline as one image: each line's planned bar and its baseline, with today
 * marked. A short plan has a column per day, a long one a column per week. Columns name the month
 * where it starts, so the title carries the years.
 *
 * @param rows - Plan lines in display order.
 * @param window - Dates the timeline covers.
 * @param today - Today as `YYYY-MM-DD`.
 * @param labels - Translated title and heading.
 * @returns The image as SVG with its size.
 */
export function createPlanGanttImage(
  rows: readonly PlanRow[],
  window: PlanDateRange,
  today: string,
  labels: PlanImageLabels,
): TaskGanttImage {
  const totalDays = countDaysBetween(window.startDate, window.endDate) + 1
  const daysPerColumn = totalDays <= PLAN_IMAGE_DAY_LIMIT ? 1 : 7
  const columnWidth = daysPerColumn === 1 ? PLAN_IMAGE_DAY_COLUMN_WIDTH : PLAN_IMAGE_WEEK_COLUMN_WIDTH
  const dayWidth = columnWidth / daysPerColumn
  const columnCount = Math.ceil(totalDays / daysPerColumn)
  const columns: TaskGanttImageColumn[] = Array.from({ length: columnCount }, (_, index) => {
    const startDate = addDays(window.startDate, index * daysPerColumn)
    const endDate = addDays(startDate, daysPerColumn - 1)
    return {
      // A day column names its month on the first column and on each month's first day.
      label: daysPerColumn === 1 && index > 0 && startDate.slice(8) !== '01' ? String(Number(startDate.slice(8))) : formatMonthDay(startDate),
      isToday: startDate <= today && today <= endDate,
      isNonWorking: false,
    }
  })
  /** Places a date range on the image's timeline. */
  const place = (range: PlanDateRange) => {
    const left = Math.max(0, countDaysBetween(window.startDate, range.startDate)) * dayWidth
    const right = Math.min(totalDays, countDaysBetween(window.startDate, range.endDate) + 1) * dayWidth
    return { left, width: Math.max(dayWidth, right - left) }
  }
  const todayOffset = countDaysBetween(window.startDate, today)
  return createTaskGanttImage({
    title: labels.title,
    labelHeader: labels.labelHeader,
    labelWidth: PLAN_IMAGE_LABEL_WIDTH,
    columns,
    columnWidth,
    rows: rows.map((row) => {
      const bars: TaskGanttImageBar[] = []
      if (row.planned) {
        const mode = row.workItem.schedule.mode
        bars.push({
          kind: mode === 'milestone' || mode === 'due-date' ? mode : 'date-range',
          top: PLAN_IMAGE_BAR_TOP,
          height: PLAN_IMAGE_BAR_HEIGHT,
          ...place(row.planned),
        })
      }
      if (row.baseline) {
        bars.push({ kind: 'baseline', top: PLAN_IMAGE_BASELINE_TOP, height: PLAN_IMAGE_BASELINE_HEIGHT, ...place(row.baseline) })
      }
      return {
        kind: 'task',
        label: [row.wbsNumber, row.workItem.title].filter(Boolean).join(' '),
        indent: row.depth * PLAN_IMAGE_INDENT,
        bars,
      }
    }),
    rowTops: Array.from({ length: rows.length + 1 }, (_, index) => index * PLAN_IMAGE_ROW_HEIGHT),
    externalLaneHeight: 0,
    ...(todayOffset >= 0 && todayOffset < totalDays ? { todayX: (todayOffset + 0.5) * dayWidth } : {}),
  })
}

/**
 * Writes a date as `M/D`.
 *
 * @param date - Date as `YYYY-MM-DD`.
 * @returns The month and day without leading zeros.
 */
function formatMonthDay(date: string): string {
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`
}
