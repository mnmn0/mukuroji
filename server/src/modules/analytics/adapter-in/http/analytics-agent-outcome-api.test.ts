import { afterEach, expect, test } from 'bun:test'
import type { AgentRunOutcome, AnalyticsQueryInput, AnalyticsSnapshot, AnalyticsWidget } from '@mukuroji/contracts'
import { createApiTestHarness } from '../../../../api/test-support/api-test-harness'
import {
  InMemoryAgentRunStore,
  InMemoryAgentRunUsageStore,
  createActiveAgentRun,
  finishAgentRun,
  readStartAgentRunRequest,
  type StoredAgentRun,
} from '../../../agent-runs'
import { InMemoryAnalyticsRepository } from '../../analytics'
import { ANALYTICS_AGENT_USAGE_UNAVAILABLE_WARNING } from '../../analytics-agent-usage'

const {
  analyticsApiRequest,
  configureFakeProjectClients,
  resetTestApp,
  setTestAppDependencies,
} = createApiTestHarness()

const workspaceId = 'user#demo@example.com'
const memberKey = 'sato@example.com'
const hourMs = 3_600_000

afterEach(() => {
  resetTestApp()
  delete process.env.SOFTWARE_FACTORY
})

/** Query period; the fake Work Items exist from June. */
const period = { from: '2026-07-01T00:00:00.000Z', to: '2026-07-31T23:59:59.999Z' }

/** One widget per Agent Run outcome metric (ADR 0126). */
const outcomeWidgets: AnalyticsWidget[] = [
  { id: 'failure', title: 'Failure', type: 'metric', metric: 'agent-run-failure-rate' },
  { id: 'rework', title: 'Rework', type: 'metric', metric: 'agent-rework-rate' },
  { id: 'intervention', title: 'Intervention', type: 'metric', metric: 'agent-intervention-rate' },
  { id: 'autonomy', title: 'Autonomy', type: 'metric', metric: 'agent-autonomy-rate' },
]

/**
 * Creates a query over July with the given widgets.
 *
 * @param widgets - Widgets.
 * @returns Query.
 */
function createQuery(widgets: AnalyticsWidget[]): AnalyticsQueryInput {
  return { filter: { period }, widgets, asOf: '2026-08-01T00:00:00.000Z', timeZone: 'UTC' }
}

/**
 * Configures the fake Workspace and an Agent Run store without any telemetry usage.
 *
 * @returns A function that seeds one finished run.
 */
function configure() {
  configureFakeProjectClients(true, { teamIssueCount: 2, role: 'member', workspaceRole: 'member' })
  const runs = new InMemoryAgentRunStore()
  setTestAppDependencies({
    analytics: new InMemoryAnalyticsRepository(),
    agentRuns: runs,
    agentRunUsage: new InMemoryAgentRunUsageStore(),
    auditEvents: {
      async getEvent() {
        return undefined
      },
      async query() {
        return { events: [] }
      },
    },
  })
  /**
   * Seeds a run that worked from `start` for one hour.
   *
   * @param workItemId - Work Item ID.
   * @param start - Start instant.
   * @param outcome - Outcome.
   * @param resumedFrom - Run the new run resumed, when it is a resume.
   * @returns The finished run.
   */
  return (workItemId: string, start: string, outcome: AgentRunOutcome, resumedFrom?: StoredAgentRun) => {
    const startedAt = new Date(start)
    const run = createActiveAgentRun({
      directoryId: workspaceId,
      teamId: 'core-team',
      workItemId,
      workItemGeneration: { createdAt: '2026-06-08T00:00:00.000Z' },
      assigneeUserId: memberKey,
      start: readStartAgentRunRequest({ expectedRevision: 1, workflowStatusId: 'in-progress', runtime: 'claude-code', agentName: 'Claude Code', instanceId: 'laptop' }),
      credentialId: 'agent-key',
      startRevision: 2,
      leaseMinutes: 30,
      now: startedAt,
    })
    const finished: StoredAgentRun = {
      ...finishAgentRun(run, outcome, 'agent', new Date(startedAt.getTime() + hourMs)),
      ...(resumedFrom === undefined ? {} : { resumedFromRunId: resumedFrom.runId }),
    }
    runs.seed(finished)
    return finished
  }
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

test('rates the outcomes of the period\'s Agent Runs, also without telemetry, for any viewer', async () => {
  const seed = configure()
  // Before the period: decides that the first July run of work-item-1 is rework.
  seed('work-item-1', '2026-06-20T00:00:00.000Z', 'completed')
  seed('work-item-1', '2026-07-02T00:00:00.000Z', 'failed')
  const paused = seed('work-item-1', '2026-07-03T00:00:00.000Z', 'paused')
  seed('work-item-1', '2026-07-04T00:00:00.000Z', 'completed', paused)
  seed('onboarding-friction', '2026-07-05T00:00:00.000Z', 'released')
  seed('onboarding-friction', '2026-07-06T00:00:00.000Z', 'completed')

  const snapshot = await readSnapshot(createQuery(outcomeWidgets))
  expect(snapshot.widgets.map((widget) => [widget.metric, widget.value, widget.sampleSize])).toEqual([
    // 1 failed of 4 runs that did not pause.
    ['agent-run-failure-rate', 25, 4],
    // work-item-1: failed (after completed), paused (after failed); onboarding-friction: none.
    ['agent-rework-rate', 40, 5],
    ['agent-intervention-rate', 20, 5],
    // Only the last onboarding-friction run completed on its own; the other completed run resumed a pause.
    ['agent-autonomy-rate', 20, 5],
  ])

  const evidence = await analyticsApiRequest('/api/analytics/evidence', {
    metric: 'agent-intervention-rate',
    filter: { period },
    asOf: '2026-08-01T00:00:00.000Z',
    timeZone: 'UTC',
  })
  expect(evidence.status).toBe(200)
  const page: { items: Array<{ workItemId: string; value?: number }> } = await evidence.json()
  expect(page.items.filter((item) => item.value === 1).map((item) => item.workItemId)).toEqual(['onboarding-friction'])
  expect(page.items).toHaveLength(5)
})

test('returns no value with a warning when no run finished in the period', async () => {
  configure()
  const snapshot = await readSnapshot(createQuery([outcomeWidgets[0]!]))
  expect(snapshot.widgets[0]).toMatchObject({ value: null, sampleSize: 0, warnings: ['No Agent Runs finished in this period.'] })
})

test('rejects grouping an outcome metric by model', async () => {
  configure()
  const response = await analyticsApiRequest('/api/analytics/query', createQuery([{ ...outcomeWidgets[0]!, type: 'chart', visualization: 'bar', groupBy: { dimension: 'model' } }]))
  expect(response.status).toBe(400)
})

test('returns the unavailable warning when the deployment has no Software factory', async () => {
  configure()
  process.env.SOFTWARE_FACTORY = 'disabled'
  const snapshot = await readSnapshot(createQuery(outcomeWidgets.filter((widget) => widget.metric === 'agent-autonomy-rate')))
  expect(snapshot.widgets[0]).toMatchObject({ value: null, warnings: [ANALYTICS_AGENT_USAGE_UNAVAILABLE_WARNING] })
})

test('decides the autonomy of a run older than the read history from its own row', async () => {
  const seed = configure()
  // 101 runs: the run history read holds the newest 100, so the first run is read on its own.
  for (let index = 0; index <= 100; index += 1) {
    seed('work-item-1', new Date(Date.parse('2026-07-01T00:00:00.000Z') + index * 2 * hourMs).toISOString(), 'completed')
  }
  const snapshot = await readSnapshot(createQuery(outcomeWidgets.filter((widget) => widget.metric === 'agent-autonomy-rate')))
  // Every run completed without a person's report; the run outside the history is counted too.
  expect(snapshot.widgets.map((widget) => [widget.value, widget.sampleSize])).toEqual([[100, 101]])
})
