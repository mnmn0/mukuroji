import { afterEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { getProjectBudgetReport, readProjectBudgetReport } from '../src/features/time-tracking/api/projectBudgetReport'
import {
  chooseProjectBudgetReportInterval,
  describeProjectBudgetOutlook,
  formatPerformanceIndex,
  isProjectBudgetReportRangeValid,
  listIsolatedPoints,
  resolveProjectBudgetReportRange,
} from '../src/features/time-tracking/model/projectBudgetReport'
import { projectBudgetReportFixture } from '../src/features/time-tracking/reportFixtures'
import { ProjectBudgetReportPanel } from '../src/features/time-tracking/ui/ProjectBudgetReportPanel'
import { createTranslator } from '../src/shared/i18n/i18n'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('Project budget report', () => {
  test('reads a valid report and rejects malformed values', () => {
    expect(readProjectBudgetReport(JSON.parse(JSON.stringify(projectBudgetReportFixture)))).toEqual(projectBudgetReportFixture)
    expect(readProjectBudgetReport({ ...projectBudgetReportFixture, interval: 'month' })).toBeUndefined()
    expect(readProjectBudgetReport({
      ...projectBudgetReportFixture,
      earnedValue: { ...projectBudgetReportFixture.earnedValue, schedulePerformanceIndex: 'fast' },
    })).toBeUndefined()
    expect(readProjectBudgetReport({ ...projectBudgetReportFixture, points: [{ date: '2026-11-02' }] })).toBeUndefined()
  })

  test('requests the report of the Team-qualified Project with its range', async () => {
    let requested: URL | undefined
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
      requested = new URL(String(input), 'http://localhost')
      return Response.json(projectBudgetReportFixture)
    }, { preconnect: originalFetch.preconnect })

    const report = await getProjectBudgetReport('token', 'core-team', 'atlas', {
      from: '2026-11-02',
      to: '2026-11-29',
      timeZone: 'Asia/Tokyo',
      interval: 'day',
    })

    expect(report.earnedValue?.schedulePerformanceIndex).toBe(0.72)
    expect(requested?.pathname).toEndWith('/teams/core-team/projects/atlas/budget-report')
    expect(requested?.searchParams.get('interval')).toBe('day')
    expect(requested?.searchParams.get('timeZone')).toBe('Asia/Tokyo')
  })

  test('opens on the budget period and picks weeks for long ranges', () => {
    expect(resolveProjectBudgetReportRange(projectBudgetReportFixture.budget, '2026-11-20')).toEqual({ from: '2026-11-02', to: '2026-11-29' })
    expect(resolveProjectBudgetReportRange(null, '2026-11-20')).toEqual({ from: '2026-08-22', to: '2026-11-20' })
    expect(chooseProjectBudgetReportInterval({ from: '2026-01-01', to: '2026-04-30' })).toBe('day')
    expect(chooseProjectBudgetReportInterval({ from: '2026-01-01', to: '2026-05-01' })).toBe('week')
    expect(isProjectBudgetReportRangeValid({ from: '2026-01-02', to: '2026-01-01' })).toBe(false)
    expect(isProjectBudgetReportRangeValid({ from: '2020-01-01', to: '2026-12-31' })).toBe(true)
    expect(isProjectBudgetReportRangeValid({ from: '2010-01-01', to: '2026-12-31' })).toBe(false)
    // 2026-01-05 is a Monday: 400 Monday-based weeks fit, one more day starts the 401st.
    expect(isProjectBudgetReportRangeValid({ from: '2026-01-05', to: '2033-09-04' })).toBe(true)
    expect(isProjectBudgetReportRangeValid({ from: '2026-01-05', to: '2033-09-05' })).toBe(false)
    expect(formatPerformanceIndex(undefined)).toBe('—')
    expect(formatPerformanceIndex(0.9234)).toBe('0.92')
    expect(listIsolatedPoints([5])).toEqual([0])
    expect(listIsolatedPoints([1, null, 3, 4, null, 6])).toEqual([0, 5])
  })

  test('forecasts cost and schedule from the earned value indices', () => {
    const fixture = projectBudgetReportFixture
    const ev = fixture.earnedValue
    if (!ev?.money) throw new Error('fixture needs money earned value')
    expect(describeProjectBudgetOutlook(fixture)).toEqual({
      kind: 'forecast',
      cost: { kind: 'over-money', overrunMinor: 100_000, currency: 'JPY' },
      schedule: 'behind',
      schedulePerformanceIndex: 0.72,
      costPerformanceIndex: 0.923,
    })
    // Within the tolerance band the schedule counts as on plan, but a projected overrun is still
    // shown with its amount rather than as within the budget.
    expect(describeProjectBudgetOutlook({
      ...fixture,
      earnedValue: { ...ev, schedulePerformanceIndex: 0.96, money: { ...ev.money, costPerformanceIndex: 0.97, varianceAtCompletionMinor: -30_000 } },
    })).toMatchObject({ cost: { kind: 'over-money', overrunMinor: 30_000 }, schedule: 'on-track' })
    expect(describeProjectBudgetOutlook({
      ...fixture,
      earnedValue: { ...ev, money: { ...ev.money, costPerformanceIndex: 1, varianceAtCompletionMinor: 0 } },
    })).toMatchObject({ cost: { kind: 'within', basis: 'money' } })
    // Without an estimate at completion, the tolerance band decides.
    expect(describeProjectBudgetOutlook({
      ...fixture,
      earnedValue: { ...ev, money: { ...ev.money, costPerformanceIndex: 0.97, varianceAtCompletionMinor: undefined } },
    })).toMatchObject({ cost: { kind: 'within' } })
    // Without a budget the cost verdict falls back to baseline effort.
    const effortOnly = { ...ev, money: undefined }
    expect(describeProjectBudgetOutlook({ ...fixture, earnedValue: effortOnly })).toMatchObject({ cost: { kind: 'over-effort', overrunMinutes: 1_333 }, costPerformanceIndex: 0.9 })
    expect(describeProjectBudgetOutlook({ ...fixture, earnedValue: undefined })).toEqual({ kind: 'unknown' })
    // Cost recorded with nothing earned gives CPI 0 and no estimate, which is not a good forecast.
    expect(describeProjectBudgetOutlook({
      ...fixture,
      earnedValue: { ...ev, money: { ...ev.money, costPerformanceIndex: 0, varianceAtCompletionMinor: undefined } },
    })).toMatchObject({ cost: { kind: 'unknown' } })
    expect(describeProjectBudgetOutlook({
      ...fixture,
      earnedValue: { ...ev, money: { ...ev.money, costPerformanceIndex: 0.5, varianceAtCompletionMinor: undefined } },
    })).toMatchObject({ cost: { kind: 'unknown' } })
    expect(describeProjectBudgetOutlook({ ...fixture, earnedValue: { ...effortOnly, costPerformanceIndex: undefined } }))
      .toMatchObject({ cost: { kind: 'unknown' } })
    // Without an SPI the schedule is unknown, never reported as on track.
    expect(describeProjectBudgetOutlook({ ...fixture, earnedValue: { ...ev, schedulePerformanceIndex: undefined } }))
      .toMatchObject({ schedule: 'unknown' })
  })

  test('shows the indices, the money estimate, and the notes', () => {
    const html = renderToStaticMarkup(
      <ProjectBudgetReportPanel
        budgetEditPath="/teams/core-team/timesheet?view=report"
        locale="ja"
        range={{ from: '2026-11-02', to: '2026-11-29' }}
        renderLink={(path, children) => <a href={path}>{children}</a>}
        report={projectBudgetReportFixture}
        t={createTranslator('ja')}
        onChangeRange={() => undefined}
        onExport={() => undefined}
        onRetry={() => undefined}
      />,
    )

    expect(html).toContain('このままいくと、完了時に予算を')
    expect(html).toContain('理由: SPI 0.72・CPI 0.92')
    expect(html).toContain('0.72')
    expect(html).toContain('0.92')
    expect(html).toContain('予算の 39% を消化')
    expect(html).toContain('単価のない工数 2:00')
    expect(html).toContain('終了日のないタスクの予定工数 4:00')
  })

  test('says within the baseline effort, not the budget, when no budget is set (#872)', () => {
    const ev = projectBudgetReportFixture.earnedValue
    if (!ev) throw new Error('fixture needs earned value')
    const report = {
      ...projectBudgetReportFixture,
      budget: null,
      earnedValue: {
        ...ev,
        budgetAtCompletionMinutes: 600,
        plannedValueMinutes: 300,
        earnedValueMinutes: 300,
        actualMinutes: 300,
        scheduleVarianceMinutes: 0,
        costVarianceMinutes: 0,
        schedulePerformanceIndex: 1,
        costPerformanceIndex: 1,
        estimateAtCompletionMinutes: 600,
        estimateToCompleteMinutes: 300,
        varianceAtCompletionMinutes: 0,
        money: undefined,
      },
    }
    expect(describeProjectBudgetOutlook(report)).toMatchObject({ cost: { kind: 'within', basis: 'effort' } })
    const html = renderToStaticMarkup(
      <ProjectBudgetReportPanel
        budgetEditPath="/teams/core-team/timesheet?view=report"
        locale="ja"
        range={{ from: '2026-11-02', to: '2026-11-29' }}
        renderLink={(path, children) => <a href={path}>{children}</a>}
        report={report}
        t={createTranslator('ja')}
        onChangeRange={() => undefined}
        onExport={() => undefined}
        onRetry={() => undefined}
      />,
    )

    expect(html).toContain('このままいくと、ベースラインの工数内で予定どおりに終わります。')
    expect(html).not.toContain('予算内')
  })

  test('does not call the schedule on track when SPI is unknown', () => {
    const ev = projectBudgetReportFixture.earnedValue
    if (!ev) throw new Error('fixture needs earned value')
    const html = renderToStaticMarkup(
      <ProjectBudgetReportPanel
        budgetEditPath="/teams/core-team/timesheet?view=report"
        locale="ja"
        range={{ from: '2026-11-02', to: '2026-11-29' }}
        renderLink={(path, children) => <a href={path}>{children}</a>}
        report={{ ...projectBudgetReportFixture, earnedValue: { ...ev, schedulePerformanceIndex: undefined } }}
        t={createTranslator('ja')}
        onChangeRange={() => undefined}
        onExport={() => undefined}
        onRetry={() => undefined}
      />,
    )

    expect(html).toContain('日程の見通しはまだ出せません。')
    expect(html).not.toContain('予定どおり')
  })

  test('reads and shows the coding agent cost the budget counts (ADR 0119)', () => {
    const included = {
      ...projectBudgetReportFixture,
      agentCost: { status: 'included' as const, estimatedCostMicroUsd: 80_000_000, amountMinor: 12_000, runCount: 14, truncated: true },
    }
    expect(readProjectBudgetReport(JSON.parse(JSON.stringify(included)))).toEqual(included)
    expect(readProjectBudgetReport({ ...included, agentCost: { ...included.agentCost, amountMinor: -1 } })).toBeUndefined()
    expect(readProjectBudgetReport({
      ...included,
      agentCost: { status: 'separate-currency', estimatedCostMicroUsd: 1, runCount: 1, truncated: false, amountMinor: 1 },
    })).toBeUndefined()
    expect(readProjectBudgetReport({ ...included, agentCost: { ...included.agentCost, status: 'missing-exchange-rate' } })).toBeUndefined()

    const html = renderToStaticMarkup(
      <ProjectBudgetReportPanel
        budgetEditPath="/teams/core-team/timesheet?view=report"
        locale="ja"
        range={{ from: '2026-11-02', to: '2026-11-29' }}
        renderLink={(path, children) => <a href={path}>{children}</a>}
        report={included}
        t={createTranslator('ja')}
        onChangeRange={() => undefined}
        onExport={() => undefined}
        onRetry={() => undefined}
      />,
    )
    // Time cost 468,000 plus 12,000 of agent cost (the fixture's figures, read as one currency).
    expect(html).toContain('480,000')
    expect(html).toContain('うち coding agent の推定費用')
    expect(html).toContain('下限の値です')

    const separate = renderToStaticMarkup(
      <ProjectBudgetReportPanel
        budgetEditPath="/teams/core-team/timesheet?view=report"
        locale="ja"
        range={{ from: '2026-11-02', to: '2026-11-29' }}
        renderLink={(path, children) => <a href={path}>{children}</a>}
        report={{ ...projectBudgetReportFixture, agentCost: { status: 'separate-currency', estimatedCostMicroUsd: 80_000_000, runCount: 14, truncated: false } }}
        t={createTranslator('ja')}
        onChangeRange={() => undefined}
        onExport={() => undefined}
        onRetry={() => undefined}
      />,
    )
    expect(separate).toContain('468,000')
    expect(separate).toContain('$80.00')
    expect(separate).toContain('USD 以外の予算の実績には足していません')
  })

  test('explains why earned value is missing without a baseline', () => {
    const html = renderToStaticMarkup(
      <ProjectBudgetReportPanel
        budgetEditPath="/teams/core-team/timesheet?view=report"
        locale="en"
        range={{ from: '2026-11-02', to: '2026-11-29' }}
        renderLink={(path, children) => <a href={path}>{children}</a>}
        report={{ ...projectBudgetReportFixture, baseline: null, earnedValue: null }}
        t={createTranslator('en')}
        onChangeRange={() => undefined}
        onExport={() => undefined}
        onRetry={() => undefined}
      />,
    )

    expect(html).toContain('Earned value cannot be calculated without a schedule baseline.')
  })
})
