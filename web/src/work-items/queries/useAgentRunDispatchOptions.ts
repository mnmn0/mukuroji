import useSWR from 'swr'
import { getAgentRunDispatchOptions } from '../api/agentRuns'

/**
 * Reads whether the signed-in member can hand a Work Item to a coding agent on GitHub Actions
 * (ADR 0147). The Work Item revision is part of the key, so a saved change to its status, assignee,
 * or Project reads the options again; the previous answer stays on screen while it loads.
 *
 * @param accessToken - Session access token; reading is skipped without it.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @param revision - Saved revision of the Work Item.
 * @returns SWR state of the dispatch options.
 */
export function useAgentRunDispatchOptions(
  accessToken: string | undefined,
  teamId: string,
  workItemId: string,
  revision: number,
) {
  return useSWR(
    accessToken ? ['work-item-agent-dispatch-options', accessToken, teamId, workItemId, revision] as const : null,
    ([, token, currentTeamId, currentWorkItemId]) => getAgentRunDispatchOptions(token, currentTeamId, currentWorkItemId),
    { keepPreviousData: true, shouldRetryOnError: false },
  )
}
