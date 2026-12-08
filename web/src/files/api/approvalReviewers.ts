import type {
  ProjectFileApprovalReviewerCandidate,
  ProjectFileApprovalReviewerCandidates,
} from '@mukuroji/contracts'
import { isOptionalString, isRecord } from '../../shared/api/jsonValidation'
import { FilesApiError } from './errors'
import { createFileOwnerPath } from './fileScopePath'

/**
 * Reads the members a Project file approval request may name as reviewers. The list holds only
 * the members who can read and approve the Project's files, so the request form needs no
 * Workspace member-list permission.
 *
 * @param teamId - Team that owns the Project.
 * @param projectId - Project whose files are approved.
 * @param accessToken - Files API access token.
 * @returns The reviewer candidates, and whether the member scan hit its bound.
 * @throws FilesApiError when the request fails or the response is malformed.
 */
export async function getProjectFileApprovalReviewers(
  teamId: string,
  projectId: string,
  accessToken: string,
): Promise<ProjectFileApprovalReviewerCandidates> {
  const response = await fetch(
    `${createFileOwnerPath({ kind: 'project', teamId, projectId })}/approvals/reviewer-candidates`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  )
  const data: unknown = await response.json().catch(() => undefined)
  if (!response.ok) {
    throw new FilesApiError(
      response.status,
      isRecord(data) && typeof data.message === 'string' ? data.message : 'files.error.request',
      isRecord(data) && typeof data.code === 'string' ? data.code : undefined,
    )
  }
  if (!isRecord(data) || !Array.isArray(data.reviewers) || !data.reviewers.every(isReviewerCandidate)) {
    throw new FilesApiError(502, 'files.error.request', 'InvalidApprovalReviewerCandidatesResponse')
  }
  return {
    reviewers: data.reviewers,
    // The server sets the flag only when more active members remain than its scan bound checks.
    ...(data.truncated === true ? { truncated: true as const } : {}),
  }
}

/**
 * Checks the fields of one reviewer candidate that the picker sends back and shows, so a
 * malformed row fails the list instead of sending an unusable reviewer key later.
 *
 * @param value - Untrusted response row.
 * @returns Whether the row names a member the picker can offer.
 */
function isReviewerCandidate(value: unknown): value is ProjectFileApprovalReviewerCandidate {
  return isRecord(value) &&
    typeof value.memberKey === 'string' &&
    value.memberKey.length > 0 &&
    typeof value.email === 'string' &&
    isOptionalString(value.name)
}
