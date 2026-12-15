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
 * Builds the save of a Work Item's own limit from the typed USD amount.
 *
 * @param text - USD amount as typed: positive, with at most two decimals.
 * @param expectedRevision - Revision the editor was started from.
 * @returns Request body, or undefined when the amount is blank or not valid.
 */
export function createWorkItemAgentCostLimitRequest(
  text: string,
  expectedRevision: number,
): UpdateWorkItemAgentCostLimitRequest | undefined {
  const input = readWorkItemCostLimitInput(text)
  if (!input.valid || input.microUsd === undefined) return undefined
  return { expectedRevision, limitMicroUsd: input.microUsd }
}
