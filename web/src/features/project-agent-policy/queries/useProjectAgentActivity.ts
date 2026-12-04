import useSWR from 'swr'
import { getTeamAgentRunHistory } from '../../../work-items/api/agentRuns'

/** Days of finished runs the panel names agents from. */
export const PROJECT_AGENT_ACTIVITY_DAYS = 30

/** SWR options for the activity; it is extra context, so a failure is never retried silently. */
const projectAgentActivityQueryConfig = {
  dedupingInterval: 60_000,
  shouldRetryOnError: false,
} as const

/**
 * Reads the finished runs of one Project from the Team's Run history, so the panel can name the
 * agents that recently worked on the Project without a new server read.
 *
 * The key holds the period length rather than its bounds, so the period moves forward on each read
 * instead of making a new key every render.
 *
 * @param accessToken - Session access token; reading is skipped without it.
 * @param teamId - Team that owns the Project; reading is skipped without it.
 * @param projectId - Project whose runs are read; reading is skipped without it.
 * @param enabled - False skips the read, for a deployment without Software factory.
 * @returns SWR state of the Project's finished runs.
 */
export function useProjectAgentActivity(
  accessToken: string | undefined,
  teamId: string | undefined,
  projectId: string | undefined,
  enabled = true,
) {
  return useSWR(
    enabled && accessToken && teamId && projectId
      ? ['project-agent-activity', accessToken, teamId, projectId, PROJECT_AGENT_ACTIVITY_DAYS] as const
      : null,
    async ([, token, currentTeamId, currentProjectId, days]) => {
      const now = Date.now()
      return await getTeamAgentRunHistory(token, currentTeamId, {
        from: new Date(now - days * 86_400_000).toISOString(),
        to: new Date(now).toISOString(),
        projectId: currentProjectId,
      })
    },
    projectAgentActivityQueryConfig,
  )
}
