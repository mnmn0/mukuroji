import type {
  AnalyticsAggregation,
  AnalyticsMetricKey,
  AnalyticsQueryInput,
  AnalyticsReport,
  AnalyticsSnapshot,
  AnalyticsWidgetResult,
} from '@mukuroji/contracts'
import type { MessageKey } from '../../shared/i18n/i18n'
import { createDefaultAnalyticsFilter } from './queryState'

/** Observation areas of the AI-driven development scorecard (ADR 0126), in display order. */
export type ScorecardArea = 'flow' | 'quality' | 'autonomy' | 'economics'

/** Periods the Team scorecard can show, in days up to today. */
export const TEAM_SCORECARD_PERIODS = [30, 90] as const

/** Number of days the Team scorecard covers. */
export type TeamScorecardPeriod = (typeof TEAM_SCORECARD_PERIODS)[number]

/** One scorecard metric asked as a question. */
type ScorecardQuestion = {
  /** Widget id, unique in the query. */
  id: string
  /** Area the metric observes. */
  area: ScorecardArea
  /** Metric to read. */
  metric: AnalyticsMetricKey
  /** Aggregation of Work Item cost metrics. */
  aggregation?: AnalyticsAggregation
  /** Question the metric answers. */
  questionKey: MessageKey
}

/** The scorecard metrics in display order. */
const scorecardQuestions: readonly ScorecardQuestion[] = [
  { id: 'lead-time', area: 'flow', metric: 'lead-time', questionKey: 'analytics.team.question.leadTime' },
  { id: 'cycle-time', area: 'flow', metric: 'cycle-time', questionKey: 'analytics.team.question.cycleTime' },
  { id: 'rework', area: 'quality', metric: 'agent-rework-rate', questionKey: 'analytics.team.question.rework' },
  { id: 'failure', area: 'quality', metric: 'agent-run-failure-rate', questionKey: 'analytics.team.question.failure' },
  { id: 'intervention', area: 'autonomy', metric: 'agent-intervention-rate', questionKey: 'analytics.team.question.intervention' },
  { id: 'autonomy', area: 'autonomy', metric: 'agent-autonomy-rate', questionKey: 'analytics.team.question.autonomy' },
  { id: 'agent-cost', area: 'economics', metric: 'agent-cost', questionKey: 'analytics.team.question.agentCost' },
  { id: 'unit-cost', area: 'economics', metric: 'work-item-unit-cost', aggregation: 'mean', questionKey: 'analytics.team.question.unitCost' },
  { id: 'unit-cost-median', area: 'economics', metric: 'work-item-unit-cost', aggregation: 'median', questionKey: 'analytics.team.question.unitCostMedian' },
  { id: 'item-agent-cost', area: 'economics', metric: 'work-item-agent-cost', aggregation: 'mean', questionKey: 'analytics.team.question.itemAgentCost' },
]

/** Areas in display order. */
const scorecardAreas: readonly ScorecardArea[] = ['flow', 'quality', 'autonomy', 'economics']

/** Message keys of the area headings. */
export const scorecardAreaKeys: Readonly<Record<ScorecardArea, MessageKey>> = {
  flow: 'analytics.scorecard.flow',
  quality: 'analytics.scorecard.quality',
  autonomy: 'analytics.scorecard.autonomy',
  economics: 'analytics.scorecard.economics',
}

/** One answered question of the scorecard. */
export type ScorecardAnswer = {
  /** Widget id of the question. */
  id: string
  /** Question the value answers. */
  questionKey: MessageKey
  /** Result of the metric, or undefined when the snapshot left it out. */
  result?: AnalyticsWidgetResult
}

/** One area of the scorecard with its answers. */
export type ScorecardSection = {
  /** Observation area. */
  area: ScorecardArea
  /** Answers in display order. */
  answers: ScorecardAnswer[]
}

/**
 * Builds the analytics query of a Team scorecard.
 *
 * @param teamId - Team to measure.
 * @param period - Days up to today the scorecard covers.
 * @param now - Moment the query reads at.
 * @param timeZone - IANA time zone the days are counted in.
 * @returns The query with one metric widget per question.
 */
export function createTeamScorecardQuery(
  teamId: string,
  period: TeamScorecardPeriod,
  now: Date,
  timeZone: string,
): AnalyticsQueryInput {
  return {
    asOf: now.toISOString(),
    filter: createDefaultAnalyticsFilter(now, timeZone, [teamId], period),
    timeZone,
    widgets: scorecardQuestions.map((question) => ({
      id: question.id,
      metric: question.metric,
      size: 'small',
      title: question.id,
      type: 'metric',
      ...(question.aggregation ? { aggregation: question.aggregation } : {}),
    })),
  }
}

/**
 * Groups a scorecard snapshot by area.
 *
 * @param snapshot - Snapshot of {@link createTeamScorecardQuery}, or undefined before it loads.
 * @returns The four areas with their answers in display order.
 */
export function createScorecardSections(snapshot: AnalyticsSnapshot | undefined): ScorecardSection[] {
  const results = new Map(snapshot?.widgets.map((result) => [result.widgetId, result]))
  return scorecardAreas.map((area) => ({
    area,
    answers: scorecardQuestions
      .filter((question) => question.area === area)
      .map((question) => {
        const result = results.get(question.id)
        return { id: question.id, questionKey: question.questionKey, ...(result ? { result } : {}) }
      }),
  }))
}

/**
 * Orders saved reports so the Team's own come first.
 *
 * @param reports - Reports the viewer can read.
 * @param teamId - Team of the screen.
 * @returns Reports of the Team, then reports filtered to it, then the rest, each by name.
 */
export function sortTeamReports(reports: readonly AnalyticsReport[], teamId: string): AnalyticsReport[] {
  /**
   * Ranks a report by how closely it belongs to the Team.
   *
   * @param report - Report to rank.
   * @returns 0 for a report the Team owns, 1 for one filtered to the Team, 2 for any other.
   */
  const rank = (report: AnalyticsReport) => {
    if (report.teamId === teamId) return 0
    if (report.filter.teamIds?.includes(teamId)) return 1
    return 2
  }
  return [...reports].sort((left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name))
}
