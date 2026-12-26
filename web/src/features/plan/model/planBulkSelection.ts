import type { BulkOperation } from '@mukuroji/contracts'
import { createBulkItemIdentity, type BulkOperationSelection } from '../../../bulk-operations/model/bulkOperation'

/** Lines the plan holds for a bulk change, tied to the visit of the scope they were selected in. */
export type PlanBulkSelection = {
  /** Counts scope changes, so a return to an earlier scope is a new visit. */
  scopeVisit: number
  /** Selected lines, including ones a filter or reload currently hides. */
  items: readonly BulkOperationSelection[]
}

/**
 * Drops from the held selection the lines a finished bulk operation changed or put back.
 *
 * Lines that succeeded or were undone leave the selection whether they are shown or not, so a
 * retry or undo of a hidden line does not leave it selected. A completion from another visit than
 * the one the selection was made in leaves the selection as it is, even when the user has since
 * come back to the same scope. The operation reports every line it has handled so far, so a line
 * that already had its status in the previous report of the same operation is not released again:
 * a retry of the failed lines leaves a succeeded line the user has selected since as it is.
 *
 * @param selection - Selection the plan holds now.
 * @param operationScopeVisit - Scope visit the operation was started in.
 * @param operation - Operation that finished.
 * @param previous - Previous report of the same operation, if any.
 * @returns The selection without the finished lines, or the same object when nothing changes.
 */
export function releaseFinishedPlanBulkSelection(
  selection: PlanBulkSelection,
  operationScopeVisit: number,
  operation: BulkOperation,
  previous?: BulkOperation,
): PlanBulkSelection {
  if (selection.scopeVisit !== operationScopeVisit) return selection
  const previousStatuses = new Map(
    (previous?.items ?? []).map((item) => [createBulkItemIdentity(item.teamId, item.workItemId), item.status]),
  )
  const finished = new Set(
    operation.items
      .filter((item) => item.status === 'succeeded' || item.status === 'undone')
      .filter((item) => previousStatuses.get(createBulkItemIdentity(item.teamId, item.workItemId)) !== item.status)
      .map((item) => createBulkItemIdentity(item.teamId, item.workItemId)),
  )
  const items = selection.items.filter((item) => !finished.has(createBulkItemIdentity(item.teamId, item.workItemId)))
  return items.length === selection.items.length ? selection : { scopeVisit: selection.scopeVisit, items }
}
