import type { UpdateWorkItemAgentCostLimitRequest, WorkItemAgentCostLimitResponse } from '@mukuroji/contracts'
import { readWorkItemCostLimitInput } from './workItemCostLimitInput'

/** Spent cost against the limit that applies, for a caller who may see the Work Item's cost. */
export type WorkItemAgentCostLimitAmountsView = {
  /** Estimated cost of the Work Item's runs so far, in micro USD. */
  spentMicroUsd: number
  /** Whether the server read only part of the usage, so the Work Item spent at least {@link spentMicroUsd}. */
  spentIsLowerBound: boolean
  /** Limit that applies now, in micro USD. */
  limitMicroUsd: number
  /** Whose limit applies: the Team's, or the one a manager set for this Work Item alone. */
  source: 'team' | 'work-item'
  /** The Team's limit, shown beside a Work Item's own limit. */
  teamLimitMicroUsd?: number
}

/** What the Work Item page shows about its AI cost limit. */
export type WorkItemAgentCostLimitDisplay =
  | {
      /** Nothing to show: no limit stops agents and the caller cannot change one. */
      kind: 'hidden'
    }
  | {
      /** The Team sets no limit, so none applies; shown to a manager with where to set one. */
      kind: 'no-team-limit'
      /** The Work Item's own limit, which applies only once the Team sets a limit. */
      ownLimitMicroUsd?: number
    }
  | {
      /** A limit applies to the Work Item. */
      kind: 'limit'
      /** Whether agents are stopped on the Work Item because its cost reached the limit. */
      limited: boolean
      /** Spent cost and limit; absent for callers who may not see amounts. */
      amounts?: WorkItemAgentCostLimitAmountsView
      /** Whether the caller may set the Work Item's own limit. */
      canManage: boolean
      /** The Work Item's own limit, when a manager set one. */
      ownLimitMicroUsd?: number
    }

/**
 * Decides what the Work Item page shows about its AI cost limit. Viewers see only that agents are
 * stopped; amounts and the editor appear only when the server grants them.
 *
 * @param state - The Work Item's AI cost limit as the server returned it.
 * @returns Display state.
 */
export function readWorkItemAgentCostLimitDisplay(state: WorkItemAgentCostLimitResponse): WorkItemAgentCostLimitDisplay {
  const ownLimitMicroUsd = state.amounts?.workItemLimitMicroUsd
  const own = ownLimitMicroUsd === undefined ? {} : { ownLimitMicroUsd }
  if (!state.hasLimit) return state.canManage ? { kind: 'no-team-limit', ...own } : { kind: 'hidden' }
  const spentMicroUsd = state.amounts?.spentMicroUsd
  const limitMicroUsd = state.amounts?.effectiveLimitMicroUsd
  const teamLimitMicroUsd = state.amounts?.teamLimitMicroUsd
  const amounts: WorkItemAgentCostLimitAmountsView | undefined = spentMicroUsd === undefined || limitMicroUsd === undefined
    ? undefined
    : {
        spentMicroUsd,
        spentIsLowerBound: state.amounts?.spentIsLowerBound === true,
        limitMicroUsd,
        source: ownLimitMicroUsd === undefined ? 'team' : 'work-item',
        ...(teamLimitMicroUsd === undefined ? {} : { teamLimitMicroUsd }),
      }
  if (!state.limited && !state.canManage && amounts === undefined) return { kind: 'hidden' }
  return {
    kind: 'limit',
    limited: state.limited,
    canManage: state.canManage,
    ...(amounts === undefined ? {} : { amounts }),
    ...own,
  }
}

/**
 * What an edit of a Work Item's own limit was started from. A save sends both back, so it is refused
 * when someone changed the limit since, or when the ID now belongs to another Work Item.
 */
export type WorkItemAgentCostLimitEditBase = Pick<WorkItemAgentCostLimitResponse, 'revision' | 'workItemGeneration'>

/**
 * Builds the save of a Work Item's own limit from the typed USD amount.
 *
 * @param text - USD amount as typed: positive, with at most two decimals.
 * @param base - Limit revision and Work Item creation the edit was started from.
 * @returns Request body, or undefined when the amount is blank or not valid.
 */
export function createWorkItemAgentCostLimitRequest(
  text: string,
  base: WorkItemAgentCostLimitEditBase,
): UpdateWorkItemAgentCostLimitRequest | undefined {
  const input = readWorkItemCostLimitInput(text)
  if (!input.valid || input.microUsd === undefined) return undefined
  return createWorkItemAgentCostLimitChange(input.microUsd, base)
}

/**
 * Builds the save of a Work Item's own limit, or of its removal.
 *
 * @param limitMicroUsd - The limit in micro USD, or `null` to follow the Team limit again.
 * @param base - Limit revision and Work Item creation the edit was started from.
 * @returns Request body.
 */
export function createWorkItemAgentCostLimitChange(
  limitMicroUsd: number | null,
  base: WorkItemAgentCostLimitEditBase,
): UpdateWorkItemAgentCostLimitRequest {
  return { expectedRevision: base.revision, expectedWorkItemGeneration: base.workItemGeneration, limitMicroUsd }
}

/** Which save the manager can still confirm by sending it again: one that set a limit, or its removal. */
export type WorkItemAgentCostLimitConfirmation = 'limit' | 'removal'

/**
 * Tells whether a save whose answer was lost asks for what the Work Item already shows. The value shown
 * does not tell whether that save committed it or someone else saved the same amount, so the manager
 * stays able to send the same request, which the server answers from the original save (ADR 0149).
 *
 * @param unconfirmed - The latest save, while its outcome is unknown.
 * @param request - The save the typed amount asks for, if it is valid.
 * @param ownLimitMicroUsd - The Work Item's own limit as read last, if any.
 * @returns What sending the save again confirms, or undefined when there is nothing to confirm.
 */
export function readWorkItemAgentCostLimitConfirmation(
  unconfirmed: UpdateWorkItemAgentCostLimitRequest | undefined,
  request: UpdateWorkItemAgentCostLimitRequest | undefined,
  ownLimitMicroUsd: number | undefined,
): WorkItemAgentCostLimitConfirmation | undefined {
  if (unconfirmed === undefined || (unconfirmed.limitMicroUsd ?? undefined) !== ownLimitMicroUsd) return undefined
  if (unconfirmed.limitMicroUsd === null) return 'removal'
  // Another amount, or the same one typed from another state, is a new save with its own Idempotency-Key.
  return request !== undefined && JSON.stringify(request) === JSON.stringify(unconfirmed) ? 'limit' : undefined
}

/**
 * Tells whether the limit was saved again after a committed save. Each save raises the revision by one,
 * and the server answers a save it already committed with the current state (ADR 0149), so any other
 * revision than the one the save made belongs to a later save, whose limit is the one in effect.
 *
 * @param request - The save, or removal, that committed.
 * @param answer - State of the Work Item that the server answered the save with.
 * @returns Whether the state in the answer comes from a later save.
 */
export function isWorkItemAgentCostLimitChangedSinceSave(
  request: UpdateWorkItemAgentCostLimitRequest,
  answer: Pick<WorkItemAgentCostLimitResponse, 'revision'>,
): boolean {
  return answer.revision !== request.expectedRevision + 1
}

/**
 * Builds the removal that the reset action sends. A removal whose answer was lost is sent as it was only
 * while the Work Item shows no limit of its own, so the answer tells whether that save committed. Once a
 * limit is shown again, sending the lost removal would replay it and report success while that limit
 * stays, so the new removal starts from the state shown, even while an older edit is still typed.
 *
 * @param unconfirmed - The latest save, while its outcome is unknown.
 * @param confirms - What sending that save again confirms, if anything.
 * @param base - Limit revision and Work Item creation the typed edit started from, or the state shown.
 * @param shown - Limit revision and Work Item creation of the state shown.
 * @returns Request body of the removal.
 */
export function createWorkItemAgentCostLimitRemoval(
  unconfirmed: UpdateWorkItemAgentCostLimitRequest | undefined,
  confirms: WorkItemAgentCostLimitConfirmation | undefined,
  base: WorkItemAgentCostLimitEditBase,
  shown: WorkItemAgentCostLimitEditBase,
): UpdateWorkItemAgentCostLimitRequest {
  if (unconfirmed?.limitMicroUsd !== null) return createWorkItemAgentCostLimitChange(null, base)
  return confirms === 'removal' ? unconfirmed : createWorkItemAgentCostLimitChange(null, shown)
}
