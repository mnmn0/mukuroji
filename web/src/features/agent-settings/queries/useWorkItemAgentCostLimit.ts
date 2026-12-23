import { useCallback } from 'react'
import useSWR, { unstable_serialize, useSWRConfig } from 'swr'
import { isArchivedScopeError } from '../api/errors'
import { getWorkItemAgentCostLimit } from '../api/workItemAgentCostLimit'

/**
 * Interval for picking up a limit that agents reach, or that a manager changes, while the Work Item
 * stays open: the run history's regular interval, so the warning follows the runs that reached it.
 * Each read counts on from where the last one stopped and writes only when that position moves.
 */
const workItemAgentCostLimitRefreshInterval = 30_000

/**
 * SWR options for a Work Item's AI cost limit. Failures stay visible with a retry action instead of
 * retrying silently; SWR does not poll a hidden tab or a failed read.
 */
const workItemAgentCostLimitQueryConfig = {
  dedupingInterval: 10_000,
  refreshInterval: workItemAgentCostLimitRefreshInterval,
  shouldRetryOnError: false,
} as const

/**
 * Why the latest read of a Work Item's AI cost limit failed. `scope-archived` means its Team or Project
 * is archived, so reading again fails until that is restored; `failed` may pass on a retry.
 */
export type WorkItemAgentCostLimitLoadFailure = 'failed' | 'scope-archived'

/**
 * Classifies a failed read of a Work Item's AI cost limit.
 *
 * @param error - Error of the latest read, or undefined when it succeeded.
 * @param refusedForArchive - Whether the latest save was refused because the Team or Project is archived.
 * @returns The failure, or undefined when the latest read succeeded.
 */
export function readWorkItemAgentCostLimitLoadFailure(
  error: unknown,
  refusedForArchive: boolean,
): WorkItemAgentCostLimitLoadFailure | undefined {
  if (error === undefined) return undefined
  return isArchivedScopeError(error, refusedForArchive) ? 'scope-archived' : 'failed'
}

/**
 * Builds the SWR key of a Work Item's AI cost limit.
 *
 * @param accessToken - Session access token.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @returns Key the query and its reload share.
 */
function createWorkItemAgentCostLimitKey(accessToken: string, teamId: string, workItemId: string) {
  return ['work-item-agent-cost-limit', accessToken, teamId, workItemId] as const
}

/**
 * Reads whether agents are stopped on one Work Item by its AI cost limit, and keeps it current while
 * the Work Item stays open.
 *
 * @param accessToken - Session access token; reading is skipped without it.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @returns SWR state of the Work Item's AI cost limit.
 */
export function useWorkItemAgentCostLimit(accessToken: string | undefined, teamId: string, workItemId: string) {
  return useSWR(
    accessToken ? createWorkItemAgentCostLimitKey(accessToken, teamId, workItemId) : null,
    ([, token, currentTeamId, currentWorkItemId]) => getWorkItemAgentCostLimit(token, currentTeamId, currentWorkItemId),
    workItemAgentCostLimitQueryConfig,
  )
}

/**
 * Reads a Work Item's AI cost limit again and reports why the read failed. SWR keeps the error of a
 * reload in the query's state instead of rejecting, so a caller that acts on the failure reads it there.
 *
 * @param accessToken - Session access token.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @returns Action that reloads the query and resolves with the read's error, or undefined when it succeeded.
 */
export function useReloadWorkItemAgentCostLimit(
  accessToken: string,
  teamId: string,
  workItemId: string,
): () => Promise<unknown> {
  const { cache, mutate } = useSWRConfig()
  return useCallback(async (): Promise<unknown> => {
    const key = createWorkItemAgentCostLimitKey(accessToken, teamId, workItemId)
    await mutate(key)
    return cache.get(unstable_serialize(key))?.error
  }, [accessToken, cache, mutate, teamId, workItemId])
}
