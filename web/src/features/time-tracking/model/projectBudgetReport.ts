import {
  PROJECT_BUDGET_REPORT_MAX_POINTS,
  type ProjectBudgetReport,
  type ProjectBudgetReportInterval,
  type TimeBudget,
} from '@mukuroji/contracts'
import { countLocalDaysBetween, shiftLocalDate } from './timePeriod'
import type { TimeReportRange } from './timeReport'

/** Days before today the report starts when no budget period says otherwise. */
const DEFAULT_LOOKBACK_DAYS = 90

/** Longest range, in days, that the report shows day by day. */
const DAILY_RANGE_MAX_DAYS = 120

/**
 * Chooses the range a Project budget report opens with: the budget period when it has both
 * ends, otherwise the 90 days up to today.
 *
 * @param budget - Project budget, if any.
 * @param today - Today's local date.
 * @returns The range.
 */
export function resolveProjectBudgetReportRange(budget: TimeBudget | null | undefined, today: string): TimeReportRange {
  if (budget?.periodFrom && budget.periodTo && budget.periodFrom <= budget.periodTo) {
    return { from: budget.periodFrom, to: budget.periodTo }
  }
  return { from: shiftLocalDate(today, -DEFAULT_LOOKBACK_DAYS) ?? today, to: today }
}

/**
 * Chooses the series bucket for a range: days up to 120 days, weeks beyond.
 *
 * @param range - Report range.
 * @returns The bucket.
 */
export function chooseProjectBudgetReportInterval(range: TimeReportRange): ProjectBudgetReportInterval {
  const days = countLocalDaysBetween(range.from, range.to) ?? 0
  return days + 1 > DAILY_RANGE_MAX_DAYS ? 'week' : 'day'
}

/**
 * Reports whether the server accepts a range for the report.
 *
 * @param range - Report range.
 * @returns Whether the range is ordered and holds at most the allowed number of weeks.
 */
export function isProjectBudgetReportRangeValid(range: TimeReportRange): boolean {
  const days = countLocalDaysBetween(range.from, range.to)
  if (days === undefined || days < 0) return false
  // Weeks start on Monday, so count the Monday-based weeks the range touches, as the server does.
  const mondayOffset = (new Date(`${range.from}T00:00:00Z`).getUTCDay() + 6) % 7
  return Math.floor((mondayOffset + days) / 7) + 1 <= PROJECT_BUDGET_REPORT_MAX_POINTS
}

/**
 * Formats a performance index such as SPI or CPI.
 *
 * @param value - Index, if known.
 * @returns Two-decimal text, or a dash when unknown.
 */
export function formatPerformanceIndex(value: number | undefined): string {
  return value === undefined ? '—' : value.toFixed(2)
}

/**
 * Lists the points that a line cannot show because no known neighbour joins them, such as a
 * one-day range or a value between two missing ones, so they can be drawn as dots.
 *
 * @param values - Value per point.
 * @returns Indices of the isolated known values.
 */
export function listIsolatedPoints(values: ReadonlyArray<number | null>): number[] {
  return values.flatMap((value, index) => {
    if (value === null) return []
    const joined = (index > 0 && values[index - 1] !== null) || (index < values.length - 1 && values[index + 1] !== null)
    return joined ? [] : [index]
  })
}

/**
 * Index below which the Project counts as behind schedule or over cost. A small band under 1 is
 * treated as on plan so that the outlook does not flip on every day's rounding.
 */
const OUTLOOK_TOLERANCE = 0.95

/** Where the Project's cost ends up at completion if it keeps its current efficiency. */
export type ProjectBudgetCostOutlook =
  | {
      /** The estimate at completion stays within the plan. */
      kind: 'within'
      /** Whether the plan is the budget money or, without a budget amount, the baseline effort. */
      basis: 'money' | 'effort'
    }
  | {
      /** No estimate at completion can be made yet, such as cost recorded with nothing earned. */
      kind: 'unknown'
    }
  | {
      /** The estimate at completion exceeds the budget money. */
      kind: 'over-money'
      /** Amount over the budget, in minor units of `currency`. */
      overrunMinor: number
      /** ISO 4217 currency of the budget. */
      currency: string
    }
  | {
      /** Without a budget amount, the effort estimate at completion exceeds the baseline effort. */
      kind: 'over-effort'
      /** Minutes over the baseline effort. */
      overrunMinutes: number
    }

/** Whether the work keeps to the baseline schedule. */
export type ProjectBudgetScheduleOutlook = 'on-track' | 'behind' | 'unknown'

/** Plain-language forecast of a Project budget report: what happens if nothing changes. */
export type ProjectBudgetOutlook =
  | {
      /** Earned value is unknown (no baseline or no baseline effort), so nothing can be forecast. */
      kind: 'unknown'
    }
  | {
      /** Earned value is known. */
      kind: 'forecast'
      /** Cost at completion. */
      cost: ProjectBudgetCostOutlook
      /** Schedule verdict; `unknown` when no schedule performance index can be computed yet. */
      schedule: ProjectBudgetScheduleOutlook
      /** Schedule performance index the schedule verdict is based on, when known. */
      schedulePerformanceIndex?: number
      /** Cost performance index the cost verdict is based on, in money when a budget exists. */
      costPerformanceIndex?: number
    }

/**
 * Turns the earned value figures into the forecast the budget tab leads with.
 *
 * Cost is judged in the budget currency when the report has a budget, otherwise in baseline
 * effort. A schedule index at or above {@link OUTLOOK_TOLERANCE} counts as on plan; a projected
 * cost overrun is always shown with its amount, and the band only decides cost when no
 * estimate at completion exists.
 *
 * @param report - Loaded budget report.
 * @returns The outlook.
 */
export function describeProjectBudgetOutlook(report: ProjectBudgetReport): ProjectBudgetOutlook {
  const ev = report.earnedValue
  if (!ev) return { kind: 'unknown' }
  const money = ev.money
  const costPerformanceIndex = money ? money.costPerformanceIndex : ev.costPerformanceIndex
  const spi = ev.schedulePerformanceIndex
  return {
    kind: 'forecast',
    cost: resolveCostOutlook(report, costPerformanceIndex),
    schedule: spi === undefined ? 'unknown' : spi < OUTLOOK_TOLERANCE ? 'behind' : 'on-track',
    ...(spi === undefined ? {} : { schedulePerformanceIndex: spi }),
    ...(costPerformanceIndex === undefined ? {} : { costPerformanceIndex }),
  }
}

/**
 * Decides whether the cost at completion stays within the plan.
 *
 * @param report - Budget report with earned value.
 * @param costPerformanceIndex - Cost index the verdict uses.
 * @returns The cost outlook.
 */
function resolveCostOutlook(report: ProjectBudgetReport, costPerformanceIndex: number | undefined): ProjectBudgetCostOutlook {
  // A missing or zero index means nothing has been earned to project from, which is not a
  // favorable forecast.
  if (costPerformanceIndex === undefined || costPerformanceIndex <= 0) return { kind: 'unknown' }
  const money = report.earnedValue?.money
  const basis = money ? 'money' : 'effort'
  const variance = money ? money.varianceAtCompletionMinor : report.earnedValue?.varianceAtCompletionMinutes
  // Any projected overrun is shown with its amount, even inside the tolerance band, so the tab
  // never calls a cost over the budget "within" it.
  if (variance !== undefined && variance < 0) {
    return money
      ? { kind: 'over-money', overrunMinor: -variance, currency: money.currency }
      : { kind: 'over-effort', overrunMinutes: -variance }
  }
  if (variance !== undefined || costPerformanceIndex >= OUTLOOK_TOLERANCE) return { kind: 'within', basis }
  return { kind: 'unknown' }
}
