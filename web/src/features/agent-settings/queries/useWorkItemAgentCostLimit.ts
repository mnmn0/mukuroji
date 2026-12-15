import useSWR from 'swr'
import { getWorkItemAgentCostLimit } from '../api/workItemAgentCostLimit'

/** SWR options for a Work Item's AI cost limit; failures stay visible with a retry action instead of retrying silently. */
const workItemAgentCostLimitQueryConfig = {
  dedupingInterval: 10_000,
  shouldRetryOnError: false,
} as const

/**
 * Reads whether agents are stopped on one Work Item by its AI cost limit.
 *
 * @param accessToken - Session access token; reading is skipped without it.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @returns SWR state of the Work Item's AI cost limit.
 */
export function useWorkItemAgentCostLimit(accessToken: string | undefined, teamId: string, workItemId: string) {
  return useSWR(
    accessToken ? ['work-item-agent-cost-limit', accessToken, teamId, workItemId] as const : null,
    ([, token, currentTeamId, currentWorkItemId]) => getWorkItemAgentCostLimit(token, currentTeamId, currentWorkItemId),
    workItemAgentCostLimitQueryConfig,
  )
}
