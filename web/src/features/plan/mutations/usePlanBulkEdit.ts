import type { BulkOperation, BulkOperationPreview, BulkOperationRequest } from '@mukuroji/contracts'
import { useMemo, useState } from 'react'
import { BulkOperationNotSentError } from '../../../bulk-operations/api/errors'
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
  /**
   * Key of what the lines show: the scope from `createPlanScopeKey` and every filter that hides
   * lines, so two keys are equal only when the same lines would be shown.
   */
  viewKey: string
  /** Reads the plan again after a change; settles once it is read. */
  refresh: () => Promise<void>
  /** Translation function for the current locale. */
  t: (key: MessageKey) => string
}

/**
 * Views each bulk request was previewed and sent in, kept across reloads of the lines. A request
 * is named by its operation token and body, which the server keeps the same for the same change.
 */
export type PlanBulkRequestViews = {
  /** View each request was last previewed in. */
  previewed: Map<string, string>
  /** Views each request was sent from. */
  sent: Map<string, Set<string>>
  /** Operation each request was answered with, so a resume is let through only for its own request. */
  operations: Map<string, string>
}

/**
 * Creates empty {@link PlanBulkRequestViews}.
 *
 * @returns Records with no request in them.
 */
export function createPlanBulkRequestViews(): PlanBulkRequestViews {
  return { operations: new Map(), previewed: new Map(), sent: new Map() }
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
 * @param views - Views each request was previewed and sent in, kept across reloads of the lines.
 * @returns Preview, apply, retry, and undo handlers for the bulk toolbar.
 */
export function createPlanBulkHandlers(
  { accessToken, guardEnterpriseSession, rows, viewKey, refresh, t }: PlanBulkEditOptions,
  runner: MutationRequestRunner,
  views: PlanBulkRequestViews = createPlanBulkRequestViews(),
): PlanBulkHandlers {
  const shown = new Set(rows.map((row) => `${row.workItem.teamId}\u0000${row.workItem.id}`))

  /**
   * Refuses a new request for a Work Item that is no longer on the plan.
   *
   * @param items - Targets of the request.
   */
  const requireShown = (items: readonly BulkOperationTarget[]) => {
    if (items.every((item) => shown.has(`${item.teamId}\u0000${item.workItemId}`))) return
    throw new BulkOperationNotSentError(t('taskViews.action.unavailable'))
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
      // changed may have left the plan since: from a view it was sent from, it may be sent again to
      // return the stored operation. A first send must come from the view it was last previewed in,
      // with every line shown there; a send from any other view could, if the first one never
      // arrived, change lines or make a move that the view shown now does not offer.
      // A resume skips these checks only when the operation answered this very request.
      const requestKey = createRequestKey(preview.operationToken, request)
      if (!resumedOperation || views.operations.get(requestKey) !== resumedOperation.id) {
        const sentFrom = views.sent.get(requestKey)
        if (!sentFrom?.has(viewKey)) {
          if (views.previewed.get(requestKey) !== viewKey) {
            throw new BulkOperationNotSentError(t('plan.bulk.otherView'))
          }
          requireShown(request.items)
          views.sent.set(requestKey, new Set([...(sentFrom ?? []), viewKey]))
        }
      }
      const operation = await handlers.apply(request, preview)
      views.operations.set(requestKey, operation.id)
      return operation
    },
    preview: async (request) => {
      requireShown(request.items)
      const preview = await handlers.preview(request)
      views.previewed.set(createRequestKey(preview.operationToken, request), viewKey)
      return preview
    },
  }
}

/**
 * Names one bulk request by the server's operation token and the request body.
 *
 * @param operationToken - Token the server gave the request's preview.
 * @param request - Request body.
 * @returns Key of the request.
 */
function createRequestKey(operationToken: string, request: BulkOperationRequest): string {
  return `${operationToken}\u0000${JSON.stringify(request)}`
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
  const [views] = useState(createPlanBulkRequestViews)
  const { accessToken, guardEnterpriseSession, rows, viewKey, refresh, t } = options
  return useMemo(
    () => createPlanBulkHandlers({ accessToken, guardEnterpriseSession, rows, viewKey, refresh, t }, runner, views),
    [accessToken, guardEnterpriseSession, refresh, rows, runner, viewKey, views, t],
  )
}
