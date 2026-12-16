import type {
  AnalyticsFilter,
  AnalyticsMetricKey,
  AnalyticsWidget,
} from '@mukuroji/contracts'
import {
  createTranslator,
  localeOptions,
  type Locale,
  type MessageKey,
} from '../../shared/i18n/i18n'
import { createDefaultAnalyticsFilter } from './queryState'

const metricLabelKeys: Readonly<Record<AnalyticsMetricKey, MessageKey>> = {
  throughput: 'analytics.metric.throughput',
  'cycle-time': 'analytics.metric.cycleTime',
  'lead-time': 'analytics.metric.leadTime',
  wip: 'analytics.metric.wip',
  overdue: 'analytics.metric.overdue',
  'scope-change': 'analytics.metric.scopeChange',
  velocity: 'analytics.metric.velocity',
  sla: 'analytics.metric.sla',
  'remaining-scope': 'analytics.metric.remainingScope',
  'cumulative-flow': 'analytics.metric.cumulativeFlow',
  'milestone-trend': 'analytics.metric.milestoneTrend',
  'agent-tokens': 'analytics.metric.agentTokens',
  'agent-cost': 'analytics.metric.agentCost',
  'agent-run-failure-rate': 'analytics.metric.agentRunFailureRate',
  'agent-rework-rate': 'analytics.metric.agentReworkRate',
  'agent-intervention-rate': 'analytics.metric.agentInterventionRate',
  'agent-autonomy-rate': 'analytics.metric.agentAutonomyRate',
  'work-item-unit-cost': 'analytics.metric.workItemUnitCost',
  'work-item-agent-cost': 'analytics.metric.workItemAgentCost',
  'evm-spi': 'analytics.metric.evmSpi',
  'evm-cpi': 'analytics.metric.evmCpi',
  'evm-eac': 'analytics.metric.evmEac',
  'status-time': 'analytics.metric.statusTime',
  'investment-person-months': 'analytics.metric.investmentPersonMonths',
  'investment-share': 'analytics.metric.investmentShare',
  'investment-cost': 'analytics.metric.investmentCost',
}

/**
 * New report で最初に表示する標準 widget set を生成します。
 *
 * @param locale - Widget title の翻訳に使う表示 locale です。
 * @returns Builder から安全に変更できる新しい widget 配列です。
 */
export function createDefaultAnalyticsWidgets(
  locale: Locale = 'en',
): AnalyticsWidget[] {
  const t = createTranslator(locale)
  const metricTitle = (metric: AnalyticsMetricKey) =>
    t(metricLabelKeys[metric])

  return [
    {
      id: 'metric-throughput',
      metric: 'throughput',
      size: 'small',
      title: metricTitle('throughput'),
      type: 'metric',
    },
    {
      id: 'metric-cycle-time',
      metric: 'cycle-time',
      size: 'small',
      title: metricTitle('cycle-time'),
      type: 'metric',
    },
    {
      id: 'metric-wip',
      metric: 'wip',
      size: 'small',
      title: metricTitle('wip'),
      type: 'metric',
    },
    {
      id: 'metric-overdue',
      metric: 'overdue',
      size: 'small',
      title: metricTitle('overdue'),
      type: 'metric',
    },
    {
      groupBy: { dimension: 'week' },
      id: 'chart-throughput',
      metric: 'throughput',
      size: 'large',
      title: t('analytics.defaultWidget.throughputTrend'),
      type: 'chart',
      visualization: 'line',
    },
    {
      groupBy: { dimension: 'team' },
      id: 'chart-cycle-time',
      metric: 'cycle-time',
      size: 'small',
      title: t('analytics.defaultWidget.cycleTimeByTeam'),
      type: 'chart',
      visualization: 'bar',
    },
    {
      id: 'table-overdue',
      metric: 'overdue',
      size: 'large',
      title: t('analytics.defaultWidget.overdueWorkItems'),
      type: 'table',
    },
  ]
}

/** Report templates a new ad-hoc report can start from. */
export const ANALYTICS_REPORT_TEMPLATES = ['ai-scorecard'] as const

/** Key of a report template. */
export type AnalyticsReportTemplate = (typeof ANALYTICS_REPORT_TEMPLATES)[number]

/** Translation keys of the report template names. */
export const analyticsReportTemplateLabelKeys: Readonly<Record<AnalyticsReportTemplate, MessageKey>> = {
  'ai-scorecard': 'analytics.template.aiScorecard',
}

/**
 * Checks whether a value names a report template.
 *
 * @param value - Untrusted value, such as a select option.
 * @returns Whether the value is a report template key.
 */
export function isAnalyticsReportTemplate(value: unknown): value is AnalyticsReportTemplate {
  return ANALYTICS_REPORT_TEMPLATES.some((template) => template === value)
}

/**
 * Returns the scorecard template title of a Work Item cost widget for one aggregation, or
 * `undefined` for a metric that is not a Work Item cost.
 *
 * @param metric - Metric of the widget.
 * @param aggregation - Mean or median aggregation.
 * @param t - Translator of the display locale.
 * @returns The template title, or `undefined`.
 */
function scorecardCostTitle(
  metric: AnalyticsMetricKey,
  aggregation: 'mean' | 'median',
  t: (key: MessageKey) => string,
): string | undefined {
  if (metric !== 'work-item-unit-cost' && metric !== 'work-item-agent-cost') return undefined
  if (aggregation === 'mean') return `${t('analytics.scorecard.economics')} · ${t(metricLabelKeys[metric])}`
  const median = metric === 'work-item-unit-cost' ? 'analytics.scorecard.unitCostMedian' : 'analytics.scorecard.agentCostMedian'
  return `${t('analytics.scorecard.economics')} · ${t(median)}`
}

/**
 * Sets the mean or median aggregation of a Work Item cost widget. A title the scorecard template
 * gave for the old aggregation follows the new one in the language it was written in, so a
 * template "median" card does not keep its label after switching to mean, even when the report
 * was saved in another display language; a title the user wrote stays as it is.
 *
 * @param widget - Widget to change.
 * @param aggregation - New aggregation.
 * @returns The changed widget.
 */
export function setWorkItemCostAggregation(widget: AnalyticsWidget, aggregation: 'mean' | 'median'): AnalyticsWidget {
  const next: AnalyticsWidget = { ...widget }
  if (aggregation === 'median') next.aggregation = 'median'
  else delete next.aggregation
  for (const { locale } of localeOptions) {
    const t = createTranslator(locale)
    const oldTitle = scorecardCostTitle(widget.metric, widget.aggregation ?? 'mean', t)
    const newTitle = scorecardCostTitle(widget.metric, aggregation, t)
    if (oldTitle !== undefined && newTitle !== undefined && widget.title === oldTitle) {
      next.title = newTitle
      break
    }
  }
  return next
}

/**
 * Creates the widgets of the AI-driven development scorecard (ADR 0126): Flow, Quality, Autonomy,
 * and Economics, each with the metrics that observe it.
 *
 * @param locale - Display locale used to translate the widget titles.
 * @returns A new widget array the builder may change.
 */
export function createAnalyticsScorecardWidgets(locale: Locale = 'en'): AnalyticsWidget[] {
  const t = createTranslator(locale)
  /**
   * Creates one small metric widget titled with its observation area.
   *
   * @param area - Translation key of the observation area.
   * @param metric - Metric of the widget.
   * @param extra - Other widget fields.
   * @returns The widget.
   */
  const card = (area: MessageKey, metric: AnalyticsMetricKey, extra: Partial<AnalyticsWidget> = {}): AnalyticsWidget => ({
    id: `scorecard-${metric}${extra.aggregation === 'median' ? '-median' : ''}`,
    metric,
    size: 'small',
    title: `${t(area)} · ${extra.title ?? t(metricLabelKeys[metric])}`,
    type: 'metric',
    ...(extra.aggregation === undefined ? {} : { aggregation: extra.aggregation }),
  })
  return [
    card('analytics.scorecard.flow', 'lead-time'),
    card('analytics.scorecard.flow', 'cycle-time'),
    card('analytics.scorecard.quality', 'agent-rework-rate'),
    card('analytics.scorecard.quality', 'agent-run-failure-rate'),
    card('analytics.scorecard.autonomy', 'agent-intervention-rate'),
    card('analytics.scorecard.autonomy', 'agent-autonomy-rate'),
    card('analytics.scorecard.economics', 'agent-cost'),
    card('analytics.scorecard.economics', 'work-item-unit-cost'),
    card('analytics.scorecard.economics', 'work-item-unit-cost', {
      aggregation: 'median',
      title: t('analytics.scorecard.unitCostMedian'),
    }),
    card('analytics.scorecard.economics', 'work-item-agent-cost'),
    {
      groupBy: { dimension: 'week' },
      id: 'scorecard-autonomy-trend',
      metric: 'agent-autonomy-rate',
      size: 'large',
      title: `${t('analytics.scorecard.autonomy')} · ${t('analytics.scorecard.autonomyTrend')}`,
      type: 'chart',
      visualization: 'line',
    },
  ]
}

/**
 * Creates the widgets of a report template.
 *
 * @param template - Template key.
 * @param locale - Display locale used to translate the widget titles.
 * @returns A new widget array the builder may change.
 */
export function createAnalyticsTemplateWidgets(template: AnalyticsReportTemplate, locale: Locale = 'en'): AnalyticsWidget[] {
  return template === 'ai-scorecard' ? createAnalyticsScorecardWidgets(locale) : createDefaultAnalyticsWidgets(locale)
}

/**
 * Report が存在しない workspace で example 実行に使う query definition を作ります。
 *
 * @param now - Example の期間終端を決める日時です。
 * @param timeZone - 直近30 calendar daysを解釈する IANA timezone です。
 * @param locale - Widget title の翻訳に使う表示 locale です。
 * @returns 直近30日の filter と標準 widget set です。
 */
export function createExampleAnalyticsDefinition(
  now = new Date(),
  timeZone = getDefaultAnalyticsTimeZone(),
  locale: Locale = 'en',
): {
  filter: AnalyticsFilter
  widgets: AnalyticsWidget[]
} {
  return {
    filter: createDefaultAnalyticsFilter(now, timeZone),
    widgets: createDefaultAnalyticsWidgets(locale),
  }
}

/**
 * Browser が解決できる timezone、または UTC fallback を返します。
 *
 * @returns IANA timezone identifier です。
 */
export function getDefaultAnalyticsTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}
