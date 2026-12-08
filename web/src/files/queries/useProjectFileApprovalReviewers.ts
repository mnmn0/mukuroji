import type {
  ProjectFileApprovalReviewerCandidate,
  ProjectFileApprovalReviewerCandidates,
} from '@mukuroji/contracts'
import useSWR from 'swr'
import { getProjectFileApprovalReviewers } from '../api/approvalReviewers'

const projectFileApprovalReviewersQueryConfig = {
  dedupingInterval: 10_000,
  shouldRetryOnError: false,
} as const

/**
 * Reads every page of the reviewer candidates, so a reviewer late in member-key order is still
 * offered.
 *
 * @param teamId - Team that owns the Project.
 * @param projectId - Project whose files are approved.
 * @param accessToken - Files API access token.
 * @returns Every reviewer candidate.
 * @throws FilesApiError when a page fails, and Error when the server repeats a cursor.
 */
export async function loadAllProjectFileApprovalReviewers(
  teamId: string,
  projectId: string,
  accessToken: string,
): Promise<ProjectFileApprovalReviewerCandidates> {
  const reviewers: ProjectFileApprovalReviewerCandidate[] = []
  // Only a cursor that comes back a second time is a loop; a long member list is read to its end.
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (;;) {
    const page = await getProjectFileApprovalReviewers(teamId, projectId, accessToken, cursor)
    reviewers.push(...page.reviewers)
    if (page.nextCursor === undefined) return { reviewers }
    if (seenCursors.has(page.nextCursor)) {
      throw new Error('Approval reviewer candidates returned a repeated cursor.')
    }
    seenCursors.add(page.nextCursor)
    cursor = page.nextCursor
  }
}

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
