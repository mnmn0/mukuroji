import useSWR from 'swr'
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
    accessToken ? ['work-item-agent-cost-limit', accessToken, teamId, workItemId] as const : null,
    ([, token, currentTeamId, currentWorkItemId]) => getWorkItemAgentCostLimit(token, currentTeamId, currentWorkItemId),
    workItemAgentCostLimitQueryConfig,
  )
}
