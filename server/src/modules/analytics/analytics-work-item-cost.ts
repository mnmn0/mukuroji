import type { AnalyticsMetricKey, AnalyticsWidget } from '@mukuroji/contracts'

/** Metric keys that summarize what each completed Work Item cost (ADR 0126). */
export type AnalyticsWorkItemCostMetric = 'work-item-unit-cost' | 'work-item-agent-cost'

/** What one completed Work Item cost up to the query's as-of time. */
export type AnalyticsWorkItemCost = {
  /** Billable cost of the Work Item's time entries in the Workspace currency, in minor units. */
  laborCostMinor: number
  /** Time entries of the Work Item recorded in another currency, which are not counted. */
  otherCurrencyEntries: number
  /** Estimated cost of the Work Item's finished Agent Runs in millionths of US dollars. */
  agentCostMicroUsd: number
  /** Whether more Agent Runs or usage existed than one read returns, so the AI cost is a lower bound. */
  agentCostLowerBound: boolean
}

/** Costs the API read for the Work Items a query's cost widgets summarize. */
export type AnalyticsWorkItemCosts = {
  /** ISO 4217 default currency of the Workspace. */
  currency: string
  /** Number of decimals of the currency's minor unit. */
  currencyFractionDigits: number
  /** Teams whose costs the viewer may see: they administer the Workspace or manage the whole Team. */
  managedTeamIds: ReadonlySet<string>
  /**
   * Costs of the completed Work Items of the managed Teams, keyed by Team-qualified Work Item key
   * (`teamId\0workItemId`). A Work Item without time entries or runs is absent and costs zero.
   */
  workItems: ReadonlyMap<string, AnalyticsWorkItemCost>
  /** Whether the deployment has the Software factory, so the AI cost was read. */
  agentCostRead: boolean
  /**
   * Keys of whose cost the viewer may see, sorted, the same keys as `agent-cost` (ADR 0111). The
   * snapshot permission scope fixes them.
   */
  costScopeKeys: readonly string[]
}

/** Warning of a Work Item cost widget computed by a run that cannot read costs, such as a scheduled delivery. */
export const ANALYTICS_WORK_ITEM_COST_UNAVAILABLE_WARNING = 'Work Item cost is not available for this run.'

/** Most completed Work Items of the managed Teams one query reads costs for; a larger scope fails with `413`. */
export const MAX_ANALYTICS_WORK_ITEM_COST_WORK_ITEMS = 200

/** Most time entries one query reads per Team for the labor cost; more fail with `413`. */
export const MAX_ANALYTICS_WORK_ITEM_COST_ENTRIES = 10_000

/**
 * Returns whether a metric summarizes what each completed Work Item cost.
 *
 * @param metric - Metric key.
 * @returns Whether the metric is `work-item-unit-cost` or `work-item-agent-cost`.
 */
export function isAnalyticsWorkItemCostMetric(metric: AnalyticsMetricKey): metric is AnalyticsWorkItemCostMetric {
  return metric === 'work-item-unit-cost' || metric === 'work-item-agent-cost'
}

/**
 * Returns whether a query has a Work Item cost widget.
 *
 * @param query - Normalized query.
 * @returns Whether the API must read Work Item costs before computing the snapshot.
 */
export function analyticsQueryReadsWorkItemCosts(query: { widgets: readonly Pick<AnalyticsWidget, 'metric'>[] }) {
  return query.widgets.some((widget) => isAnalyticsWorkItemCostMetric(widget.metric))
}
