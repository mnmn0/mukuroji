import type { BulkOperation, BulkOperationPreview, BulkOperationRequest } from '@mukuroji/contracts'
import { useMemo, useState } from 'react'
import { TeamIssuesApiError } from '../../../issues/api/errors'
import {
  createBulkOperationHandlers,
  type BulkOperationHandlers,
  type BulkOperationTarget,
} from '../../../bulk-operations/mutations/createBulkOperationHandlers'
import { createMutationRequestRunner, type MutationRequestRunner } from '../../../shared/api/mutationHeaders'
import type { MessageKey } from '../../../shared/i18n/i18n'
import type { PlanRow } from '../model/planRows'

/** Options of {@link usePlanBulkEdit}. */
export type PlanBulkEditOptions = {
  /** Bearer token of the current session; without it no change is sent. */
  accessToken: string | undefined
  /** Applies the enterprise-session policy to one request. */
  guardEnterpriseSession: <Result>(request: Promise<Result>) => Promise<Result>
  /** Plan lines shown now; a bulk change may only target these. */
  rows: readonly PlanRow[]
  /** Key of the scope the lines were read for, from `createPlanScopeKey`. */
  scopeKey: string
  /** Reads the plan again after a change; settles once it is read. */
  refresh: () => Promise<void>
  /** Translation function for the current locale. */
  t: (key: MessageKey) => string
}

/** Bulk handlers of the plan; an apply that resumes an existing operation passes that operation. */
export type PlanBulkHandlers = Omit<BulkOperationHandlers, 'apply'> & {
  /**
   * Applies a previewed request, or resumes the operation it started.
   *
   * @param request - Request to apply.
   * @param preview - Server preview of the request.
   * @param resumedOperation - Operation being resumed, when the apply continues one.
   * @returns The operation the server recorded.
   */
  apply: (request: BulkOperationRequest, preview: BulkOperationPreview, resumedOperation?: BulkOperation) => Promise<BulkOperation>
}

/**
 * Creates the plan's bulk handlers. Only a new preview or apply is held to the lines shown:
 * resuming, retrying, or undoing an operation must work after its own change took its Work Items
 * off the plan, and the server authorizes every request.
 *
 * @param options - Session, session policy, lines shown, and how to read the plan again.
 * @param runner - Runner that keeps one idempotency key per repeated request.
 * @param sentApplies - Applies already sent from this plan, kept across reloads of the lines.
 * @returns Preview, apply, retry, and undo handlers for the bulk toolbar.
 */
export function createPlanBulkHandlers(
  { accessToken, guardEnterpriseSession, rows, scopeKey, refresh, t }: PlanBulkEditOptions,
  runner: MutationRequestRunner,
  sentApplies: Set<string> = new Set(),
): PlanBulkHandlers {
  const shown = new Set(rows.map((row) => `${row.workItem.teamId}\u0000${row.workItem.id}`))

  /**
   * Refuses a new request for a Work Item that is no longer on the plan.
   *
   * @param items - Targets of the request.
   */
  const requireShown = (items: readonly BulkOperationTarget[]) => {
    if (items.every((item) => shown.has(`${item.teamId}\u0000${item.workItemId}`))) return
    throw new TeamIssuesApiError(403, t('taskViews.action.unavailable'), 'TeamTaskActionAccessDenied')
  }

  const handlers = createBulkOperationHandlers({
    accessToken,
    guardRequest: guardEnterpriseSession,
    mutationRequestRunner: runner,
    requireWriteScopes: () => undefined,
    revalidate: refresh,
    t,
  })
  return {
    ...handlers,
    apply: async (request, preview, resumedOperation) => {
      // A request sent before may have been saved even if its answer was lost, and the lines it
      // moved may have left the plan since. Sending it again from the scope it was first sent in
      // returns the stored operation; in another scope it is held to that scope's lines, so a
      // first send that never arrived cannot write lines outside the scope shown now.
      const sentKey = `${scopeKey}\u0000${preview.operationToken}\u0000${JSON.stringify(request)}`
      if (!resumedOperation && !sentApplies.has(sentKey)) requireShown(request.items)
      sentApplies.add(sentKey)
      return handlers.apply(request, preview)
    },
    preview: async (request) => {
      requireShown(request.items)
      return handlers.preview(request)
    },
  }
}

/**
 * Changes the selected plan lines together through the bulk operation API: the server previews
 * the change, and the same request is applied against the revisions the viewer saw. The plan is
 * read again after each apply, retry, or undo.
 *
 * @param options - Session, session policy, lines shown, and how to read the plan again.
 * @returns Preview, apply, retry, and undo handlers for the bulk toolbar.
 */
export function usePlanBulkEdit(options: PlanBulkEditOptions): PlanBulkHandlers {
  const [runner] = useState(() => createMutationRequestRunner())
  const [sentApplies] = useState(() => new Set<string>())
  const { accessToken, guardEnterpriseSession, rows, scopeKey, refresh, t } = options
  return useMemo(
    () => createPlanBulkHandlers({ accessToken, guardEnterpriseSession, rows, scopeKey, refresh, t }, runner, sentApplies),
    [accessToken, guardEnterpriseSession, refresh, rows, runner, scopeKey, sentApplies, t],
  )
}
