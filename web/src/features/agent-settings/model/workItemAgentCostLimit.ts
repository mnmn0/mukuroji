import type {
  UpdateWorkItemAgentCostLimitRequest,
  WorkItemAgentCostLimitGeneration,
  WorkItemAgentCostLimitResponse,
} from '@mukuroji/contracts'
import { formatWorkItemCostLimitInput, readWorkItemCostLimitInput } from './workItemCostLimitInput'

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
 * Tells whether the limit was read for one creation of a Work Item, such as the one whose detail is on
 * display or the one an edit was started on. Each is read separately, so the limit may already be that of
 * another Work Item created under the same ID. Both halves must match, as the server compares them
 * (ADR 0149).
 *
 * @param generation - Creation time and key of the Work Item.
 * @param state - The AI cost limit as the server returned it.
 * @returns Whether both belong to the same creation of the Work Item.
 */
export function isWorkItemAgentCostLimitOfGeneration(
  generation: WorkItemAgentCostLimitGeneration,
  { workItemGeneration }: Pick<WorkItemAgentCostLimitResponse, 'workItemGeneration'>,
): boolean {
  return generation.createdAt === workItemGeneration.createdAt && generation.key === workItemGeneration.key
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

/** The amount a manager typed, with what the edit started from. */
export type WorkItemAgentCostLimitDraft = {
  /**
   * Limit revision and Work Item creation the edit started from. They are kept through the periodic
   * reads, so the save is refused when either changed while the manager was typing.
   */
  base: WorkItemAgentCostLimitEditBase
  /** USD amount as typed. */
  value: string
}

/** What the editor of a Work Item's own limit holds. */
export type WorkItemAgentCostLimitEdit = {
  /** USD amount in the input: the typed one, or the Work Item's own limit. */
  value: string
  /** What a save sends back; undefined before the first read. */
  base?: WorkItemAgentCostLimitEditBase
  /** Save of the amount, or undefined when it is blank or not valid. */
  request?: UpdateWorkItemAgentCostLimitRequest
  /** Whether the amount is valid and differs from the Work Item's own limit. */
  canSave: boolean
  /** Whether the typed amount was dropped because the Work Item it was typed for was created again. */
  draftDiscarded: boolean
}

/**
 * Decides what the editor holds. An amount typed for a Work Item that was deleted and created again under
 * the same ID is dropped, since a save from its base is always refused; the next edit starts from the
 * limit of the Work Item there is now. A save in flight, a removal too, keeps the amount shown when it
 * started until it is reported, so a read that lands meanwhile never shows another Work Item's limit there.
 *
 * @param draft - The amount typed, if any.
 * @param state - The AI cost limit as last read, if it was.
 * @param heldValue - Amount shown when the save in flight started, or undefined when none is in flight.
 * @returns What the editor holds.
 */
export function readWorkItemAgentCostLimitEdit(
  draft: WorkItemAgentCostLimitDraft | undefined,
  state: WorkItemAgentCostLimitResponse | undefined,
  heldValue: string | undefined,
): WorkItemAgentCostLimitEdit {
  const draftDiscarded = draft !== undefined && state !== undefined && heldValue === undefined
    && !isWorkItemAgentCostLimitOfGeneration(draft.base.workItemGeneration, state)
  const kept = draftDiscarded ? undefined : draft
  const ownLimitMicroUsd = state?.amounts?.workItemLimitMicroUsd
  const value = heldValue ?? kept?.value ?? (ownLimitMicroUsd === undefined ? '' : formatWorkItemCostLimitInput(ownLimitMicroUsd))
  const base = kept?.base ?? state
  const request = base && createWorkItemAgentCostLimitRequest(value, base)
  return { value, base, request, canSave: request !== undefined && request.limitMicroUsd !== ownLimitMicroUsd, draftDiscarded }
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
