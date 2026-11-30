import { GITHUB_ACTIVITY_KINDS, type GitHubActivityItem, type GitHubActivityResponse } from '@mukuroji/contracts'
import { resolveApiBaseUrl } from '../../../shared/api/apiBaseUrl'
import { GitHubReviewsApiError } from './githubReviews'

/** Base URL of the Team Work Item API. */
const workItemsApiBaseUrl = resolveApiBaseUrl()

/**
 * Lists the ingested GitHub items that mention a Work Item's key (ADR 0112).
 *
 * @param accessToken - Access token of the member.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @returns The items the member may read, newest first.
 * @throws GitHubReviewsApiError when the request fails or the response does not match the contract.
 */
export async function listWorkItemGitHubActivity(
  accessToken: string,
  teamId: string,
  workItemId: string,
): Promise<GitHubActivityResponse> {
  let response: Response
  try {
    response = await fetch(
      `${workItemsApiBaseUrl}/teams/${encodeURIComponent(teamId)}/issues/${encodeURIComponent(workItemId)}/github-activity`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    )
  } catch {
    throw new GitHubReviewsApiError(0, 'GitHub activity request failed.')
  }
  if (!response.ok) throw new GitHubReviewsApiError(response.status, 'GitHub activity request failed.')
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw invalidResponse()
  }
  if (!isRecord(body) || !Array.isArray(body.items)) throw invalidResponse()
  return {
    items: body.items.map(parseItem),
    ...(body.truncated === true ? { truncated: true } : {}),
  }
}

/**
 * Validates one listed item. An item that breaks the contract fails the whole response rather
 * than disappearing, so the panel never shows a broken listing as one with fewer or no items, and
 * a link that does not lead to GitHub is never shown.
 *
 * @param value - Raw item.
 * @returns The item.
 * @throws GitHubReviewsApiError when the item does not match the contract.
 */
function parseItem(value: unknown): GitHubActivityItem {
  if (!isRecord(value)) throw invalidResponse()
  const kind = GITHUB_ACTIVITY_KINDS.find((candidate) => candidate === value.kind)
  if (
    !kind ||
    typeof value.repositoryId !== 'string' ||
    typeof value.repository !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.excerpt !== 'string' ||
    typeof value.url !== 'string' ||
    !value.url.startsWith('https://github.com/') ||
    typeof value.updatedAt !== 'string'
  ) {
    throw invalidResponse()
  }
  return {
    repositoryId: value.repositoryId,
    repository: value.repository,
    kind,
    ...(typeof value.number === 'number' ? { number: value.number } : {}),
    title: value.title,
    excerpt: value.excerpt,
    ...(typeof value.authorLogin === 'string' ? { authorLogin: value.authorLogin } : {}),
    url: value.url,
    ...(typeof value.state === 'string' ? { state: value.state } : {}),
    ...(typeof value.branch === 'string' ? { branch: value.branch } : {}),
    ...(typeof value.path === 'string' ? { path: value.path } : {}),
    updatedAt: value.updatedAt,
  }
}

/**
 * Creates the error for a response that does not match the contract.
 *
 * @returns The error.
 */
function invalidResponse(): GitHubReviewsApiError {
  return new GitHubReviewsApiError(502, 'GitHub activity response was malformed.')
}

/**
 * Returns whether a value is a plain object.
 *
 * @param value - Value to check.
 * @returns Whether it is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
