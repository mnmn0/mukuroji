import type {
  AgentRunOutcome,
  AnalyticsMetricKey,
  AnalyticsSnapshot,
  AnalyticsWidget,
} from '@mukuroji/contracts'
import { ANALYTICS_WORK_ITEM_COST_UNAVAILABLE_WARNING, isAnalyticsWorkItemCostMetric } from './analytics-work-item-cost'
import { analyticsSnapshotReadInvestment, isAnalyticsInvestmentMetric } from './analytics-investment'

/**
 * Telemetry usage of one Agent Run that finished on an authorized Work Item (ADR 0061), as the
 * `agent-tokens` and `agent-cost` metrics read it.
 */
export type AnalyticsAgentUsageRun = {
  /** Agent Run ID. */
  runId: string
  /** Finish instant of the run in epoch milliseconds; the metrics count a run in the bucket it finished in. */
  finishedAt: number
  /** Input, output, prompt cache read, and prompt cache write tokens added together. */
  tokens: number
  /**
   * Estimated cost in millionths of US dollars. Present only when the viewer may see the run's cost
   * and the agent runtime reported a cost.
   */
  estimatedCostMicroUsd?: number
  /**
   * Whether the viewer may see the run's cost (ADR 0111): they administer the Workspace, manage the
   * run's Team or its Work Item's Project, or ran the agent themselves.
   */
  costVisible: boolean
  /** True when the run had more usage than one read returns, so its totals are a lower bound. */
  hasMore: boolean
  /** Tokens and estimated cost per model of the run's requests, sorted by model (ADR 0117). */
  byModel: readonly AnalyticsAgentUsageModel[]
}

/** Tokens and estimated cost of one model within an {@link AnalyticsAgentUsageRun}. */
export type AnalyticsAgentUsageModel = {
  /** Model that served the requests. */
  model: string
  /** Input, output, prompt cache read, and prompt cache write tokens added together. */
  tokens: number
  /** Estimated cost in millionths of US dollars, present when the run carries a cost. */
  estimatedCostMicroUsd?: number
}

/** Metric keys that rate the outcomes of the Agent Runs that finished in the period (ADR 0126). */
export type AnalyticsAgentOutcomeMetric =
  | 'agent-run-failure-rate'
  | 'agent-rework-rate'
  | 'agent-intervention-rate'
  | 'agent-autonomy-rate'

/**
 * Outcome of one Agent Run that finished on an authorized Work Item, as the Agent Run outcome
 * metrics read it (ADR 0126). Unlike {@link AnalyticsAgentUsageRun}, a run without telemetry counts.
 */
export type AnalyticsAgentRunOutcome = {
  /** Agent Run ID. */
  runId: string
  /** Finish instant of the run in epoch milliseconds; the metrics count a run in the bucket it finished in. */
  finishedAt: number
  /** Reason the run finished. */
  outcome: AgentRunOutcome
  /**
   * Whether the run was rework: the Work Item's previous run had finished as `failed` or `completed`.
   * Undefined when the previous run was not read because the Work Item has too many runs.
   */
  rework?: boolean
  /**
   * Whether the run completed on its own: it finished as `completed`, asked a person nothing (no
   * `blocker` or `handoff` report), and did not resume a paused run. Undefined when a completed
   * run's reports were not all read.
   */
  autonomous?: boolean
}

/** Agent Run usage the API read for one Analytics run, under the viewer's current access. */
export type AnalyticsAgentUsage = {
  /** Runs that finished in the query period, keyed by Team-qualified Work Item key (`teamId\0workItemId`). */
  runs: ReadonlyMap<string, readonly AnalyticsAgentUsageRun[]>
  /**
   * Outcomes of every run that finished in the query period, keyed like `runs`. Set only when the
   * query has an Agent Run outcome widget.
   */
  outcomes?: ReadonlyMap<string, readonly AnalyticsAgentRunOutcome[]>
  /**
   * Keys of whose estimated cost the viewer may see (managed Teams and Projects, and their own runs),
   * sorted. Set only when the query has an `agent-cost` widget; the snapshot permission scope fixes it.
   */
  costScopeKeys?: readonly string[]
}

/** Warning of an Agent usage widget computed by a run that cannot read Agent Run usage. */
export const ANALYTICS_AGENT_USAGE_UNAVAILABLE_WARNING =
  'Agent Run usage is not available for this run.'

/**
 * Most Agent Runs one Analytics query reads usage for. Each run costs two reads (the run and its
 * usage buckets), so a larger period fails with `413` instead of a partial total.
 */
export const MAX_ANALYTICS_AGENT_USAGE_RUNS = 500

/**
 * Returns whether a metric adds up Agent Run telemetry usage, the only metrics that group by model.
 *
 * @param metric - Metric key.
 * @returns Whether the metric is `agent-tokens` or `agent-cost`.
 */
export function isAnalyticsAgentTelemetryMetric(metric: AnalyticsMetricKey): metric is 'agent-tokens' | 'agent-cost' {
  return metric === 'agent-tokens' || metric === 'agent-cost'
}

/**
 * Returns whether a metric rates the outcomes of finished Agent Runs (ADR 0126).
 *
 * @param metric - Metric key.
 * @returns Whether the metric is one of {@link AnalyticsAgentOutcomeMetric}.
 */
export function isAnalyticsAgentOutcomeMetric(metric: AnalyticsMetricKey): metric is AnalyticsAgentOutcomeMetric {
  return metric === 'agent-run-failure-rate' ||
    metric === 'agent-rework-rate' ||
    metric === 'agent-intervention-rate' ||
    metric === 'agent-autonomy-rate'
}

/**
 * Returns whether a metric reads the Agent Runs that finished in the period: their telemetry usage
 * or their outcomes. A run that cannot read Agent Runs, such as a scheduled delivery, leaves these
 * widgets with only a warning.
 *
 * @param metric - Metric key.
 * @returns Whether the metric reads Agent Runs.
 */
export function isAnalyticsAgentUsageMetric(
  metric: AnalyticsMetricKey,
): metric is 'agent-tokens' | 'agent-cost' | AnalyticsAgentOutcomeMetric {
  return isAnalyticsAgentTelemetryMetric(metric) || isAnalyticsAgentOutcomeMetric(metric)
}

/**
 * Returns whether a query has a widget that reads Agent Runs.
 *
 * @param query - Normalized query.
 * @returns Whether the API must read Agent Run usage before computing the snapshot.
 */
export function analyticsQueryReadsAgentUsage(query: { widgets: readonly Pick<AnalyticsWidget, 'metric'>[] }) {
  return query.widgets.some((widget) => isAnalyticsAgentUsageMetric(widget.metric))
}

/**
 * Returns whether a query has an `agent-tokens` or `agent-cost` widget, which reads each run's
 * telemetry usage.
 *
 * @param query - Normalized query.
 * @returns Whether the API must read Agent Run telemetry usage.
 */
export function analyticsQueryReadsAgentTelemetry(query: { widgets: readonly Pick<AnalyticsWidget, 'metric'>[] }) {
  return query.widgets.some((widget) => isAnalyticsAgentTelemetryMetric(widget.metric))
}

/**
 * Returns whether a query has an Agent Run outcome widget, which needs every finished run of the
 * period and the run history of their Work Items.
 *
 * @param query - Normalized query.
 * @returns Whether the API must read Agent Run outcomes.
 */
export function analyticsQueryReadsAgentOutcomes(query: { widgets: readonly Pick<AnalyticsWidget, 'metric'>[] }) {
  return query.widgets.some((widget) => isAnalyticsAgentOutcomeMetric(widget.metric))
}

/**
 * Returns whether a query has an `agent-cost` widget, whose result depends on the Teams the viewer
 * manages.
 *
 * @param query - Normalized query.
 * @returns Whether the API must read the viewer's managed Teams.
 */
export function analyticsQueryReadsAgentCost(query: { widgets: readonly Pick<AnalyticsWidget, 'metric'>[] }) {
  return query.widgets.some((widget: Pick<AnalyticsWidget, 'metric'>) => widget.metric === 'agent-cost')
}

/**
 * Returns whether a query has a widget whose result depends on whose cost the viewer may see:
 * `agent-cost` (ADR 0111), a Work Item cost metric (ADR 0126), or an investment metric (ADR 0150).
 * Its snapshot fixes those keys.
 *
 * @param query - Normalized query.
 * @returns Whether the snapshot permission scope must include the cost scope keys.
 */
export function analyticsQueryReadsCostScope(query: { widgets: readonly Pick<AnalyticsWidget, 'metric'>[] }) {
  return query.widgets.some((widget) =>
    widget.metric === 'agent-cost' || isAnalyticsWorkItemCostMetric(widget.metric) || isAnalyticsInvestmentMetric(widget.metric))
}

/**
 * Returns whether a stored snapshot fixed the Teams whose cost the viewer could see, so its
 * permission check must read them again. A scheduled delivery cannot read Agent Run usage or time,
 * so its cost and investment widgets carry only the unavailable warning and its hash leaves the
 * Teams out.
 *
 * @param snapshot - Stored snapshot.
 * @returns Whether the permission scope check must include the viewer's managed Teams.
 */
export function analyticsSnapshotReadAgentCost(snapshot: Pick<AnalyticsSnapshot, 'widgets'>) {
  return snapshot.widgets.some((widget) =>
    (widget.metric === 'agent-cost' && !widget.warnings.includes(ANALYTICS_AGENT_USAGE_UNAVAILABLE_WARNING)) ||
    (isAnalyticsWorkItemCostMetric(widget.metric) && !widget.warnings.includes(ANALYTICS_WORK_ITEM_COST_UNAVAILABLE_WARNING))
  ) || analyticsSnapshotReadInvestment(snapshot)
}
