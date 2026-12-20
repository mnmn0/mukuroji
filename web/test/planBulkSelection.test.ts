import { describe, expect, test } from 'bun:test'
import { AUTOMATION_SCHEMA_VERSION, type BulkOperation, type BulkOperationItemStatus } from '@mukuroji/contracts'
import { createBulkItemIdentity, type BulkOperationSelection } from '../src/bulk-operations/model/bulkOperation'
import { releaseFinishedPlanBulkSelection, type PlanBulkSelection } from '../src/features/plan/model/planBulkSelection'

/**
 * Creates a selected line of the core team.
 *
 * @param workItemId - Work Item of the line.
 * @returns The selected line.
 */
function line(workItemId: string): BulkOperationSelection {
  return {
    expectedRevision: 1,
    label: workItemId,
    selectionKey: createBulkItemIdentity('core-team', workItemId),
    teamId: 'core-team',
    workItemId,
  }
}

/**
 * Creates a finished operation with one result per Work Item.
 *
 * @param results - Work Item IDs and the status each ended in.
 * @returns The operation.
 */
function operationWith(results: ReadonlyArray<[string, BulkOperationItemStatus]>): BulkOperation {
  return {
    action: { type: 'archive', archived: true },
    actorMemberKey: 'demo@example.com',
    createdAt: '2026-12-03T01:00:00.000Z',
    id: 'bulk-operation-1',
    items: results.map(([workItemId, status]) => ({
      expectedRevision: 1,
      retryable: status === 'failed',
      status,
      teamId: 'core-team',
      undoable: status === 'succeeded',
      workItemId,
    })),
    revision: 2,
    schemaVersion: AUTOMATION_SCHEMA_VERSION,
    status: 'partial',
    updatedAt: '2026-12-03T01:00:01.000Z',
    workspaceId: 'workspace-demo',
  }
}

describe('releaseFinishedPlanBulkSelection', () => {
  test('drops lines that succeeded or were undone and keeps the ones that failed or were skipped', () => {
    const selection: PlanBulkSelection = { scopeVisit: 0, items: [line('done'), line('back'), line('failed'), line('skipped')] }
    const next = releaseFinishedPlanBulkSelection(selection, 0, operationWith([
      ['done', 'succeeded'],
      ['back', 'undone'],
      ['failed', 'failed'],
      ['skipped', 'skipped'],
    ]))
    expect(next.items.map((item) => item.workItemId)).toEqual(['failed', 'skipped'])
  })

  test('drops a finished line that a filter hides as well', () => {
    // The selection holds lines whether they are shown or not, so a hidden retried line goes too.
    const selection: PlanBulkSelection = { scopeVisit: 0, items: [line('hidden'), line('shown')] }
    const next = releaseFinishedPlanBulkSelection(selection, 0, operationWith([['hidden', 'succeeded']]))
    expect(next.items.map((item) => item.workItemId)).toEqual(['shown'])
  })

  test('releases only lines whose status changed since the previous report of the same operation', () => {
    // A retry reports the earlier success again; a line selected again since then stays selected.
    const selection: PlanBulkSelection = { scopeVisit: 0, items: [line('earlier'), line('retried')] }
    const previous = operationWith([['earlier', 'succeeded'], ['retried', 'failed']])
    const next = releaseFinishedPlanBulkSelection(selection, 0, operationWith([['earlier', 'succeeded'], ['retried', 'succeeded']]), previous)
    expect(next.items.map((item) => item.workItemId)).toEqual(['earlier'])
  })

  test('leaves a selection made on a later visit as it is, even after coming back to the same scope', () => {
    // Team (visit 0) -> Project (1) -> the same Team (2): the first visit's late completion is ignored.
    const selection: PlanBulkSelection = { scopeVisit: 2, items: [line('done')] }
    expect(releaseFinishedPlanBulkSelection(selection, 0, operationWith([['done', 'succeeded']]))).toBe(selection)
  })
})
