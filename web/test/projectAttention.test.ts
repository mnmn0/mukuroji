import { describe, expect, test } from 'bun:test'
import type { PlanningUpdateState, PlanningUpdateTargetSummary, PortfolioProjectMetrics } from '@mukuroji/contracts'
import type { PortfolioDashboardRow } from '../src/features/portfolio-dashboard/model/portfolioDashboard'
import {
  createProjectListRows,
  isProjectAttentionThreshold,
  listProjectAttentionReasons,
} from '../src/projects/model/projectAttention'

/**
 * Builds a portfolio row of a running, on-schedule Project without a budget.
 *
 * @param projectId - Project ID, also used as its name.
 * @param overrides - Fields that differ.
 * @param metrics - Metric fields that differ.
 * @returns The row.
 */
function portfolioRow(
  projectId: string,
  overrides: Partial<PortfolioDashboardRow> = {},
  metrics: Partial<PortfolioProjectMetrics> = {},
): PortfolioDashboardRow {
  return {
    key: `core/${projectId}`,
    teamId: 'core',
    teamName: 'Core',
    projectId,
    projectName: projectId,
    lifecycleState: 'active',
    health: 'on-track',
    metrics: {
      projectId,
      workItems: { total: 4, open: 2, completed: 2, overdueOpen: 0 },
      effort: { estimatedCount: 0, plannedMinutes: 0, remainingMinutes: 0 },
      schedule: { hasBaseline: true, delayedOpenCount: 0 },
      raid: { openRisks: 0, openIssues: 0, openChangeRequests: 0 },
      costHidden: false,
      ...metrics,
    },
    countProgress: 50,
    ...overrides,
  }
}

/**
 * Builds the row of a Project a guest may read, which has no metrics.
 *
 * @param projectId - Project ID, also used as its name.
 * @returns The row.
 */
function guestRow(projectId: string): PortfolioDashboardRow {
  return {
    key: `core/${projectId}`,
    teamId: 'core',
    teamName: 'Core',
    projectId,
    projectName: projectId,
    lifecycleState: 'active',
    health: 'unknown',
  }
}

/**
 * Builds the update projection of one Project.
 *
 * @param projectId - Project ID.
 * @param updateState - Freshness of the latest update.
 * @returns The projection.
 */
function updateTarget(projectId: string, updateState: PlanningUpdateState): PlanningUpdateTargetSummary {
  return {
    target: { type: 'project', teamId: 'core', projectId },
    updateState,
    latestVersion: 0,
    updatedAt: '2026-12-01T00:00:00.000Z',
  }
}

describe('listProjectAttentionReasons', () => {
  test('lists thresholds only from 3 days late and 90% of budget', () => {
    expect(listProjectAttentionReasons(
      portfolioRow('a', { budgetConsumption: 89 }, { schedule: { hasBaseline: true, delayedOpenCount: 1, maxDelayDays: 2 } }),
      'current',
    )).toEqual([])
    expect(listProjectAttentionReasons(
      portfolioRow('a', { budgetConsumption: 90 }, { schedule: { hasBaseline: true, delayedOpenCount: 1, maxDelayDays: 3 } }),
      'stale',
    )).toEqual([
      { kind: 'delay', days: 3 },
      { kind: 'budget', percent: 90 },
      { kind: 'update', state: 'stale' },
    ])
  })

  test('adds trouble signals after the thresholds without making them thresholds', () => {
    const reasons = listProjectAttentionReasons(
      portfolioRow(
        'a',
        { health: 'off-track', agentRuns: { failed: 2, stalled: 0, isIncomplete: false } },
        {
          workItems: { total: 4, open: 2, completed: 2, overdueOpen: 1 },
          raid: { openRisks: 1, openIssues: 0, openChangeRequests: 0, highestOpenSeverity: 'critical', highestOpenRiskSeverity: 'critical' },
        },
      ),
      'not-configured',
    )
    expect(reasons).toEqual([
      { kind: 'health', health: 'off-track' },
      { kind: 'overdue', count: 1 },
      { kind: 'risk', severity: 'critical' },
      { kind: 'agent-failed', count: 2 },
    ])
    expect(reasons.some(isProjectAttentionThreshold)).toBe(false)
  })

  test('does not report a severe change request as a severe risk', () => {
    expect(listProjectAttentionReasons(
      portfolioRow('a', {}, { raid: { openRisks: 1, openIssues: 0, openChangeRequests: 1, highestOpenSeverity: 'critical', highestOpenRiskSeverity: 'low' } }),
      'current',
    )).toEqual([])
  })

  test('leaves out a missing update that is not due yet, and reads a row without metrics', () => {
    expect(listProjectAttentionReasons(portfolioRow('a'), 'missing')).toEqual([])
    expect(listProjectAttentionReasons(guestRow('guest'), 'overdue')).toEqual([{ kind: 'update', state: 'overdue' }])
  })
})

describe('createProjectListRows', () => {
  test('puts only threshold crossings in attention, orders the rest of the running ones by signals, then proposed, on-hold, and closed, and drops archived ones', () => {
    const rows = createProjectListRows(
      [
        portfolioRow('closed', { lifecycleState: 'closed', health: 'off-track' }),
        portfolioRow('calm'),
        portfolioRow('archived', { lifecycleState: 'archived' }),
        portfolioRow('proposed', { lifecycleState: 'proposed' }),
        portfolioRow('late', {}, { schedule: { hasBaseline: true, delayedOpenCount: 1, maxDelayDays: 5 } }),
        portfolioRow('late-and-over', { budgetConsumption: 120 }, { schedule: { hasBaseline: true, delayedOpenCount: 1, maxDelayDays: 4 } }),
        portfolioRow('at-risk', { health: 'at-risk' }),
        portfolioRow('on-hold', { lifecycleState: 'on-hold' }),
        portfolioRow('approved', { lifecycleState: 'approved' }),
      ],
      [updateTarget('calm', 'current')],
    )

    expect(rows.map((row) => [row.projectId, row.group])).toEqual([
      ['late-and-over', 'attention'],
      ['late', 'attention'],
      ['at-risk', 'running'],
      ['approved', 'running'],
      ['calm', 'running'],
      ['proposed', 'proposed'],
      ['on-hold', 'on-hold'],
      ['closed', 'closed'],
    ])
    expect(rows.find((row) => row.projectId === 'closed')?.reasons).toEqual([])
    expect(rows.every((row) => row.updateUnknown === undefined)).toBe(true)
  })

  test('carries the flag that costs in another currency were left out of the budget', () => {
    const [row] = createProjectListRows([portfolioRow('a', { budgetConsumption: 0 }, {
      budget: { amountMinor: 1_000, currency: 'JPY', actualCostMinor: 0, hasOtherCurrencyCost: true },
    })], [])
    expect(row).toMatchObject({ budgetPercent: 0, budgetHasOtherCurrencyCost: true })
  })

  test('shows a guest row without metrics and with an unknown update, since Planning is denied too', () => {
    const [row] = createProjectListRows([guestRow('guest')], undefined)
    expect(row).toMatchObject({ projectId: 'guest', updateUnknown: true, reasons: [], group: 'running' })
    expect(row?.progress).toBeUndefined()
    expect(row?.delayDays).toBeUndefined()
    expect(row?.budgetPercent).toBeUndefined()
  })

  test('marks the update unknown while updates are not read', () => {
    const [row] = createProjectListRows([portfolioRow('a')], undefined)
    expect(row).toMatchObject({ updateUnknown: true, updateState: 'not-configured' })
    expect(row?.latestUpdateAt).toBeUndefined()
  })

  test('keeps the latest update date and leaves out a delay that is not late', () => {
    const [row] = createProjectListRows(
      [portfolioRow('a', {}, { schedule: { hasBaseline: true, delayedOpenCount: 0, maxDelayDays: 0 } })],
      [{
        ...updateTarget('a', 'overdue'),
        latestUpdate: {
          id: 'update-1',
          version: 1,
          health: 'on-track',
          risk: 'low',
          summary: 'Done',
          authorMemberKey: 'member-1',
          createdAt: '2026-11-20T00:00:00.000Z',
        },
      }],
    )

    expect(row?.delayDays).toBeUndefined()
    expect(row?.latestUpdateAt).toBe('2026-11-20T00:00:00.000Z')
    expect(row?.reasons).toEqual([{ kind: 'update', state: 'overdue' }])
  })
})
