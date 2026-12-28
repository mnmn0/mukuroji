import { describe, expect, test } from 'bun:test'
import type { PlanningSnapshot } from '@mukuroji/contracts'
import {
  createPlanDependencyPath,
  listPlanDependencyArrows,
  listPlanDependencyEndpoints,
  resolvePlanDependencyEdge,
} from '../src/features/plan/model/planDependencies'
import { planRowFixtures } from '../src/features/plan/fixtures'
import { planningSnapshotFixture } from '../src/planning/fixtures'
import { createWorkItemDependencyEndpointKey } from '../src/work-items/model/workItemDependencies'

/**
 * Builds a snapshot whose graph joins the plan fixtures' Work Items.
 *
 * @param conflicted - Whether the design → build rule is reported broken.
 * @returns The snapshot.
 */
function createSnapshot(conflicted = false): PlanningSnapshot {
  return {
    ...planningSnapshotFixture,
    workItemDependencies: [
      {
        id: 'design-build',
        predecessor: { teamId: 'core-team', workItemId: 'design' },
        successor: { teamId: 'core-team', workItemId: 'build' },
        type: 'finish-to-start',
        lagDays: 0,
        createdAt: '2026-07-01T00:00:00.000Z',
        updatedAt: '2026-07-01T00:00:00.000Z',
      },
      {
        id: 'build-outside',
        predecessor: { teamId: 'core-team', workItemId: 'build' },
        successor: { teamId: 'core-team', workItemId: 'outside' },
        type: 'start-to-start',
        lagDays: 0,
        createdAt: '2026-07-01T00:00:00.000Z',
        updatedAt: '2026-07-01T00:00:00.000Z',
      },
    ],
    workItemDependencySummary: {
      ...planningSnapshotFixture.workItemDependencySummary,
      criticalPath: {
        workItems: [{ teamId: 'core-team', workItemId: 'design' }, { teamId: 'core-team', workItemId: 'build' }],
        totalDurationDays: 19,
        slackByWorkItemKey: {},
      },
      conflicts: conflicted
        ? [{
            code: 'dependency-violation',
            dependencyId: 'design-build',
            workItem: { teamId: 'core-team', workItemId: 'build' },
            requiredDate: '2026-07-25',
            actualDate: '2026-07-20',
          }]
        : [],
    },
  }
}

describe('plan dependencies', () => {
  test('draws an arrow only between two scheduled plan lines', () => {
    const arrows = listPlanDependencyArrows(createSnapshot(), planRowFixtures)

    expect(arrows).toEqual([{
      dependencyId: 'design-build',
      predecessorKey: createWorkItemDependencyEndpointKey({ teamId: 'core-team', workItemId: 'design' }),
      successorKey: createWorkItemDependencyEndpointKey({ teamId: 'core-team', workItemId: 'build' }),
      from: 'end',
      to: 'start',
      critical: true,
      conflict: false,
    }])
  })

  test('marks an arrow whose rule the dates break', () => {
    const [arrow] = listPlanDependencyArrows(createSnapshot(true), planRowFixtures)

    expect(arrow?.conflict).toBe(true)
  })

  test('draws nothing before the graph is read', () => {
    expect(listPlanDependencyArrows(undefined, planRowFixtures)).toEqual([])
  })

  test('joins the edges each dependency type names', () => {
    expect([
      resolvePlanDependencyEdge('finish-to-start', 'predecessor'),
      resolvePlanDependencyEdge('finish-to-start', 'successor'),
      resolvePlanDependencyEdge('start-to-start', 'predecessor'),
      resolvePlanDependencyEdge('start-to-start', 'successor'),
      resolvePlanDependencyEdge('finish-to-finish', 'successor'),
      resolvePlanDependencyEdge('start-to-finish', 'predecessor'),
      resolvePlanDependencyEdge('start-to-finish', 'successor'),
    ]).toEqual(['end', 'start', 'start', 'start', 'end', 'start', 'end'])
  })

  test('leaves the predecessor and enters the successor from the sides the edges face', () => {
    expect(createPlanDependencyPath({ x: 100, y: 10 }, 'end', { x: 40, y: 50 }, 'start'))
      .toBe('M 100 10 H 110 V 30 H 30 V 50 H 40')
    expect(createPlanDependencyPath({ x: 20, y: 10 }, 'start', { x: 80, y: 50 }, 'end'))
      .toBe('M 20 10 H 10 V 30 H 90 V 50 H 80')
  })

  test('lists every plan line as an endpoint the list may use', () => {
    expect(listPlanDependencyEndpoints(planRowFixtures)).toEqual(
      planRowFixtures.map((row) => ({ teamId: row.workItem.teamId, workItemId: row.workItem.id })),
    )
  })
})
