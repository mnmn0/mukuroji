import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import type { AnalyticsReport, AnalyticsSnapshot, AnalyticsWidgetResult } from '@mukuroji/contracts'
import { createTranslator } from '../src/shared/i18n/i18n'
import {
  createScorecardSections,
  createTeamScorecardQuery,
  sortTeamReports,
} from '../src/analytics/model/teamScorecard'
import { TeamAnalyticsView, type TeamAnalyticsViewProps } from '../src/analytics/ui/TeamAnalyticsView'

const t = createTranslator('ja')

/**
 * Creates a metric result.
 *
 * @param widgetId - Widget the result belongs to.
 * @param fields - Fields that differ from a one-item hour metric.
 * @returns Widget result.
 */
function result(widgetId: string, fields: Partial<AnalyticsWidgetResult> = {}): AnalyticsWidgetResult {
  return {
    widgetId,
    metric: 'lead-time',
    definition: { key: 'lead-time', version: 1, label: 'Lead time', unit: 'hours', description: '' },
    value: 12,
    sampleSize: 4,
    series: [],
    groups: [],
    rows: [],
    warnings: [],
    ...fields,
  }
}

/**
 * Creates a saved report.
 *
 * @param id - Report id.
 * @param name - Report name.
 * @param fields - Fields to override.
 * @returns Report.
 */
function report(id: string, name: string, fields: Partial<AnalyticsReport> = {}): AnalyticsReport {
  return {
    schemaVersion: 1,
    id,
    workspaceId: 'workspace-1',
    name,
    visibility: 'team',
    ownerMemberKey: 'demo@example.com',
    timeZone: 'Asia/Tokyo',
    revision: 1,
    filter: { period: { from: '2026-11-01T00:00:00.000Z', to: '2026-11-30T23:59:59.999Z' } },
    widgets: [],
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...fields,
  }
}

describe('Team scorecard', () => {
  test('asks the scorecard metrics for one Team over the chosen days', () => {
    const query = createTeamScorecardQuery('core', 90, new Date('2026-12-03T03:00:00.000Z'), 'Asia/Tokyo')

    expect(query.filter.teamIds).toEqual(['core'])
    expect(query.filter.period).toEqual({ from: '2026-09-04T15:00:00.000Z', to: '2026-12-03T14:59:59.999Z' })
    expect(query.widgets.map((widget) => [widget.metric, widget.aggregation])).toContainEqual(['work-item-unit-cost', 'median'])
    expect(query.widgets.every((widget) => widget.type === 'metric')).toBe(true)
  })

  test('groups answers under the four areas and leaves out results the snapshot lacks', () => {
    const snapshot: Pick<AnalyticsSnapshot, 'widgets'> = { widgets: [result('lead-time'), result('rework', { metric: 'agent-rework-rate' })] }
    const sections = createScorecardSections({ ...emptySnapshot(), ...snapshot })

    expect(sections.map((section) => section.area)).toEqual(['flow', 'quality', 'autonomy', 'economics'])
    expect(sections[0]?.answers.map((answer) => [answer.id, answer.result?.value])).toEqual([['lead-time', 12], ['cycle-time', undefined]])
  })

  test('puts the Team reports first, then reports filtered to the Team', () => {
    const sorted = sortTeamReports([
      report('other', 'A other'),
      report('filtered', 'B filtered', { filter: { period: { from: '', to: '' }, teamIds: ['core'] } }),
      report('own', 'C own', { teamId: 'core' }),
    ], 'core')

    expect(sorted.map((item) => item.id)).toEqual(['own', 'filtered', 'other'])
  })
})

describe('Team analytics view', () => {
  const base: TeamAnalyticsViewProps = {
    tab: 'scorecard',
    period: 30,
    sections: createScorecardSections({ ...emptySnapshot(), widgets: [result('lead-time')] }),
    isScorecardLoading: false,
    hasScorecardError: false,
    reports: [report('weekly', '週次レポート', {
      widgets: [
        { id: 'a', type: 'metric', title: 'スループット', metric: 'throughput' },
        { id: 'b', type: 'metric', title: 'WIP', metric: 'wip' },
        { id: 'c', type: 'metric', title: '期限超過', metric: 'overdue' },
        { id: 'd', type: 'metric', title: 'Cycle time', metric: 'cycle-time' },
      ],
      schedule: { enabled: true, frequency: 'weekly', timeZone: 'Asia/Tokyo', localTime: '09:00', dayOfWeek: 1, recipientMemberKeys: [], format: 'pdf' },
    })],
    isReportsLoading: false,
    hasReportsError: false,
    locale: 'ja',
    reportPath: (item) => `/reports?report=${item.id}`,
    newReportPath: '/reports',
    onTabChange: () => undefined,
    onPeriodChange: () => undefined,
    onRetryScorecard: () => undefined,
    onRetryReports: () => undefined,
    t,
  }

  test('shows each metric as a question with its value and sample size', () => {
    const html = renderToStaticMarkup(<TeamAnalyticsView {...base} />)

    expect(html).toContain('依頼から完了までどれくらいかかったか')
    expect(html).toContain('4 件')
    expect(html).toContain('算出不可')
    expect(html).toContain('aria-selected="true"')
    expect(html).toContain('tabindex="-1"')
    expect(html).toContain('role="tabpanel"')
  })

  test('shows the warnings that make a value partial next to it', () => {
    const sections = createScorecardSections({
      ...emptySnapshot(),
      widgets: [result('lead-time', { warnings: ['2 time entr(ies) recorded in another currency were left out.'] })],
    })
    const html = renderToStaticMarkup(<TeamAnalyticsView {...base} sections={sections} />)

    expect(html).toContain('data-testid="team-scorecard-warning-lead-time"')
    expect(html).not.toContain('recorded in another currency')
  })

  test('lists saved reports with their metrics and scheduled delivery', () => {
    const html = renderToStaticMarkup(<MemoryRouter><TeamAnalyticsView {...base} tab="reports" /></MemoryRouter>)

    expect(html).toContain('週次レポート')
    expect(html).toContain('指標: スループット、WIP、期限超過 +1')
    expect(html).toContain('定期配信: 毎週')
    expect(html).toContain('href="/reports?report=weekly"')
  })

  test('does not claim there are no reports when they could not be read', () => {
    const failed = renderToStaticMarkup(<MemoryRouter><TeamAnalyticsView {...base} tab="reports" reports={[]} hasReportsError /></MemoryRouter>)
    const kept = renderToStaticMarkup(<MemoryRouter><TeamAnalyticsView {...base} tab="reports" hasReportsError /></MemoryRouter>)

    expect(failed).toContain('再読み込み')
    expect(failed).not.toContain('保存したレポートはありません。')
    expect(kept).toContain('週次レポート')
    expect(kept).toContain('再読み込み')
  })

  test('marks an amount whose currency is unknown', () => {
    const sections = createScorecardSections({
      ...emptySnapshot(),
      widgets: [
        result('lead-time', { definition: { key: 'lead-time', version: 1, label: 'Cost', unit: 'money', description: '' }, value: 1200 }),
        result('cycle-time', { definition: { key: 'cycle-time', version: 1, label: 'Cost', unit: 'money', description: '' }, value: 1200, currency: 'JPY' }),
      ],
    })
    const html = renderToStaticMarkup(<TeamAnalyticsView {...base} sections={sections} />)

    expect(html).toContain('1,200 (通貨不明)')
    expect(html).toContain('￥1,200')
  })
})

/**
 * Creates a snapshot without results.
 *
 * @returns Snapshot.
 */
function emptySnapshot(): AnalyticsSnapshot {
  return {
    schemaVersion: 1,
    asOf: '2026-12-03T00:00:00.000Z',
    timeZone: 'Asia/Tokyo',
    queryHash: 'q',
    permissionScopeHash: 'p',
    filter: { period: { from: '', to: '' } },
    widgets: [],
    evidenceCount: 0,
    forecast: { remainingWorkItems: 0, sampleSize: 0, dailyThroughput: 0, p50: null, p85: null, p95: null, confidence: 0, risk: 'unknown' },
    generatedAt: '2026-12-03T00:00:00.000Z',
  }
}
