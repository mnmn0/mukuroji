import type {
  ProjectFileApprovalReviewerCandidate,
  ProjectFileApprovalReviewerCandidates,
} from '@mukuroji/contracts'
import useSWR from 'swr'
import { getProjectFileApprovalReviewers } from '../api/approvalReviewers'
import { FilesApiError } from '../api/errors'

const projectFileApprovalReviewersQueryConfig = {
  dedupingInterval: 10_000,
  shouldRetryOnError: false,
} as const

/** Times the reader starts over when the member list changes between pages. */
const REVIEWER_CANDIDATE_RESTARTS = 3

/**
 * Reads every page of the reviewer candidates, so a reviewer late in member-key order is still
 * offered. When the member list changes between pages, the server refuses the stale cursor and
 * the reader starts again from the first page, so no member is skipped.
 *
 * @param teamId - Team that owns the Project.
 * @param projectId - Project whose files are approved.
 * @param accessToken - Files API access token.
 * @returns Every reviewer candidate.
 * @throws FilesApiError when a page fails or the list keeps changing, and Error when the server
 *   repeats a cursor.
 */
export async function loadAllProjectFileApprovalReviewers(
  teamId: string,
  projectId: string,
  accessToken: string,
): Promise<ProjectFileApprovalReviewerCandidates> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readEveryReviewerCandidatePage(teamId, projectId, accessToken)
    } catch (error) {
      const listChanged = error instanceof FilesApiError && error.code === 'ReviewerCandidatesChanged'
      if (!listChanged || attempt >= REVIEWER_CANDIDATE_RESTARTS) throw error
    }
  }
}

/**
 * Reads the reviewer candidate pages from the first one until no cursor is left.
 *
 * @param teamId - Team that owns the Project.
 * @param projectId - Project whose files are approved.
 * @param accessToken - Files API access token.
 * @returns Every reviewer candidate of one consistent member list.
 * @throws FilesApiError when a page fails, and Error when the server repeats a cursor.
 */
async function readEveryReviewerCandidatePage(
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
