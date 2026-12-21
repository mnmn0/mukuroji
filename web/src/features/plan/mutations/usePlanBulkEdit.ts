import { DEFAULT_WORK_ITEM_PARENT_COMPLETION_POLICY, type BulkOperation, type BulkOperationPreview, type BulkOperationRequest, type WorkItemConfiguration } from '@mukuroji/contracts'
import { useMemo, useState } from 'react'
import { BulkOperationNotSentError } from '../../../bulk-operations/api/errors'
import {
  createBulkOperationHandlers,
  type BulkOperationHandlers,
  type BulkOperationTarget,
} from '../../../bulk-operations/mutations/createBulkOperationHandlers'
import { createMutationRequestRunner, type MutationRequestRunner } from '../../../shared/api/mutationHeaders'
import type { MessageKey } from '../../../shared/i18n/i18n'
import { confirmParentCompletion, confirmParentCompletionInBrowser } from '../../../issues/mutations/confirmParentCompletion'
import { getWorkItemConfiguration } from '../../../work-items/api/configuration'
import { getWorkItemOpenChildCount } from '../../../work-items/api/hierarchy'
import { resolveWorkflowStatusDefinition, resolveWorkItemTypeWorkflowStatuses } from '../../../work-items/model/workItemDisplay'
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
  /**
   * Key of the scope alone, from `createPlanScopeKey`. A request already sent may be sent again
   * from any view of the scope it was sent in, so a filter changed since, by the person or by a
   * shared view's update, does not keep them from the stored result.
   */
  scopeKey: string
  /** Reads the plan again after a change; settles once it is read. */
  refresh: () => Promise<void>
  /** Translation function for the current locale. */
  t: (key: MessageKey) => string
  /** How a status change asks before completing parents with open children; defaults to the browser and the Work Item API. */
  parentCompletion?: PlanParentCompletion
}

/** How the plan asks before a bulk status change completes parents that still have open children. */
export type PlanParentCompletion = {
  /**
   * Asks whether to complete them anyway.
   *
   * @param openChildCount - Open children in all, or `null` when any could not be counted.
   * @returns Whether to go ahead.
   */
  confirm: (openChildCount: number | null) => boolean
  /**
   * Reads a Team's Work Item configuration, for its statuses and parent completion policy.
   *
   * @param teamId - Team to read.
   * @returns The Team's configuration.
   */
  loadConfiguration: (teamId: string) => Promise<WorkItemConfiguration>
  /** Counts a Work Item's open children; defaults to the Team Work Item API. */
  countOpenChildren?: (teamId: string, workItemId: string, accessToken: string) => Promise<number>
}

/**
 * Views each bulk request was previewed and sent in, kept across reloads of the lines. A request
 * is named by its operation token and body, which the server keeps the same for the same change.
 */
export type PlanBulkRequestViews = {
  /** View each request was last previewed in. */
  previewed: Map<string, string>
  /** Scopes each request was sent in. */
  sent: Map<string, Set<string>>
  /** Operation each request was answered with, so a resume is let through only for its own request. */
  operations: Map<string, string>
  /**
   * Open children of each target that the person accepted, or that needed no question, when the
   * request was last let through; `null` when a target could not be counted. Sending the request
   * again asks only when a target now has more open children than was accepted.
   */
  accepted: Map<string, Map<string, number | null>>
}

/**
 * Creates empty {@link PlanBulkRequestViews}.
 *
 * @returns Records with no request in them.
 */
export function createPlanBulkRequestViews(): PlanBulkRequestViews {
  return { accepted: new Map(), operations: new Map(), previewed: new Map(), sent: new Map() }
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
  { accessToken, guardEnterpriseSession, parentCompletion, rows, scopeKey, viewKey, refresh, t }: PlanBulkEditOptions,
  runner: MutationRequestRunner,
  views: PlanBulkRequestViews = createPlanBulkRequestViews(),
): PlanBulkHandlers {
  const shown = new Set(rows.map((row) => `${row.workItem.teamId}\u0000${row.workItem.id}`))
  // Key of the request being applied, so its accepted counts can be read and kept.
  let applying: string | undefined

  /**
   * Refuses a new request for a Work Item that is no longer on the plan.
   *
   * @param items - Targets of the request.
   */
  const requireShown = (items: readonly BulkOperationTarget[]) => {
    if (items.every((item) => shown.has(`${item.teamId}\u0000${item.workItemId}`))) return
    throw new BulkOperationNotSentError(t('taskViews.action.unavailable'))
  }

  /**
   * Asks, as the Team's list does, before a status change completes parents with open children.
   * A request sent again asks only when a target has more open children than the person accepted
   * when it was let through before: the first send may already be saved, and a question about a
   * change they already accepted would only keep them from its stored result.
   *
   * @param request - Request about to be sent.
   * @returns Whether to send it.
   */
  const confirmApply = async (request: BulkOperationRequest): Promise<boolean> => {
    const workflowStatusId = request.action.type === 'edit' ? request.action.patch.workflowStatusId : undefined
    if (!accessToken || typeof workflowStatusId !== 'string') return true
    const asked: PlanParentCompletion = parentCompletion ?? {
      confirm: (openChildCount: number | null) => confirmParentCompletionInBrowser(t, openChildCount),
      loadConfiguration: async (teamId: string) =>
        (await getWorkItemConfiguration(accessToken, { kind: 'team', teamId })).configuration,
    }
    const workItems = request.items.flatMap((item) => {
      const row = rows.find((candidate) => candidate.workItem.teamId === item.teamId && candidate.workItem.id === item.workItemId)
      return row ? [row.workItem] : []
    })
    // A request sent again may target lines a changed filter now hides, whose status the plan no
    // longer knows; their open children are still counted under the Team's policy, so a parent
    // that left the plan is never completed without the question.
    const hiddenItems = request.items.filter((item) => !workItems.some((workItem) =>
      workItem.teamId === item.teamId && workItem.id === item.workItemId))
    const configurations = new Map<string, Promise<WorkItemConfiguration | undefined>>()
    /**
     * Reads a Team's configuration once per request; a read that fails leaves it unknown.
     *
     * @param teamId - Team to read.
     * @returns The configuration, or `undefined` when it could not be read.
     */
    const readConfiguration = (teamId: string) => {
      const known = configurations.get(teamId)
      if (known) return known
      const pending = asked.loadConfiguration(teamId).catch(() => undefined)
      configurations.set(teamId, pending)
      return pending
    }
    const targets = await Promise.all(workItems.map(async (workItem) => {
      const configuration = await readConfiguration(workItem.teamId)
      return {
        configuration,
        workItem,
        // An unread configuration cannot tell whether the status completes the Work Item, so it is
        // treated as completing it, and the policy as the default.
        nextStatusCategory: configuration
          ? resolveWorkflowStatusDefinition({ ...workItem, workflowStatusId }, configuration)?.category
          : 'completed' as const,
      }
    }))
    const counts = await Promise.all(targets.map(async (target): Promise<[string, number | null | undefined]> => {
      let counted: number | null | undefined
      await confirmParentCompletion({
        accessToken,
        configuration: target.configuration,
        confirm: (openChildCount) => {
          counted = openChildCount
          return true
        },
        nextStatusCategory: target.nextStatusCategory,
        workItem: target.workItem,
        ...(asked.countOpenChildren ? { countOpenChildren: asked.countOpenChildren } : {}),
      })
      return [`${target.workItem.teamId}\u0000${target.workItem.id}`, counted]
    }))
    const countOpen = asked.countOpenChildren ?? getWorkItemOpenChildCount
    const hiddenCounts = await Promise.all(hiddenItems.map(async (item): Promise<[string, number | null | undefined]> => {
      const key = `${item.teamId}\u0000${item.workItemId}`
      const configuration = await readConfiguration(item.teamId)
      const policy = configuration?.parentCompletionPolicy ?? DEFAULT_WORK_ITEM_PARENT_COMPLETION_POLICY
      if (policy !== 'warn') return [key, undefined]
      // The hidden line's type is unknown, so the status counts as completing unless every
      // workflow that has it says otherwise.
      const matching = configuration
        ? resolveWorkItemTypeWorkflowStatuses(configuration).filter((entry) => entry.status.id === workflowStatusId)
        : []
      if (matching.length > 0 && matching.every((entry) => entry.status.category !== 'completed')) return [key, undefined]
      try {
        const count = await countOpen(item.teamId, item.workItemId, accessToken)
        return [key, count === 0 ? undefined : count]
      } catch {
        return [key, null]
      }
    }))
    const requestKey = applying
    const accepted = requestKey === undefined ? undefined : views.accepted.get(requestKey)
    const all = [...counts, ...hiddenCounts]
    const open = all.flatMap(([, count]) => count === undefined ? [] : [count])
    // A target asks again only with more open children than accepted, or with an unknown count
    // where a known one was accepted.
    const asks = accepted
      ? all.some(([key, count]) => {
        if (count === undefined) return false
        const before = accepted.get(key)
        if (count === null) return before !== null
        return before !== null && count > (before ?? 0)
      })
      : open.length > 0
    if (asks && !asked.confirm(open.reduce<number | null>((sum, count) => sum === null || count === null ? null : sum + count, 0))) {
      return false
    }
    // The counts are kept only when the person was asked, or when the request is let through for
    // the first time; a resend that did not ask keeps what was accepted, so counts that fell or
    // could not be read this time do not lower it.
    if (requestKey !== undefined && (asks || !accepted)) {
      views.accepted.set(requestKey, new Map(all.map(([key, count]) => [key, count === undefined ? 0 : count])))
    }
    return true
  }

  const handlers = createBulkOperationHandlers({
    accessToken,
    confirmApply,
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
      // changed may have left the plan since: from any view of a scope it was sent in, it may be
      // sent again to return the stored operation. Sending it again carries out the change the
      // person already reviewed and sent, and the server refuses lines changed since by revision,
      // so a filter changed since, theirs or a shared view's, does not block it. A first send must
      // come from the view it was last previewed in, with every line shown there; a send from any
      // other view could change lines or make a move that the view shown now does not offer.
      // A resume skips these checks only when the operation answered this very request.
      // A send refused before it left, such as a declined confirmation, takes back the scope it
      // added, so a first send stays held to the view it was previewed in.
      const requestKey = createRequestKey(preview.operationToken, request)
      let sentBefore: ReadonlySet<string> | undefined
      let addedScope = false
      if (!resumedOperation || views.operations.get(requestKey) !== resumedOperation.id) {
        sentBefore = views.sent.get(requestKey)
        if (!sentBefore?.has(scopeKey)) {
          if (views.previewed.get(requestKey) !== viewKey) {
            throw new BulkOperationNotSentError(t('plan.bulk.otherView'))
          }
          requireShown(request.items)
          views.sent.set(requestKey, new Set([...(sentBefore ?? []), scopeKey]))
          addedScope = true
        }
      }
      let operation: BulkOperation
      applying = requestKey
      try {
        operation = await handlers.apply(request, preview)
      } catch (error) {
        if (addedScope && error instanceof BulkOperationNotSentError) {
          if (sentBefore) views.sent.set(requestKey, new Set(sentBefore))
          else views.sent.delete(requestKey)
        }
        throw error
      } finally {
        applying = undefined
      }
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
  const { accessToken, guardEnterpriseSession, rows, scopeKey, viewKey, refresh, t } = options
  return useMemo(
    () => createPlanBulkHandlers({ accessToken, guardEnterpriseSession, rows, scopeKey, viewKey, refresh, t }, runner, views),
    [accessToken, guardEnterpriseSession, refresh, rows, runner, scopeKey, viewKey, views, t],
  )
}
