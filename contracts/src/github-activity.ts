/**
 * Ingested GitHub activity that mentions a Work Item (#827, ADR 0112).
 *
 * Mukuroji keeps read-only copies of GitHub issues, pull requests, comments, reviews, check
 * suites, commits, and repository documents; GitHub stays the source of truth.
 */

/** Kinds of ingested GitHub activity. */
export const GITHUB_ACTIVITY_KINDS = [
  'issue',
  'pull-request',
  'comment',
  'review',
  'review-comment',
  'check-suite',
  'commit',
  'document',
] as const

/** Kind of one ingested GitHub activity item. */
export type GitHubActivityKind = (typeof GITHUB_ACTIVITY_KINDS)[number]

/**
 * Stored types of ingested GitHub items, which with the repository and item ID identify one copy;
 * a pull request is stored as an `issue`, as GitHub numbers both alike (ADR 0112).
 */
export const GITHUB_ACTIVITY_ITEM_TYPES = [
  'issue',
  'comment',
  'review',
  'review-comment',
  'check-suite',
  'commit',
  'document',
] as const

/** Stored type of one ingested GitHub item. */
export type GitHubActivityItemType = (typeof GITHUB_ACTIVITY_ITEM_TYPES)[number]

/** Item IDs within a type: decimal numbers, or lowercase hexadecimal SHAs and path hashes. */
export const GITHUB_ACTIVITY_ITEM_ID_PATTERN = /^(?:[1-9][0-9]{0,19}|[0-9a-f]{40}|[0-9a-f]{64})$/u

/** Longest excerpt of an item's text that the Work Item listing returns. */
export const GITHUB_ACTIVITY_EXCERPT_MAX_LENGTH = 300

/** Most items `GET /api/teams/:teamId/issues/:issueId/github-activity` returns. */
export const GITHUB_ACTIVITY_LIST_LIMIT = 50

/** One ingested GitHub activity item, as the Work Item screen shows it. */
export type GitHubActivityItem = {
  /** GitHub's numeric repository ID, as a decimal string. */
  repositoryId: string
  /** `owner/repo` when the item was read. */
  repository: string
  /** Kind of item. */
  kind: GitHubActivityKind
  /** Issue or pull request number the item belongs to, when it belongs to one. */
  number?: number
  /** Title: of the issue or pull request, the check suite's app, the commit's first line, or the document. */
  title: string
  /** Start of the item's text, without markup processing. */
  excerpt: string
  /** GitHub login of the author, when GitHub names one. */
  authorLogin?: string
  /** Link to the item on GitHub. */
  url: string
  /** State GitHub reports: `open`, `closed`, `merged`, a review state, or a check conclusion. */
  state?: string
  /** Branch of a pull request, check suite, or commit. */
  branch?: string
  /** Path of a repository document. */
  path?: string
  /** When GitHub last changed the item. */
  updatedAt: string
}

/** Response of `GET /api/teams/:teamId/issues/:issueId/github-activity`. */
export type GitHubActivityResponse = {
  /** Items the caller may read, most recently changed first. */
  items: GitHubActivityItem[]
  /** Present when more items mention the Work Item than one response returns. */
  truncated?: true
}
