import {
  isWorkItemCostLimitMicroUsd,
  type UpdateWorkItemAgentCostLimitRequest,
  type UpdateWorkItemAgentCostLimitResponse,
  type WorkItemAgentCostLimitAmounts,
  type WorkItemAgentCostLimitGeneration,
  type WorkItemAgentCostLimitReplacedSaveResponse,
  type WorkItemAgentCostLimitResponse,
} from '@mukuroji/contracts'
import { resolveApiBaseUrl } from '../../../shared/api/apiBaseUrl'
import { isNonnegativeSafeInteger, isRecord } from '../../../shared/api/jsonValidation'
import { createMutationHeaders, type MutationRequestContext } from '../../../shared/api/mutationHeaders'
import { requestJson } from './agentSettings'
import { AgentSettingsApiError } from './errors'

const apiBaseUrl = resolveApiBaseUrl()

/**
 * Reads whether agents are stopped on one Work Item by its AI cost limit, and what the caller may do.
 *
 * @param accessToken - Session access token.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @param signal - Signal that aborts the request, response body included. Without one the read has no time limit.
 * @returns Validated state; amounts are present only for callers who may see the Work Item's cost.
 */
export async function getWorkItemAgentCostLimit(
  accessToken: string,
  teamId: string,
  workItemId: string,
  signal?: AbortSignal,
): Promise<WorkItemAgentCostLimitResponse> {
  const data = await requestJson(createWorkItemAgentCostLimitPath(teamId, workItemId), accessToken, { signal })
  return requireWorkItemAgentCostLimit(data, workItemId)
}

/**
 * Sets one Work Item's own AI cost limit, or removes it so the Team limit applies again. The save is
 * rejected with `409` when `expectedRevision` is no longer the saved revision, when the Work Item was
 * deleted and created again under the same ID since it was read, or when a limit is set while the Team
 * sets none.
 *
 * @param accessToken - Session access token of a manager of the Work Item.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @param input - Limit fenced by the revision and the Work Item creation it was read with, or `null` to follow the Team limit.
 * @param mutationContext - Idempotency and correlation identifiers shared by retries of this save.
 * @param signal - Signal that aborts the request, response body included. Without one the save has no time limit.
 * @returns The Work Item's state after the save, or only what the save committed when its Work Item was
 * deleted since.
 */
export async function updateWorkItemAgentCostLimit(
  accessToken: string,
  teamId: string,
  workItemId: string,
  input: UpdateWorkItemAgentCostLimitRequest,
  mutationContext: MutationRequestContext,
  signal?: AbortSignal,
): Promise<UpdateWorkItemAgentCostLimitResponse> {
  const data = await requestJson(createWorkItemAgentCostLimitPath(teamId, workItemId), accessToken, {
    body: JSON.stringify(input),
    headers: {
      'Content-Type': 'application/json',
      ...createMutationHeaders(mutationContext),
    },
    method: 'PUT',
    signal,
  })
  // An answer that carries the field, in whatever shape, is never read as the Work Item's current state.
  if (!isRecord(data) || data.workItemReplaced === undefined) return requireWorkItemAgentCostLimit(data, workItemId)
  const replaced = readWorkItemAgentCostLimitReplacedSave(data)
  if (!replaced || replaced.workItemId !== workItemId) throw createUnexpectedResponseError()
  return replaced
}

/**
 * Validates the answer to a save whose Work Item was deleted since, read from an untrusted response.
 *
 * @param value - Unknown JSON value.
 * @returns What the save committed, or undefined when the shape is not supported.
 */
export function readWorkItemAgentCostLimitReplacedSave(value: unknown): WorkItemAgentCostLimitReplacedSaveResponse | undefined {
  if (!isRecord(value)) return undefined
  const { workItemReplaced, workItemId, revision, limitMicroUsd } = value
  const workItemGeneration = readWorkItemGeneration(value.workItemGeneration)
  if (
    workItemReplaced !== true ||
    typeof workItemId !== 'string' || workItemId === '' ||
    workItemGeneration === undefined ||
    !isNonnegativeSafeInteger(revision) ||
    (limitMicroUsd !== null && !isWorkItemCostLimitMicroUsd(limitMicroUsd))
  ) {
    return undefined
  }
  return { workItemReplaced, workItemId, workItemGeneration, revision, limitMicroUsd }
}

/**
 * Validates a Work Item's AI cost limit state read from an untrusted response.
 *
 * @param value - Unknown JSON value.
 * @returns The state, or undefined when the shape is not supported.
 */
export function readWorkItemAgentCostLimit(value: unknown): WorkItemAgentCostLimitResponse | undefined {
  if (!isRecord(value)) return undefined
  const { workItemId, revision, limited, hasLimit, canManage } = value
  const workItemGeneration = readWorkItemGeneration(value.workItemGeneration)
  const amounts = value.amounts === undefined ? undefined : readAmounts(value.amounts)
  if (
    typeof workItemId !== 'string' || workItemId === '' ||
    workItemGeneration === undefined ||
    !isNonnegativeSafeInteger(revision) ||
    typeof limited !== 'boolean' ||
    typeof hasLimit !== 'boolean' ||
    typeof canManage !== 'boolean' ||
    (value.amounts !== undefined && amounts === undefined)
  ) {
    return undefined
  }
  return { workItemId, workItemGeneration, revision, limited, hasLimit, canManage, ...(amounts === undefined ? {} : { amounts }) }
}

/**
 * Validates which creation of the Work Item the state was read for. The value is only sent back with a
 * save, so its parts are not interpreted.
 *
 * @param value - Unknown JSON value.
 * @returns The generation, or undefined when the shape is not supported.
 */
function readWorkItemGeneration(value: unknown): WorkItemAgentCostLimitGeneration | undefined {
  if (!isRecord(value)) return undefined
  const { createdAt, key } = value
  if (typeof createdAt !== 'string' || createdAt === '') return undefined
  if (key === undefined) return { createdAt }
  return typeof key === 'string' && key !== '' ? { createdAt, key } : undefined
}

/**
 * Validates the amounts of a Work Item's AI cost limit.
 *
 * @param value - Unknown JSON value.
 * @returns The amounts, or undefined when the shape is not supported.
 */
function readAmounts(value: unknown): WorkItemAgentCostLimitAmounts | undefined {
  if (!isRecord(value)) return undefined
  const { teamLimitMicroUsd, workItemLimitMicroUsd, effectiveLimitMicroUsd, spentMicroUsd, spentIsLowerBound } = value
  if (
    (teamLimitMicroUsd !== undefined && !isWorkItemCostLimitMicroUsd(teamLimitMicroUsd)) ||
    (workItemLimitMicroUsd !== undefined && !isWorkItemCostLimitMicroUsd(workItemLimitMicroUsd)) ||
    (effectiveLimitMicroUsd !== undefined && !isWorkItemCostLimitMicroUsd(effectiveLimitMicroUsd)) ||
    (spentMicroUsd !== undefined && !isNonnegativeSafeInteger(spentMicroUsd)) ||
    // Whether the spent cost is a lower bound comes with the cost, never alone.
    (spentMicroUsd === undefined ? spentIsLowerBound !== undefined : typeof spentIsLowerBound !== 'boolean')
  ) {
    return undefined
  }
  return {
    ...(isWorkItemCostLimitMicroUsd(teamLimitMicroUsd) ? { teamLimitMicroUsd } : {}),
    ...(isWorkItemCostLimitMicroUsd(workItemLimitMicroUsd) ? { workItemLimitMicroUsd } : {}),
    ...(isWorkItemCostLimitMicroUsd(effectiveLimitMicroUsd) ? { effectiveLimitMicroUsd } : {}),
    ...(isNonnegativeSafeInteger(spentMicroUsd) && typeof spentIsLowerBound === 'boolean' ? { spentMicroUsd, spentIsLowerBound } : {}),
  }
}

/**
 * Validates a response body and checks that it belongs to the requested Work Item.
 *
 * @param data - Parsed response body.
 * @param workItemId - Work Item that was requested.
 * @returns Validated state.
 */
function requireWorkItemAgentCostLimit(data: unknown, workItemId: string): WorkItemAgentCostLimitResponse {
  const state = readWorkItemAgentCostLimit(data)
  if (!state || state.workItemId !== workItemId) throw createUnexpectedResponseError()
  return state
}

/**
 * Builds the error of a response whose body is not one the limit's API returns.
 *
 * @returns Error with status `502`, so a save keeps its Idempotency-Key for a retry.
 */
function createUnexpectedResponseError(): AgentSettingsApiError {
  return new AgentSettingsApiError(502, 'The Work Item AI cost limit returned an unexpected response.')
}

/**
 * Builds the Web API path of a Work Item's AI cost limit.
 *
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @returns Request URL.
 */
function createWorkItemAgentCostLimitPath(teamId: string, workItemId: string): string {
  return `${apiBaseUrl}/teams/${encodeURIComponent(teamId)}/work-items/${encodeURIComponent(workItemId)}/agent-cost-limit`
}
