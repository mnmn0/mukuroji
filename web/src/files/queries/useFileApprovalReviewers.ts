import type {
  FileApprovalReviewerCandidate,
  FileApprovalReviewerCandidates,
} from '@mukuroji/contracts'
import useSWR from 'swr'
import { getFileApprovalReviewers } from '../api/approvalReviewers'
import { FilesApiError } from '../api/errors'
import type { FileResourceScope } from '../model/fileScope'

const fileApprovalReviewersQueryConfig = {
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
 * @param scope - Work Item or Project that owns the files.
 * @param accessToken - Files API access token.
 * @returns Every reviewer candidate.
 * @throws FilesApiError when a page fails or the list keeps changing, and Error when the server
 *   repeats a cursor.
 */
export async function loadAllFileApprovalReviewers(
  scope: FileResourceScope,
  accessToken: string,
): Promise<FileApprovalReviewerCandidates> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readEveryReviewerCandidatePage(scope, accessToken)
    } catch (error) {
      const listChanged = error instanceof FilesApiError && error.code === 'ReviewerCandidatesChanged'
      if (!listChanged || attempt >= REVIEWER_CANDIDATE_RESTARTS) throw error
    }
  }
}

/**
 * Reads the reviewer candidate pages from the first one until no cursor is left.
 *
 * @param scope - Work Item or Project that owns the files.
 * @param accessToken - Files API access token.
 * @returns Every reviewer candidate of one consistent member list.
 * @throws FilesApiError when a page fails, and Error when the server repeats a cursor.
 */
async function readEveryReviewerCandidatePage(
  scope: FileResourceScope,
  accessToken: string,
): Promise<FileApprovalReviewerCandidates> {
  const reviewers: FileApprovalReviewerCandidate[] = []
  // Only a cursor that comes back a second time is a loop; a long member list is read to its end.
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (;;) {
    const page = await getFileApprovalReviewers(scope, accessToken, cursor)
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
 * Reads every member a file approval request on the Work Item or Project may name as a reviewer,
 * page by page.
 *
 * @param accessToken - Files API access token.
 * @param scope - Work Item or Project that owns the files, or undefined while none is open.
 * @param enabled - Whether the signed-in member can request an approval at all, so a member who
 *   cannot never sends a request that is refused.
 * @returns The reviewer candidates SWR state.
 */
export function useFileApprovalReviewers(
  accessToken?: string,
  scope?: FileResourceScope,
  enabled = true,
) {
  // SWR hashes the scope object by value, so the same Work Item or Project shares one cache entry.
  const key = accessToken && scope && enabled
    ? ['file-approval-reviewers', accessToken, scope] as const
    : null

  return useSWR(
    key,
    ([, token, keyScope]) => loadAllFileApprovalReviewers(keyScope, token),
    fileApprovalReviewersQueryConfig,
  )
}
