import useSWR from 'swr'
import { loadAllProjectFileApprovalReviewers } from '../api/approvalReviewers'

const projectFileApprovalReviewersQueryConfig = {
  dedupingInterval: 10_000,
  shouldRetryOnError: false,
} as const

/**
 * Scope of one Project whose file approval reviewers are read.
 */
export type ProjectFileApprovalReviewersScope = {
  /** Team that owns the Project. */
  teamId: string
  /** Project whose files are approved. */
  projectId: string
}

/**
 * Reads every member a Project file approval request may name as a reviewer, page by page.
 *
 * @param accessToken - Files API access token.
 * @param scope - Team and Project to read, or undefined while the link names no single Project.
 * @param enabled - Whether the signed-in member can request an approval at all, so a member who
 *   cannot never sends a request that is refused.
 * @returns The reviewer candidates SWR state.
 */
export function useProjectFileApprovalReviewers(
  accessToken?: string,
  scope?: ProjectFileApprovalReviewersScope,
  enabled = true,
) {
  const key = accessToken && scope && enabled
    ? ['project-file-approval-reviewers', accessToken, scope.teamId, scope.projectId] as const
    : null

  return useSWR(
    key,
    ([, token, teamId, projectId]) => loadAllProjectFileApprovalReviewers(teamId, projectId, token),
    projectFileApprovalReviewersQueryConfig,
  )
}
