import { describe, expect, test } from 'bun:test'
import type { PortfolioProjectMetrics, TeamPortfolioResponse } from '@mukuroji/contracts'
import {
  createPortfolioDashboardModel,
  listPortfolioDashboardErrors,
} from '../src/features/portfolio-dashboard/model/portfolioDashboard'
import type { ProjectDirectoryTeam } from '../src/projects/api'
import { factoryBoardFixture } from '../src/features/factory-board/fixtures'

/**
 * Builds Project metrics.
 *
 * @param projectId - Project ID.
 * @param overrides - Fields that differ from an on-schedule Project without a budget.
 * @returns The metrics.
 */
function metrics(projectId: string, overrides: Partial<PortfolioProjectMetrics> = {}): PortfolioProjectMetrics {
  return {
    projectId,
    workItems: { total: 10, open: 5, completed: 5, overdueOpen: 0 },
    effort: { estimatedCount: 2, plannedMinutes: 600, remainingMinutes: 300 },
    schedule: { hasBaseline: true, delayedOpenCount: 0 },
    raid: { openRisks: 0, openIssues: 0, openChangeRequests: 0 },
    costHidden: false,
    ...overrides,
  }
}

/**
 * Builds a Team portfolio response.
 *
 * @param teamId - Team ID.
 * @param projects - Rows.
 * @param hiddenProjectCount - Projects the reader cannot read.
 * @returns The response.
 */
function portfolio(teamId: string, projects: PortfolioProjectMetrics[], hiddenProjectCount = 0): TeamPortfolioResponse {
  return {
    schemaVersion: 1,
    teamId,
    generatedAt: '2026-11-23T00:00:00.000Z',
    timeZone: 'Asia/Tokyo',
    projects,
    hiddenProjectCount,
    costHiddenProjectCount: projects.filter((project) => project.costHidden).length,
    viewer: { canCaptureSnapshot: true },
  }
}

const teams: ProjectDirectoryTeam[] = [
  { id: 'core', name: 'Core', projects: [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta', lifecycleState: 'on-hold' }] },
  { id: 'ops', name: 'Ops', projects: [] },
]

const model = createPortfolioDashboardModel({
  teams,
  reads: [
    {
      teamId: 'core',
      agentBoardFailed: false,
      portfolio: portfolio('core', [
        metrics('alpha', {
          schedule: { hasBaseline: true, delayedOpenCount: 2, maxDelayDays: 5 },
          budget: { amountMinor: 1_000_000, currency: 'JPY', periodFrom: '2026-11-01', periodTo: '2026-11-30', actualCostMinor: 950_000, hasOtherCurrencyCost: false },
          raid: { openRisks: 2, openIssues: 1, openChangeRequests: 0, highestOpenSeverity: 'high' },
        }),
        metrics('beta', { costHidden: true }),
      ], 3),
    },
    { teamId: 'ops', agentBoardFailed: false, error: Object.assign(new Error('x'), { status: 413 }) },
  ],
})

describe('createPortfolioDashboardModel', () => {
  test('joins reads with the directory and counts hidden Projects', () => {
    expect(model.rows.map((row) => row.key)).toEqual(['core/alpha', 'core/beta'])
    expect(model.hiddenProjectCount).toBe(3)
    expect(model.costHiddenProjectCount).toBe(1)
    expect(model.tooLargeTeamNames).toEqual(['Ops'])
    const [alpha, beta] = model.rows
    expect(alpha).toMatchObject({ countProgress: 50, budgetConsumption: 95 })
    expect(beta).toMatchObject({ projectName: 'Beta', lifecycleState: 'on-hold' })
    expect(beta?.budgetConsumption).toBeUndefined()
    expect(model.agentRunsIncomplete).toBe(false)
    expect(model.agentRunsTruncated).toBe(false)
  })

  test('marks Agent Runs incomplete when a Team\'s Factory board read fails', () => {
    const partial = createPortfolioDashboardModel({
      teams,
      reads: [{ teamId: 'core', agentBoardFailed: true, portfolio: portfolio('core', [metrics('alpha')]) }],
    })
    expect(partial.agentRunsIncomplete).toBe(true)
    expect(partial.rows.map((row) => row.key)).toEqual(['core/alpha'])
  })

  test('marks Agent Runs truncated when a Factory board read stops at its bound', () => {
    const truncated = createPortfolioDashboardModel({
      teams,
      reads: [{
        teamId: 'core',
        agentBoardFailed: false,
        agentBoard: { ...factoryBoardFixture, activeRunsHasMore: true },
        portfolio: portfolio('core', [metrics('alpha')]),
      }],
    })
    expect(truncated.agentRunsTruncated).toBe(true)
    expect(truncated.agentRunsIncomplete).toBe(false)
  })

})

describe('listPortfolioDashboardErrors', () => {
  test('keeps every Team read failure so an expired session reaches the Workspace shell', () => {
    const expired = { status: 401, code: 'EnterpriseSessionExpired' }
    const boardDenied = { status: 403, code: 'EnterpriseSessionIpDenied' }
    expect(listPortfolioDashboardErrors(
      [
        { teamId: 'a', error: expired, agentBoardFailed: false },
        { teamId: 'b', agentBoardFailed: true, agentBoardError: boardDenied },
        { teamId: 'c', agentBoardFailed: false },
      ],
    )).toEqual([expired, boardDenied])
  })
})
