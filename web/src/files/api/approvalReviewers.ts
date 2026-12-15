import type {
  FileApprovalReviewerCandidate,
  FileApprovalReviewerCandidates,
} from '@mukuroji/contracts'
import { isOptionalString, isRecord } from '../../shared/api/jsonValidation'
import { FilesApiError } from './errors'
import type { FileResourceScope } from '../model/fileScope'
import { createFileOwnerPath } from './fileScopePath'

/**
 * Reads the members a file approval request on a Work Item or Project may name as reviewers. The
 * list holds only the members who pass the same check as the request, so the request form needs
 * no Workspace member-list permission.
 *
 * @param scope - Work Item or Project that owns the files.
 * @param accessToken - Files API access token.
 * @param cursor - Cursor a previous page returned, or undefined for the first page.
 * @returns The reviewer candidates of the page, and the cursor of the next page.
 * @throws FilesApiError when the request fails or the response is malformed.
 */
export async function getFileApprovalReviewers(
  scope: FileResourceScope,
  accessToken: string,
  cursor?: string,
): Promise<FileApprovalReviewerCandidates> {
  const query = cursor === undefined ? '' : `?${new URLSearchParams({ cursor }).toString()}`
  const response = await fetch(
    `${createFileOwnerPath(scope)}/approvals/reviewer-candidates${query}`,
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
  if (
    !isRecord(data) ||
    !Array.isArray(data.reviewers) ||
    !data.reviewers.every(isReviewerCandidate) ||
    (data.nextCursor !== undefined && (typeof data.nextCursor !== 'string' || data.nextCursor.length === 0))
  ) {
    throw new FilesApiError(502, 'files.error.request', 'InvalidApprovalReviewerCandidatesResponse')
  }
  return {
    reviewers: data.reviewers,
    ...(typeof data.nextCursor === 'string' ? { nextCursor: data.nextCursor } : {}),
  }
}

/**
 * Checks the fields of one reviewer candidate that the picker sends back and shows, so a
 * malformed row fails the list instead of sending an unusable reviewer key later.
 *
 * @param value - Untrusted response row.
 * @returns Whether the row names a member the picker can offer.
 */
function isReviewerCandidate(value: unknown): value is FileApprovalReviewerCandidate {
  return isRecord(value) &&
    typeof value.memberKey === 'string' &&
    value.memberKey.length > 0 &&
    typeof value.email === 'string' &&
    isOptionalString(value.name)
}
