import { afterEach, expect, test } from 'bun:test'
import type { AnalyticsQueryInput, AnalyticsSnapshot, AnalyticsSnapshotRecord, AnalyticsWidget } from '@mukuroji/contracts'
import { readAnalyticsInvestmentTeamAccess, readAuthorizedAnalyticsInvestment } from '../../../../api/shared/analytics-investment'
import type { WorkspacePrincipal } from '../../../../api/shared/project-access'
import { createApiTestHarness } from '../../../../api/test-support/api-test-harness'
import { InMemoryAnalyticsRepository } from '../../analytics'

const {
  analyticsApiRequest,
  app,
  configureFakeProjectClients,
  getTestAppDependencies,
  resetTestApp,
  runWithTestAppDependencies,
  setTestAppDependencies,
} = createApiTestHarness()

const workspaceId = 'user#demo@example.com'
const memberKey = 'sato@example.com'
const hourMs = 3_600_000

afterEach(() => {
  resetTestApp()
})

/** Query period; it covers the time entries. */
const period = { from: '2026-06-01T00:00:00.000Z', to: '2026-07-31T23:59:59.999Z' }

/**
 * Creates a query over the period with the given widgets.
 *
 * @param widgets - Widgets.
 * @param filter - Filter fields added to the period.
 * @returns Query.
 */
function createQuery(widgets: AnalyticsWidget[], filter: Partial<AnalyticsQueryInput['filter']> = {}): AnalyticsQueryInput {
  return { filter: { period, ...filter }, widgets, asOf: '2026-08-01T00:00:00.000Z', timeZone: 'UTC' }
}

/**
 * Configures the fake Workspace with billable time on two Work Items, one of them assigned to new
 * development.
 *
 * @param role - Team role of the viewer.
 * @param workspaceRole - Workspace role of the viewer.
 */
async function configure(role: 'manager' | 'member', workspaceRole: 'admin' | 'member' = 'admin') {
  configureFakeProjectClients(true, { teamIssueCount: 2, role, workspaceRole })
  setTestAppDependencies({
    analytics: new InMemoryAnalyticsRepository(),
    auditEvents: {
      async getEvent() {
        return undefined
      },
      async query() {
        return { events: [] }
      },
    },
  })
  const { issues } = await getTestAppDependencies().workItems.teamIssues.getTeamIssues(workspaceId, 'core-team')
  const timeTracking = getTestAppDependencies().timeTracking.timeTrackingService
  /**
   * Records billable time on a Work Item.
   *
   * @param workItemId - Work Item ID.
   * @param hours - Hours worked.
   * @param hourlyRateMinor - Hourly rate in minor units.
   * @param currency - Currency of the rate.
   */
  const record = async (workItemId: string, hours: number, hourlyRateMinor: number, currency = 'JPY') => {
    const issue = issues.find((candidate) => candidate.id === workItemId)
    await timeTracking.createEntry({
      workspaceId,
      teamId: 'core-team',
      ...(issue?.assignedProjectId === undefined ? {} : { projectId: issue.assignedProjectId }),
      workItemId,
      userId: memberKey,
      startAt: '2026-06-10T00:00:00.000Z',
      endAt: new Date(Date.parse('2026-06-10T00:00:00.000Z') + hours * hourMs).toISOString(),
      billable: true,
      currency,
      hourlyRateMinor,
      source: 'manual',
    }, true)
  }
  await record('onboarding-friction', 2, 5_000)
  await record('work-item-1', 1, 4_000)
  await record('work-item-1', 1, 1_000, 'USD')
  await timeTracking.saveInvestmentAssignments({
    workspaceId,
    teamId: 'core-team',
    actorUserId: 'demo@example.com',
    assignments: { projects: {}, workItems: { 'onboarding-friction': 'new-development' } },
    expectedRevision: 0,
  })
}

/**
 * Runs an Analytics query and returns its snapshot.
 *
 * @param query - Query.
 * @returns Snapshot.
 */
async function readSnapshot(query: AnalyticsQueryInput): Promise<AnalyticsSnapshot> {
  const response = await analyticsApiRequest('/api/analytics/query', query)
  expect(response.status).toBe(200)
  const body: { snapshot: AnalyticsSnapshot } = await response.json()
  return body.snapshot
}

/** Workspace administrator, who manages every Team as a whole. */
const administrator: WorkspacePrincipal = {
  directoryId: workspaceId,
  userKey: 'demo@example.com',
  actorId: 'demo',
  isSystemAdmin: true,
  groups: [],
  principalKind: 'member',
  workspaceMember: {
    id: 'demo',
    memberKey: 'demo@example.com',
    email: 'demo@example.com',
    role: 'admin',
    status: 'active',
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  workspaceRole: 'admin',
  workspaceMemberStatus: 'active',
}

/**
 * Reads the time by investment category as the administrator.
 *
 * @param projectIds - Projects of the filter, when any.
 * @returns The time.
 */
async function readInvestment(projectIds?: string[]) {
  return await runWithTestAppDependencies(async () => {
    const asOf = '2026-08-01T00:00:00.000Z'
    const access = await readAnalyticsInvestmentTeamAccess(administrator, ['core-team'])
    return await readAuthorizedAnalyticsInvestment(
      administrator,
      { period, ...(projectIds === undefined ? {} : { projectIds }) },
      asOf,
      'UTC',
      access,
    )
  })
}

test('reads the period time of a managed Team by investment category, the same figures as the time report', async () => {
  await configure('manager')
  const investment = await readInvestment()
  expect(investment).toMatchObject({ currency: 'JPY', currencyFractionDigits: 0, personMonthHours: 160, measuredTeamIds: ['core-team'], unmeasuredTeamCount: 0 })
  expect(investment.teamScopeKeys).toEqual(['scope:core-team', 'whole-team:core-team'])
  expect(investment.categories.map((category) => [category.key, category.group])).toEqual([
    ['new-development', 'capex'],
    ['enhancement', 'capex'],
    ['maintenance', 'capex'],
    ['operations', 'opex'],
    ['management', 'opex'],
    ['unclassified', 'unclassified'],
  ])
  expect([...investment.cells].sort((left, right) => left.categoryKey.localeCompare(right.categoryKey))).toEqual([
    { teamId: 'core-team', categoryKey: 'new-development', minutes: 120, costMinorByCurrency: { JPY: 10_000 } },
    { teamId: 'core-team', categoryKey: 'unclassified', minutes: 120, costMinorByCurrency: { JPY: 4_000, USD: 1_000 } },
  ])
})

test('reads only the time of the filtered Projects', async () => {
  await configure('manager')
  // The fake Work Items are in the Project refero.
  expect((await readInvestment(['refero'])).cells).toHaveLength(2)
  expect((await readInvestment(['other-project'])).cells).toEqual([])
})

test('reads no time after the as-of time', async () => {
  await configure('manager')
  const investment = await runWithTestAppDependencies(async () =>
    await readAuthorizedAnalyticsInvestment(
      administrator,
      { period },
      // The entries start on 2026-06-10.
      '2026-06-05T00:00:00.000Z',
      'UTC',
      { measuredTeamIds: ['core-team'], unmeasuredTeamCount: 0, teamScopeKeys: [] },
    ))
  expect(investment.cells).toEqual([])
})

test('leaves out a Team the viewer does not manage as a whole', async () => {
  await configure('member', 'member')
  const snapshot = await readSnapshot(createQuery([
    { id: 'months', title: 'Months', type: 'metric', metric: 'investment-person-months' },
  ]))
  expect(snapshot.widgets[0]?.value).toBe(0)
  expect(snapshot.widgets[0]?.warnings).toContain('1 Team(s) you do not manage as a whole were left out.')
})

test('counts the Teams of the report scope whatever Work Items the report lists', async () => {
  await configure('member', 'member')
  for (const workItems of [[], [{ teamId: 'other-team', workItemId: 'missing' }]]) {
    const query = createQuery([{ id: 'months', title: 'Months', type: 'metric', metric: 'investment-person-months' }])
    const snapshot = await readSnapshot({ ...query, filter: { ...query.filter, workItems } })
    expect(snapshot.widgets[0]?.warnings).toContain('1 Team(s) you do not manage as a whole were left out.')
  }
})

test('a saved investment snapshot keeps the Team scope it fixed', async () => {
  const repository = new InMemoryAnalyticsRepository()
  await configure('member', 'member')
  setTestAppDependencies({ analytics: repository })
  const query = createQuery([{ id: 'months', title: 'Months', type: 'metric', metric: 'investment-person-months' }], { workItems: [] })
  await repository.createReport(workspaceId, 'demo@example.com', {
    id: 'investment-report',
    name: 'Investment report',
    visibility: 'personal',
    timeZone: query.timeZone,
    filter: query.filter,
    widgets: query.widgets,
  })
  const created = await analyticsApiRequest('/api/analytics/reports/investment-report/snapshots', { asOf: query.asOf })
  expect(created.status).toBe(201)
  const { snapshotRecord }: { snapshotRecord: AnalyticsSnapshotRecord } = await created.json()
  expect(snapshotRecord.snapshot.widgets[0]?.warnings).toContain('1 Team(s) you do not manage as a whole were left out.')
  const response = await app.request('/api/analytics/reports/investment-report/snapshots', { headers: { Authorization: 'Bearer test-token' } })
  expect(response.status).toBe(200)
  const body: { snapshots: AnalyticsSnapshotRecord[] } = await response.json()
  expect(body.snapshots).toHaveLength(1)
})

test('rejects groupings that investment widgets do not support', async () => {
  await configure('manager')
  for (const widget of [
    { id: 'chart', title: 'Chart', type: 'chart', visualization: 'bar', metric: 'investment-person-months' },
    { id: 'share', title: 'Share', type: 'metric', metric: 'investment-share', groupBy: { dimension: 'team' } },
    { id: 'week', title: 'Week', type: 'metric', metric: 'investment-cost', groupBy: { dimension: 'week' } },
    { id: 'lead', title: 'Lead', type: 'metric', metric: 'lead-time', groupBy: { dimension: 'investment-category' } },
  ] satisfies AnalyticsWidget[]) {
    const response = await analyticsApiRequest('/api/analytics/query', createQuery([widget]))
    expect(response.status).toBe(400)
  }
})
