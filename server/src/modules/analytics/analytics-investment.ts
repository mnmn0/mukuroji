import {
  UNCLASSIFIED_INVESTMENT_GROUP_KEY,
  type AnalyticsGroup,
  type AnalyticsMetricKey,
  type AnalyticsSnapshot,
  type AnalyticsTableRow,
  type AnalyticsWidget,
  type InvestmentGroup,
} from '@mukuroji/contracts'

/** Metric keys that split recorded time by investment category (ADR 0150). */
export type AnalyticsInvestmentMetric = 'investment-person-months' | 'investment-share' | 'investment-cost'

/** One investment category as the query names it, `unclassified` included. */
export type AnalyticsInvestmentCategory = {
  /** Category key, or `unclassified` for time without a category. */
  key: string
  /** Name the Workspace gave the category; the key for a built-in category it did not name. */
  label: string
  /** Accounting group, or `unclassified` for time without a category. */
  group: InvestmentGroup | typeof UNCLASSIFIED_INVESTMENT_GROUP_KEY
}

/** Time one Team recorded in the period on one investment category. */
export type AnalyticsInvestmentCell = {
  /** Team that recorded the time. */
  teamId: string
  /** Investment category key, or `unclassified`. */
  categoryKey: string
  /** Recorded minutes. */
  minutes: number
  /** Billable cost in minor units keyed by ISO 4217 currency. */
  costMinorByCurrency: Readonly<Record<string, number>>
}

/** Time by investment category the API read for one Analytics run (ADR 0150). */
export type AnalyticsInvestment = {
  /** Categories in the Workspace's order, `unclassified` last. */
  categories: readonly AnalyticsInvestmentCategory[]
  /** Working hours the Workspace counts as one person-month. */
  personMonthHours: number
  /** ISO 4217 default currency of the Workspace, the currency of `investment-cost`. */
  currency: string
  /** Number of decimals of the currency's minor unit. */
  currencyFractionDigits: number
  /** Teams whose time was read: the Teams of the scope the viewer manages as a whole. */
  measuredTeamIds: readonly string[]
  /** Teams of the scope whose time the viewer may not read, left out. */
  unmeasuredTeamCount: number
  /** Time of the measured Teams by category; a category without time has no cell. */
  cells: readonly AnalyticsInvestmentCell[]
  /**
   * Keys of the Teams of the report scope (`scope:<teamId>`) and of those the viewer manages as a
   * whole (`whole-team:<teamId>`), sorted. The snapshot permission scope fixes them (ADR 0150).
   */
  teamScopeKeys: readonly string[]
}

/** Warning of an investment widget computed by a run that cannot read time, such as a scheduled delivery. */
export const ANALYTICS_INVESTMENT_UNAVAILABLE_WARNING = 'Investment categories are not available for this run.'

/** Most Teams one query reads time for; a larger scope fails with `413`. */
export const MAX_ANALYTICS_INVESTMENT_TEAMS = 20

/**
 * Returns whether a metric splits recorded time by investment category.
 *
 * @param metric - Metric key.
 * @returns Whether the metric is an investment metric.
 */
export function isAnalyticsInvestmentMetric(metric: AnalyticsMetricKey): metric is AnalyticsInvestmentMetric {
  return metric === 'investment-person-months' || metric === 'investment-share' || metric === 'investment-cost'
}

/**
 * Returns whether a query has an investment widget.
 *
 * @param query - Normalized query.
 * @returns Whether the API must read time by investment category before computing the snapshot.
 */
export function analyticsQueryReadsInvestment(query: { widgets: readonly Pick<AnalyticsWidget, 'metric'>[] }) {
  return query.widgets.some((widget) => isAnalyticsInvestmentMetric(widget.metric))
}

/**
 * Returns whether a stored snapshot read time by investment category, so its permission check must
 * read the investment Team scope again. A scheduled delivery cannot read time, so its investment widgets carry
 * only the unavailable warning.
 *
 * @param snapshot - Stored snapshot.
 * @returns Whether an investment widget of the snapshot was computed.
 */
export function analyticsSnapshotReadInvestment(snapshot: Pick<AnalyticsSnapshot, 'widgets'>) {
  return snapshot.widgets.some((widget) =>
    isAnalyticsInvestmentMetric(widget.metric) && !widget.warnings.includes(ANALYTICS_INVESTMENT_UNAVAILABLE_WARNING))
}

/** The parts of a widget result that an investment widget computes. */
export type AnalyticsInvestmentWidgetParts = {
  /** Value of the whole scope. */
  value: number | null
  /** Teams that gave the value. */
  sampleSize: number
  /** Category, accounting group, or Team groups. */
  groups: AnalyticsGroup[]
  /** One row per category for a table widget. */
  rows: AnalyticsTableRow[]
  /** Notes on time left out. */
  warnings: string[]
  /** Workspace currency of an `investment-cost` value and of a table's cost column. */
  currency?: string
}

/** Minutes and Workspace-currency cost of a set of cells. */
type InvestmentTotals = {
  /** Recorded minutes. */
  minutes: number
  /** Billable cost in the Workspace currency, in minor units. */
  costMinor: number
}

/**
 * Computes an investment widget from the time the API read (ADR 0150).
 *
 * Person-months are hours divided by the Workspace's hours per person-month. A share is a group's
 * hours divided by the hours of the whole scope; without a grouping it is the share of Capex.
 * Cost is the billable cost in the Workspace currency; cost in other currencies is left out with a
 * warning.
 *
 * @param widget - Investment widget, grouped by nothing, investment category, accounting group, or
 *   (except `investment-share`) Team.
 * @param investment - Time the API read.
 * @returns The widget parts.
 */
export function createAnalyticsInvestmentWidgetParts(
  widget: Pick<AnalyticsWidget, 'type' | 'groupBy'> & { metric: AnalyticsInvestmentMetric },
  investment: AnalyticsInvestment,
): AnalyticsInvestmentWidgetParts {
  const groupOf = new Map(investment.categories.map((category) => [category.key, category.group]))
  const cells = [...investment.cells].sort((left, right) =>
    left.teamId.localeCompare(right.teamId) || left.categoryKey.localeCompare(right.categoryKey))
  const all = sum(cells, investment.currency)
  const value = (totals: InvestmentTotals): number | null => calculate(widget.metric, totals, all, investment)
  const byCategory = (key: string) => sum(cells.filter((cell) => cell.categoryKey === key), investment.currency)
  const byGroup = (group: string) =>
    sum(cells.filter((cell) => (groupOf.get(cell.categoryKey) ?? UNCLASSIFIED_INVESTMENT_GROUP_KEY) === group), investment.currency)
  const groups: AnalyticsGroup[] = []
  const dimension = widget.groupBy?.dimension
  if (dimension === 'investment-category') {
    for (const category of investment.categories) {
      const totals = byCategory(category.key)
      if (totals.minutes === 0 && totals.costMinor === 0) continue
      groups.push({ key: category.key, label: category.label, value: value(totals), sampleSize: countTeams(cells, (cell) => cell.categoryKey === category.key) })
    }
  } else if (dimension === 'investment-group') {
    for (const group of ['capex', 'opex', UNCLASSIFIED_INVESTMENT_GROUP_KEY]) {
      const totals = byGroup(group)
      if (totals.minutes === 0 && totals.costMinor === 0) continue
      groups.push({
        key: group,
        label: group,
        value: value(totals),
        sampleSize: countTeams(cells, (cell) => (groupOf.get(cell.categoryKey) ?? UNCLASSIFIED_INVESTMENT_GROUP_KEY) === group),
      })
    }
  } else if (dimension === 'team') {
    for (const teamId of investment.measuredTeamIds) {
      const teamCells = cells.filter((cell) => cell.teamId === teamId)
      if (teamCells.length === 0) continue
      groups.push({ key: teamId, label: teamId, value: value(sum(teamCells, investment.currency)), sampleSize: 1 })
    }
  }
  const rows = widget.type === 'table'
    ? investment.categories.flatMap((category): AnalyticsTableRow[] => {
        const totals = byCategory(category.key)
        if (totals.minutes === 0 && totals.costMinor === 0) return []
        return [{
          id: category.key,
          label: category.label,
          values: {
            investmentGroup: category.group,
            hours: toHours(totals.minutes),
            personMonths: calculate('investment-person-months', totals, all, investment),
            share: calculate('investment-share', totals, all, investment),
            cost: calculate('investment-cost', totals, all, investment),
          },
        }]
      })
    : []
  const otherCurrencies = [...new Set(cells.flatMap((cell) =>
    Object.entries(cell.costMinorByCurrency).flatMap(([currency, cost]) =>
      currency !== investment.currency && cost !== 0 ? [currency] : [])))].sort()
  const total = widget.metric === 'investment-share' && dimension === undefined
    ? calculate('investment-share', byGroup('capex'), all, investment)
    : value(all)
  return {
    value: total,
    sampleSize: new Set(cells.map((cell) => cell.teamId)).size,
    groups,
    rows,
    warnings: [
      ...(all.minutes === 0 ? ['No time was recorded in this period by the Teams you manage.'] : []),
      ...(investment.unmeasuredTeamCount === 0
        ? []
        : [`${investment.unmeasuredTeamCount} Team(s) you do not manage as a whole were left out.`]),
      ...(otherCurrencies.length === 0 || (widget.metric !== 'investment-cost' && widget.type !== 'table')
        ? []
        : [`Cost recorded in ${otherCurrencies.join(', ')} was left out of the ${investment.currency} cost.`]),
    ],
    // A table names the currency of its cost column whatever its metric.
    ...(widget.metric === 'investment-cost' || widget.type === 'table' ? { currency: investment.currency } : {}),
  }
}

/**
 * Counts the Teams that recorded time in the matching cells.
 *
 * @param cells - Cells.
 * @param matches - Cell predicate.
 * @returns The number of Teams.
 */
function countTeams(cells: readonly AnalyticsInvestmentCell[], matches: (cell: AnalyticsInvestmentCell) => boolean): number {
  return new Set(cells.filter(matches).map((cell) => cell.teamId)).size
}

/**
 * Adds up cells.
 *
 * @param cells - Cells to add up.
 * @param currency - Workspace currency whose cost is added.
 * @returns The totals.
 */
function sum(cells: readonly AnalyticsInvestmentCell[], currency: string): InvestmentTotals {
  return cells.reduce<InvestmentTotals>((totals, cell) => ({
    minutes: totals.minutes + cell.minutes,
    costMinor: totals.costMinor + (cell.costMinorByCurrency[currency] ?? 0),
  }), { minutes: 0, costMinor: 0 })
}

/**
 * Calculates one investment metric.
 *
 * @param metric - Investment metric.
 * @param totals - Figures of the group.
 * @param all - Figures of the whole scope, the denominator of a share.
 * @param investment - Time the API read, for the person-month hours and the currency.
 * @returns Person-months (two decimals), a percentage (one decimal), or the cost in major units of
 *   the Workspace currency; null for a share of a scope without time.
 */
function calculate(
  metric: AnalyticsInvestmentMetric,
  totals: InvestmentTotals,
  all: InvestmentTotals,
  investment: Pick<AnalyticsInvestment, 'personMonthHours' | 'currencyFractionDigits'>,
): number | null {
  if (metric === 'investment-person-months') return round(totals.minutes / 60 / investment.personMonthHours, 2)
  if (metric === 'investment-share') return all.minutes > 0 ? round((totals.minutes / all.minutes) * 100, 1) : null
  return round(totals.costMinor / 10 ** investment.currencyFractionDigits, investment.currencyFractionDigits)
}

/**
 * Converts minutes to hours rounded to one decimal.
 *
 * @param minutes - Minutes.
 * @returns Hours.
 */
function toHours(minutes: number): number {
  return round(minutes / 60, 1)
}

/**
 * Rounds a number to a number of decimals.
 *
 * @param value - Number.
 * @param digits - Decimals kept.
 * @returns The rounded number.
 */
function round(value: number, digits: number): number {
  const scale = 10 ** digits
  return Math.round((value + Number.EPSILON) * scale) / scale
}
