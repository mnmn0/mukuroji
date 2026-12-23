import type {
  UpdateWorkItemAgentCostLimitRequest,
  WorkItemAgentCostLimitGeneration,
  WorkItemAgentCostLimitResponse,
} from '@mukuroji/contracts'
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
 * Tells whether the limit was read for the Work Item whose detail is on display. The two are read
 * separately, so the limit may already be that of another Work Item created under the same ID. Both
 * halves must match, as the server compares them (ADR 0149).
 *
 * @param displayed - Creation time and key of the Work Item on display.
 * @param state - The AI cost limit as the server returned it.
 * @returns Whether both belong to the same creation of the Work Item.
 */
export function isWorkItemAgentCostLimitOfDisplayed(
  displayed: WorkItemAgentCostLimitGeneration,
  { workItemGeneration }: Pick<WorkItemAgentCostLimitResponse, 'workItemGeneration'>,
): boolean {
  return displayed.createdAt === workItemGeneration.createdAt && displayed.key === workItemGeneration.key
}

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
