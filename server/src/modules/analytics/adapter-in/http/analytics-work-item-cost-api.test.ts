import { afterEach, expect, test } from 'bun:test'
import {
  WORK_ITEM_SCHEMA_VERSION,
  createDefaultDueDateWorkItemSchedule,
  deriveWorkItemScheduleDueDate,
  type AnalyticsQueryInput,
  type AnalyticsSnapshot,
  type AnalyticsWidget,
  type CanonicalWorkItem,
} from '@mukuroji/contracts'
import { readAuthorizedAnalyticsWorkItemCosts } from '../../../../api/shared/analytics-work-item-cost'
import type { WorkspacePrincipal } from '../../../../api/shared/project-access'
import { createApiTestHarness } from '../../../../api/test-support/api-test-harness'
import {
  InMemoryAgentRunStore,
  InMemoryAgentRunUsageStore,
  createActiveAgentRun,
  finishAgentRun,
  formatUsageBucketStart,
  hashAgentInstanceId,
  readStartAgentRunRequest,
} from '../../../agent-runs'
import { InMemoryAnalyticsRepository } from '../../analytics'
import { ANALYTICS_WORK_ITEM_COST_UNAVAILABLE_WARNING } from '../../analytics-work-item-cost'

const {
  analyticsApiRequest,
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
  delete process.env.SOFTWARE_FACTORY
})

/** Query period; it covers when the fake Work Items were last updated. */
const period = { from: '2026-06-01T00:00:00.000Z', to: '2026-07-31T23:59:59.999Z' }

/** Mean and median Work Item unit cost and the mean AI cost per Work Item (ADR 0126). */
const costWidgets: AnalyticsWidget[] = [
  { id: 'mean', title: 'Mean', type: 'metric', metric: 'work-item-unit-cost' },
  { id: 'median', title: 'Median', type: 'metric', metric: 'work-item-unit-cost', aggregation: 'median' },
  { id: 'ai', title: 'AI', type: 'metric', metric: 'work-item-agent-cost' },
]

/**
 * Creates a query over the period with the given widgets.
 *
 * @param widgets - Widgets.
 * @returns Query.
 */
function createQuery(widgets: AnalyticsWidget[]): AnalyticsQueryInput {
  return { filter: { period }, widgets, asOf: '2026-08-01T00:00:00.000Z', timeZone: 'UTC' }
}

/**
 * Configures the fake Workspace with time entries and one Agent Run on its Work Items.
 *
 * @param role - Team role of the viewer.
 * @param currency - Currency of the time entries.
 * @returns The Agent Run store.
 */
async function configure(role: 'manager' | 'member', currency = 'JPY') {
  configureFakeProjectClients(true, { teamIssueCount: 2, role, workspaceRole: 'member' })
  const runs = new InMemoryAgentRunStore()
  const usage = new InMemoryAgentRunUsageStore()
  setTestAppDependencies({
    analytics: new InMemoryAnalyticsRepository(),
    agentRuns: runs,
    agentRunUsage: usage,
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
   */
  const record = async (workItemId: string, hours: number, hourlyRateMinor: number) => {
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
  const startedAt = new Date('2026-06-15T00:00:00.000Z')
  const run = createActiveAgentRun({
    directoryId: workspaceId,
    teamId: 'core-team',
    workItemId: 'work-item-1',
    workItemGeneration: { createdAt: '2026-06-08T00:00:00.000Z' },
    assigneeUserId: memberKey,
    start: readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'claude-code', agentName: 'Claude Code', instanceId: 'laptop' }),
    credentialId: 'agent-key',
    startRevision: 2,
    leaseMinutes: 30,
    now: startedAt,
  })
  runs.seed(finishAgentRun(run, 'completed', 'agent', new Date(startedAt.getTime() + hourMs)))
  await usage.recordBatch(workspaceId, memberKey, 'batch-1', [{
    bucketStart: formatUsageBucketStart(startedAt.getTime() + 10 * 60_000),
    instanceIdHash: hashAgentInstanceId('laptop'),
    model: 'claude-sonnet-5-5',
    inputTokens: 1_000,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costMicroUsd: 2_500_000,
    requestCount: 1,
    durationMs: 0,
  }])
  return runs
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

/**
 * Creates a completed canonical Work Item of the fake Team.
 *
 * @param id - Work Item ID.
 * @returns The Work Item.
 */
function completedWorkItem(id: string): CanonicalWorkItem {
  const schedule = createDefaultDueDateWorkItemSchedule('2026-07-31')
  return {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 2,
    id,
    teamId: 'core-team',
    title: id,
    assigneeUserId: memberKey,
    creatorMemberKey: memberKey,
    workflowStatusId: 'completed',
    statusCategory: 'completed',
    workflowSchemaVersion: 1,
    customFieldValues: {},
    relationIds: [],
    dueDate: deriveWorkItemScheduleDueDate(schedule),
    schedule,
    priority: 'medium',
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    source: 'dynamodb',
  }
}

/** Workspace administrator, who sees every Team's costs. */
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

test('reads the labor cost from time entries and the AI cost from Agent Runs of each completed Work Item', async () => {
  await configure('manager')
  const items = [completedWorkItem('onboarding-friction'), completedWorkItem('work-item-1')]
  const costs = await runWithTestAppDependencies(() => readAuthorizedAnalyticsWorkItemCosts(administrator, items, items, '2026-08-01T00:00:00.000Z'))
  expect(costs).toMatchObject({ currency: 'JPY', currencyFractionDigits: 0, agentCostRead: true })
  expect([...costs.managedTeamIds]).toEqual(['core-team'])
  expect(costs.costScopeKeys).toContain('whole-team:core-team')
  expect(Object.fromEntries(costs.workItems)).toEqual({
    'core-team\0onboarding-friction': { laborCostMinor: 10_000, otherCurrencyEntries: 0, agentCostMicroUsd: 0, agentCostLowerBound: false },
    'core-team\0work-item-1': { laborCostMinor: 4_000, otherCurrencyEntries: 0, agentCostMicroUsd: 2_500_000, agentCostLowerBound: false },
  })
})

test('counts only the part of a time entry worked by the as-of time', async () => {
  await configure('manager')
  const items = [completedWorkItem('onboarding-friction')]
  // The 2-hour entry started at 2026-06-10T00:00Z, so 30 minutes were worked by this as-of time.
  const costs = await runWithTestAppDependencies(() => readAuthorizedAnalyticsWorkItemCosts(administrator, items, items, '2026-06-10T00:30:00.000Z'))
  expect(costs.workItems.get('core-team\0onboarding-friction')?.laborCostMinor).toBe(2_500)
})

test('counts time entries in another currency without adding them', async () => {
  await configure('manager', 'USD')
  const items = [completedWorkItem('onboarding-friction')]
  const costs = await runWithTestAppDependencies(() => readAuthorizedAnalyticsWorkItemCosts(administrator, items, items, '2026-08-01T00:00:00.000Z'))
  expect(costs.workItems.get('core-team\0onboarding-friction')).toMatchObject({ laborCostMinor: 0, otherCurrencyEntries: 1 })
})

test('leaves the AI cost out where the Software factory is not deployed', async () => {
  await configure('manager')
  process.env.SOFTWARE_FACTORY = 'disabled'
  const items = [completedWorkItem('work-item-1')]
  const costs = await runWithTestAppDependencies(() => readAuthorizedAnalyticsWorkItemCosts(administrator, items, items, '2026-08-01T00:00:00.000Z'))
  expect(costs.agentCostRead).toBe(false)
  expect(costs.workItems.get('core-team\0work-item-1')?.agentCostMicroUsd).toBe(0)
})

test('rejects a cost scope with more finished Agent Runs than one query reads', async () => {
  const runs = await configure('manager')
  const items = Array.from({ length: 6 }, (_, index) => completedWorkItem(`bulk-${index}`))
  const startedAt = new Date('2026-06-20T00:00:00.000Z')
  for (const item of items) {
    for (let index = 0; index < 90; index += 1) {
      const run = createActiveAgentRun({
        directoryId: workspaceId,
        teamId: 'core-team',
        workItemId: item.id,
        workItemGeneration: { createdAt: '2026-06-08T00:00:00.000Z' },
        assigneeUserId: memberKey,
        start: readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'claude-code', agentName: 'Claude Code', instanceId: 'laptop' }),
        credentialId: 'agent-key',
        startRevision: 2,
        leaseMinutes: 30,
        now: new Date(startedAt.getTime() + index * 60_000),
      })
      runs.seed(finishAgentRun(run, 'completed', 'agent', new Date(startedAt.getTime() + index * 60_000 + 1_000)))
    }
  }
  const read = runWithTestAppDependencies(() => readAuthorizedAnalyticsWorkItemCosts(administrator, items, items, '2026-08-01T00:00:00.000Z'))
  await expect(read).rejects.toMatchObject({ status: 413, code: 'AnalyticsWorkItemCostLimitExceeded' })
})

test('returns the cost widgets of a query, in the Workspace currency', async () => {
  await configure('member')
  const snapshot = await readSnapshot(createQuery(costWidgets))
  expect(snapshot.widgets.map((widget) => [widget.metric, widget.currency ?? null, widget.warnings.includes(ANALYTICS_WORK_ITEM_COST_UNAVAILABLE_WARNING)])).toEqual([
    ['work-item-unit-cost', 'JPY', false],
    ['work-item-unit-cost', 'JPY', false],
    ['work-item-agent-cost', null, false],
  ])
})

test('leaves out the costs of a Team whose every Project the viewer manages without managing the Team', async () => {
  await configure('manager')
  const projectManager: WorkspacePrincipal = {
    ...administrator,
    isSystemAdmin: false,
    workspaceRole: 'member',
    ...(administrator.workspaceMember === undefined ? {} : { workspaceMember: { ...administrator.workspaceMember, role: 'member' } }),
  }
  const items = [completedWorkItem('onboarding-friction'), completedWorkItem('work-item-1')]
  const costs = await runWithTestAppDependencies(() => readAuthorizedAnalyticsWorkItemCosts(projectManager, items, items, '2026-08-01T00:00:00.000Z'))
  // Every Project's Agent Run cost is visible to them (ADR 0111), but the labor cost is not (ADR 0126).
  expect([...costs.managedTeamIds]).toEqual([])
  expect(costs.workItems.size).toBe(0)
  expect(costs.costScopeKeys).toContain('team:core-team')
  expect(costs.costScopeKeys).not.toContain('whole-team:core-team')
})

test('rejects an aggregation on another metric', async () => {
  await configure('manager')
  const response = await analyticsApiRequest('/api/analytics/query', createQuery([
    { id: 'lead', title: 'Lead', type: 'metric', metric: 'lead-time', aggregation: 'median' },
  ]))
  expect(response.status).toBe(400)
})
