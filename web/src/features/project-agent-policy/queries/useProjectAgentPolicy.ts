import useSWR from 'swr'
import { getProjectAgentPolicy } from '../api/projectAgentPolicy'

/** SWR options for the policy; a failure stays visible with a retry action instead of retrying silently. */
const projectAgentPolicyQueryConfig = {
  dedupingInterval: 10_000,
  shouldRetryOnError: false,
} as const

/**
 * Reads one Project's agent runtime policy.
 *
 * @param accessToken - Session access token; reading is skipped without it.
 * @param teamId - Team that owns the Project; reading is skipped without it.
 * @param projectId - Project whose policy is read; reading is skipped without it.
 * @param enabled - False skips the read, for a deployment without Software factory.
 * @returns SWR state of the policy.
 */
export function useProjectAgentPolicy(
  accessToken: string | undefined,
  teamId: string | undefined,
  projectId: string | undefined,
  enabled = true,
) {
  return useSWR(
    enabled && accessToken && teamId && projectId
      ? ['project-agent-policy', accessToken, teamId, projectId] as const
      : null,
    ([, token, currentTeamId, currentProjectId]) => getProjectAgentPolicy(token, currentTeamId, currentProjectId),
    projectAgentPolicyQueryConfig,
  )
}
