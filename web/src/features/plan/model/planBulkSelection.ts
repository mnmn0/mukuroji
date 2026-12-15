import type { BulkOperation } from '@mukuroji/contracts'
import { createBulkItemIdentity, type BulkOperationSelection } from '../../../bulk-operations/model/bulkOperation'

/** Lines the plan holds for a bulk change, tied to the scope they were selected in. */
export type PlanBulkSelection = {
  /** Scope the lines were selected in. */
  scopeKey: string
  /** Selected lines, including ones a filter or reload currently hides. */
  items: readonly BulkOperationSelection[]
}

/**
 * Drops from the held selection the lines a finished bulk operation changed or put back.
 *
 * Lines that succeeded or were undone leave the selection whether they are shown or not, so a
 * retry or undo of a hidden line does not leave it selected. A completion that belongs to another
 * scope than the one the selection was made in leaves the selection as it is.
 *
 * @param selection - Selection the plan holds now.
 * @param operationScopeKey - Scope the operation was started in.
 * @param operation - Operation that finished.
 * @returns The selection without the finished lines, or the same object when nothing changes.
 */
export function releaseFinishedPlanBulkSelection(
  selection: PlanBulkSelection,
  operationScopeKey: string,
  operation: BulkOperation,
): PlanBulkSelection {
  if (selection.scopeKey !== operationScopeKey) return selection
  const finished = new Set(
    operation.items
      .filter((item) => item.status === 'succeeded' || item.status === 'undone')
      .map((item) => createBulkItemIdentity(item.teamId, item.workItemId)),
  )
  const items = selection.items.filter((item) => !finished.has(createBulkItemIdentity(item.teamId, item.workItemId)))
  return items.length === selection.items.length ? selection : { scopeKey: selection.scopeKey, items }
}
