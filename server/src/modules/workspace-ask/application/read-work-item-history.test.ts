import { expect, test } from 'bun:test'
import {
  readWorkItemHistory,
  type WorkItemHistoryAgentRun,
  type WorkItemHistoryPorts,
  type WorkItemHistoryRunCost,
} from './read-work-item-history'

/** Fixed clock for the tests. */
const NOW = new Date('2026-12-01T00:00:00.000Z')

/**
 * Builds an Agent Run whose cost reads as given.
 *
 * @param startedAt - Start time.
 * @param cost - Cost the caller may see.
 * @returns The run.
 */
function run(startedAt: string, cost: WorkItemHistoryRunCost): WorkItemHistoryAgentRun {
  return { startedAt, agentName: 'Claude Code', readCost: async () => cost }
}

/**
 * Builds ports for a Work Item created on 2026-11-01.
 *
 * @param overrides - Ports exercised by the test.
 * @returns The ports.
 */
function createPorts(overrides: Partial<WorkItemHistoryPorts> = {}): WorkItemHistoryPorts {
  return {
    readWorkItem: async () => ({
      title: 'MK-1 Login',
      href: '/teams/team-1/issues?issueId=wi-1',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-02T00:00:00.000Z',
    }),
    listAgentRuns: async () => ({ runs: [], hasMore: false }),
    listTimeEntries: async () => [],
    now: () => NOW,
    ...overrides,
  }
}

test('returns nothing when the caller cannot read the Work Item', async () => {
  const history = await readWorkItemHistory('team-1', 'wi-1', createPorts({
    readWorkItem: async () => undefined,
    listAgentRuns: async () => { throw new Error('Runs must not be read for a hidden Work Item.') },
  }))
  expect(history).toBeUndefined()
})

test('clips recorded time to the window and counts only the Work Item', async () => {
  let window: [string, string] | undefined
  const history = await readWorkItemHistory('team-1', 'wi-1', createPorts({
    async listTimeEntries(_teamId, from, to) {
      window = [from, to]
      return [
        { workItemId: 'wi-1', startAt: '2026-10-31T23:30:00.000Z', endAt: '2026-11-01T00:30:00.000Z' },
        { workItemId: 'wi-1', startAt: '2026-11-10T00:00:00.000Z', endAt: '2026-11-10T01:00:00.000Z' },
        { workItemId: 'wi-1', startAt: '2026-11-30T23:50:00.000Z', endAt: '2026-12-01T00:20:00.000Z' },
        { workItemId: 'wi-1', startAt: '2026-10-30T00:00:00.000Z', endAt: '2026-10-30T01:00:00.000Z' },
        { workItemId: 'wi-2', startAt: '2026-11-10T00:00:00.000Z', endAt: '2026-11-10T01:00:00.000Z' },
        { startAt: '2026-11-10T00:00:00.000Z', endAt: '2026-11-10T01:00:00.000Z' },
      ]
    },
  }))
  expect(window).toEqual(['2026-11-01T00:00:00.000Z', NOW.toISOString()])
  expect(history?.effort).toEqual({ recordedMinutes: 100, entryCount: 3, since: '2026-11-01T00:00:00.000Z' })
})

test('counts time at most 365 days back', async () => {
  let from: string | undefined
  const history = await readWorkItemHistory('team-1', 'wi-1', createPorts({
    readWorkItem: async () => ({ title: 'Old', href: '/x', createdAt: '2024-01-01T00:00:00.000Z', updatedAt: '2024-01-01T00:00:00.000Z' }),
    async listTimeEntries(_teamId, windowFrom) {
      from = windowFrom
      return []
    },
  }))
  expect(from).toBe('2025-12-01T00:00:00.000Z')
  expect(history?.effort?.since).toBe('2025-12-01T00:00:00.000Z')
  expect(history?.events.map((event) => event.kind)).toEqual(['work-item-created'])
})

test('leaves out recorded time the caller cannot read', async () => {
  const history = await readWorkItemHistory('team-1', 'wi-1', createPorts({ listTimeEntries: async () => undefined }))
  expect(history?.effort).toBeUndefined()
})

test('sums the visible AI cost and marks it partial for hidden, unpriced, or cut usage', async () => {
  const visible = await readWorkItemHistory('team-1', 'wi-1', createPorts({
    listAgentRuns: async () => ({
      runs: [
        run('2026-11-03T00:00:00.000Z', { visible: true, estimatedCostMicroUsd: 250_000, hasMore: false }),
        run('2026-11-04T00:00:00.000Z', { visible: true, estimatedCostMicroUsd: 170_000, hasMore: false }),
      ],
      hasMore: false,
    }),
  }))
  expect(visible?.agentRuns).toEqual({ count: 2, estimatedCostUsd: 0.42 })
  expect(visible?.incomplete).toBe(false)

  for (const cost of [
    { visible: false },
    { visible: true, hasMore: false },
    { visible: true, estimatedCostMicroUsd: 10_000, hasMore: true },
  ] satisfies WorkItemHistoryRunCost[]) {
    const history = await readWorkItemHistory('team-1', 'wi-1', createPorts({
      listAgentRuns: async () => ({
        runs: [
          run('2026-11-03T00:00:00.000Z', { visible: true, estimatedCostMicroUsd: 250_000, hasMore: false }),
          run('2026-11-04T00:00:00.000Z', cost),
        ],
        hasMore: true,
      }),
    }))
    expect(history?.agentRuns.costPartial).toBe(true)
    expect(history?.agentRuns.count).toBe(2)
    expect(history?.incomplete).toBe(true)
  }
})

test('passes the assigned Project to the run listing and adds an event per run', async () => {
  let projectId: string | undefined
  const history = await readWorkItemHistory('team-1', 'wi-1', createPorts({
    readWorkItem: async () => ({
      title: 'MK-1 Login',
      href: '/w',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-02T00:00:00.000Z',
      assignedProjectId: 'project-1',
    }),
    async listAgentRuns(_teamId, _workItemId, assignedProjectId, limit) {
      projectId = assignedProjectId
      expect(limit).toBe(20)
      return { runs: [run('2026-11-03T00:00:00.000Z', { visible: false })], hasMore: false }
    },
  }))
  expect(projectId).toBe('project-1')
  expect(history?.events.map((event) => event.kind)).toEqual(['work-item-created', 'work-item-updated', 'agent-run'])
  expect(history?.agentRuns).toEqual({ count: 1, costPartial: true })
})
