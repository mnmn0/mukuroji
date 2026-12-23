import type { WorkItemAgentCostLimitResponse } from '@mukuroji/contracts'
import useSWR from 'swr'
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
    accessToken ? (['work-item-agent-cost-limit', accessToken, teamId, workItemId] as const) : null,
    ([, token, currentTeamId, currentWorkItemId]) => getWorkItemAgentCostLimit(token, currentTeamId, currentWorkItemId),
    workItemAgentCostLimitQueryConfig,
  )
}

/**
 * Updates the limit shown for the Work Item. With a state it shows that state without a read; without
 * one it reads the limit again and shows the result, or its failure over the values read earlier.
 */
export type MutateWorkItemAgentCostLimit = (
  state?: WorkItemAgentCostLimitResponse,
  options?: {
    /** Whether to read the limit again after showing the state. */
    revalidate: boolean
  },
) => Promise<unknown>

/**
 * Reads a Work Item's AI cost limit again after a refused save, and reports why the read failed. The
 * read is made here with the save's own access token instead of being taken from the query's state: the
 * query moves to another key when the token is refreshed, and the state left under the old key may hold
 * the error of a read made long before.
 *
 * @param accessToken - Access token the save was sent with.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @param mutateLimit - Mutator of the query on display, which shows the state read or reads again itself.
 * @returns The read's error, or undefined when it succeeded.
 */
export async function reloadWorkItemAgentCostLimit(
  accessToken: string,
  teamId: string,
  workItemId: string,
  mutateLimit: MutateWorkItemAgentCostLimit,
): Promise<unknown> {
  let state: WorkItemAgentCostLimitResponse
  try {
    state = await getWorkItemAgentCostLimit(accessToken, teamId, workItemId)
  } catch (error) {
    // A mutation cannot put a failure on display, so the query reads again and shows its own.
    await mutateLimit()
    return error
  }
  await mutateLimit(state, { revalidate: false })
  return undefined
}
