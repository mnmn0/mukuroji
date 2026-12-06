import { githubDocumentItemId, readGitHubDocumentTitle, type GitHubActivityRead } from '../../domain/activity'
import { GitHubIntegrationError } from '../../domain/github-integration-error'
import type { GitHubCommentType, GitHubRepositoryFile, GitHubRepositoryReference } from '../../application/ports'

/** Longest title kept from GitHub. */
const TITLE_MAX_LENGTH = 300

/** Largest document file read, in bytes. */
export const GITHUB_DOCUMENT_MAX_BYTES = 1024 * 1024

/** Review states as GitHub's REST API names them, and as they are stored. */
const REVIEW_STATES: Readonly<Record<string, string>> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes-requested',
  COMMENTED: 'commented',
  DISMISSED: 'dismissed',
  PENDING: 'pending',
}

/**
 * Parses an issue or pull request from the REST issues API.
 *
 * A pull request listed through the issues API has no branch; {@link parseGitHubPullRequest}
 * reads it from the pulls API.
 *
 * @param value - Issue object.
 * @param reference - Repository.
 * @param syncedAt - Read time.
 * @returns The item.
 */
export function parseGitHubIssue(value: unknown, reference: GitHubRepositoryReference, syncedAt: string): GitHubActivityRead {
  const issue = requireRecord(value, 'issue')
  const number = readPositiveInteger(issue.number, 'issue number')
  const pullRequest = isRecord(issue.pull_request) ? issue.pull_request : undefined
  const merged = typeof pullRequest?.merged_at === 'string'
  return {
    repositoryId: reference.repositoryId,
    repository: reference.repository,
    itemType: 'issue',
    itemId: String(number),
    kind: pullRequest ? 'pull-request' : 'issue',
    number,
    title: readTitle(issue.title),
    text: readText(issue.body),
    ...readAuthor(issue.user),
    url: readUrl(issue.html_url),
    state: merged ? 'merged' : readState(issue.state),
    ...readCreatedAt(issue.created_at),
    updatedAt: readTime(issue.updated_at, 'issue update time'),
    syncedAt,
  }
}

/**
 * Parses a pull request from the REST pulls API.
 *
 * @param value - Pull request object.
 * @param reference - Repository.
 * @param syncedAt - Read time.
 * @returns The item.
 */
export function parseGitHubPullRequest(value: unknown, reference: GitHubRepositoryReference, syncedAt: string): GitHubActivityRead {
  const pull = requireRecord(value, 'pull request')
  const number = readPositiveInteger(pull.number, 'pull request number')
  const head = isRecord(pull.head) ? pull.head : {}
  return {
    repositoryId: reference.repositoryId,
    repository: reference.repository,
    itemType: 'issue',
    itemId: String(number),
    kind: 'pull-request',
    number,
    title: readTitle(pull.title),
    text: readText(pull.body),
    ...readAuthor(pull.user),
    url: readUrl(pull.html_url),
    state: typeof pull.merged_at === 'string' ? 'merged' : readState(pull.state),
    ...(typeof head.ref === 'string' && head.ref.length > 0 ? { branch: head.ref } : {}),
    ...readCreatedAt(pull.created_at),
    updatedAt: readTime(pull.updated_at, 'pull request update time'),
    syncedAt,
  }
}

/**
 * Parses an issue comment or a pull request review comment.
 *
 * @param value - Comment object.
 * @param commentType - Which kind of comment.
 * @param reference - Repository.
 * @param syncedAt - Read time.
 * @returns The item.
 */
export function parseGitHubComment(
  value: unknown,
  commentType: GitHubCommentType,
  reference: GitHubRepositoryReference,
  syncedAt: string,
): GitHubActivityRead {
  const comment = requireRecord(value, 'comment')
  const parentUrl = commentType === 'comment' ? comment.issue_url : comment.pull_request_url
  const number = typeof parentUrl === 'string' ? Number(/\/([1-9][0-9]{0,9})$/u.exec(parentUrl)?.[1]) : Number.NaN
  return {
    repositoryId: reference.repositoryId,
    repository: reference.repository,
    itemType: commentType,
    itemId: readId(comment.id, 'comment ID'),
    kind: commentType,
    ...(Number.isSafeInteger(number) ? { number } : {}),
    title: '',
    text: readText(comment.body),
    ...readAuthor(comment.user),
    url: readUrl(comment.html_url),
    ...(commentType === 'review-comment' && typeof comment.path === 'string' ? { path: comment.path.slice(0, 1_024) } : {}),
    ...readCreatedAt(comment.created_at),
    updatedAt: readTime(comment.updated_at, 'comment update time'),
    syncedAt,
  }
}

/**
 * Parses a pull request review.
 *
 * @param value - Review object.
 * @param number - Pull request number.
 * @param reference - Repository.
 * @param syncedAt - Read time.
 * @returns The item.
 */
export function parseGitHubReview(value: unknown, number: number, reference: GitHubRepositoryReference, syncedAt: string): GitHubActivityRead {
  const review = requireRecord(value, 'review')
  // A review has no update time; a pending review has no submission time either.
  const submittedAt = typeof review.submitted_at === 'string' ? readTime(review.submitted_at, 'review time') : syncedAt
  return {
    repositoryId: reference.repositoryId,
    repository: reference.repository,
    itemType: 'review',
    itemId: readId(review.id, 'review ID'),
    kind: 'review',
    number,
    title: '',
    text: readText(review.body),
    ...readAuthor(review.user),
    url: readUrl(review.html_url),
    ...(typeof review.state === 'string' && REVIEW_STATES[review.state] ? { state: REVIEW_STATES[review.state] } : {}),
    createdAt: submittedAt,
    updatedAt: submittedAt,
    syncedAt,
  }
}

/**
 * Parses a check suite.
 *
 * @param value - Check suite object.
 * @param reference - Repository.
 * @param syncedAt - Read time.
 * @returns The item.
 */
export function parseGitHubCheckSuite(value: unknown, reference: GitHubRepositoryReference, syncedAt: string): GitHubActivityRead {
  const suite = requireRecord(value, 'check suite')
  const id = readId(suite.id, 'check suite ID')
  const app = isRecord(suite.app) && typeof suite.app.name === 'string' ? readTitle(suite.app.name) : 'Checks'
  const sha = typeof suite.head_sha === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(suite.head_sha) ? suite.head_sha : undefined
  const state = typeof suite.conclusion === 'string' ? suite.conclusion : readState(suite.status)
  const pullRequests = Array.isArray(suite.pull_requests) ? suite.pull_requests : []
  const first = pullRequests.find(isRecord)
  const number = first && typeof first.number === 'number' && Number.isSafeInteger(first.number) && first.number > 0 ? first.number : undefined
  return {
    repositoryId: reference.repositoryId,
    repository: reference.repository,
    itemType: 'check-suite',
    itemId: id,
    kind: 'check-suite',
    ...(number === undefined ? {} : { number }),
    title: app,
    text: '',
    url: sha === undefined
      ? `https://github.com/${reference.repository}`
      : `https://github.com/${reference.repository}/commit/${sha}/checks?check_suite_id=${id}`,
    ...(state === undefined ? {} : { state }),
    ...(typeof suite.head_branch === 'string' && suite.head_branch.length > 0 ? { branch: suite.head_branch } : {}),
    ...readCreatedAt(suite.created_at),
    updatedAt: readTime(suite.updated_at, 'check suite update time'),
    syncedAt,
  }
}

/**
 * Parses a commit from a GraphQL `Commit` object.
 *
 * @param value - Commit node.
 * @param branch - Branch it was pushed to.
 * @param reference - Repository.
 * @param syncedAt - Read time.
 * @returns The item, or `undefined` when the node is not a commit.
 */
export function parseGitHubCommit(value: unknown, branch: string, reference: GitHubRepositoryReference, syncedAt: string): GitHubActivityRead | undefined {
  if (!isRecord(value) || typeof value.oid !== 'string' || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(value.oid)) return undefined
  const message = readText(value.message)
  const author = isRecord(value.author) && isRecord(value.author.user) ? value.author.user : undefined
  const committedAt = readTime(value.committedDate, 'commit time')
  return {
    repositoryId: reference.repositoryId,
    repository: reference.repository,
    itemType: 'commit',
    itemId: value.oid,
    kind: 'commit',
    title: readTitle(message.split('\n', 1)[0]),
    text: message,
    ...readAuthor(author),
    url: readUrl(value.url),
    branch,
    createdAt: committedAt,
    updatedAt: committedAt,
    syncedAt,
  }
}

/**
 * Parses a document from the Git blob a branch's tree lists at its path. The blob is the exact
 * content the tree showed, so a later push to the branch, or a regular file replaced by a symbolic
 * link, cannot put other content under the path.
 *
 * @param value - Blob object from the Git database API.
 * @param path - Path the tree lists the blob at.
 * @param blobSha - Blob SHA the tree lists.
 * @param branch - Default branch the tree was read from.
 * @param reference - Repository.
 * @param syncedAt - Read time.
 * @returns The item, or `null` when the blob is not a text file within the size bound.
 */
export function parseGitHubBlobDocument(
  value: unknown,
  path: string,
  blobSha: string,
  branch: string,
  reference: GitHubRepositoryReference,
  syncedAt: string,
): GitHubActivityRead | null {
  const blob = requireRecord(value, 'blob')
  // A blob names its hash, size, and encoding, and carries its content; without them, or for
  // another hash, the answer is malformed, not a file that cannot be stored.
  if (
    blob.sha !== blobSha || typeof blob.size !== 'number' || !Number.isSafeInteger(blob.size) || blob.size < 0 ||
    typeof blob.encoding !== 'string' || typeof blob.content !== 'string'
  ) {
    throw unexpected('blob')
  }
  if (blob.encoding !== 'base64' || blob.size > GITHUB_DOCUMENT_MAX_BYTES) return null
  const bytes = Buffer.from(blob.content, 'base64')
  // Content shorter or longer than the size the blob names is a cut or broken answer, not the
  // file: stored, it would replace the copy and its Work Item keys with the wrong text.
  if (bytes.length !== blob.size) throw unexpected('blob')
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
  const [encodedRepository, encodedBranch, encodedPath] = [reference.repository, branch, path]
    .map((value) => value.split('/').map(encodeURIComponent).join('/'))
  return {
    repositoryId: reference.repositoryId,
    repository: reference.repository,
    itemType: 'document',
    itemId: githubDocumentItemId(path),
    kind: 'document',
    title: readTitle(readGitHubDocumentTitle(path, text)),
    text,
    url: `https://github.com/${encodedRepository}/blob/${encodedBranch}/${encodedPath}`,
    // The link names this branch, so a copy is read again once the default branch changes.
    branch,
    path,
    blobSha,
    // A blob has no change time: the gateway replaces the read time with the time of the last
    // commit that touched the path, when GitHub names one.
    updatedAt: syncedAt,
    syncedAt,
  }
}

/**
 * Reads when the last commit of a path's history was committed, from a commits listing of one
 * commit.
 *
 * @param value - Commits listing.
 * @returns The ISO commit time, or `undefined` when the listing names no commit.
 * @throws GitHubIntegrationError when the listing or its commit is malformed.
 */
export function parseGitHubLastCommitTime(value: unknown): string | undefined {
  if (!Array.isArray(value)) throw unexpected('commits')
  const listing: unknown[] = value
  if (listing.length === 0) return undefined
  const commit = requireRecord(requireRecord(listing[0], 'commit').commit, 'commit')
  const committer = requireRecord(commit.committer, 'committer')
  const time = typeof committer.date === 'string' ? Date.parse(committer.date) : Number.NaN
  if (!Number.isFinite(time)) throw unexpected('commit')
  return new Date(time).toISOString()
}

/** Git mode of a symbolic link. */
const GIT_SYMLINK_MODE = '120000'

/** Git modes of a regular file, executable or not. */
const GIT_FILE_MODE = /^100[0-7]{3}$/u

/**
 * Parses the regular files of a recursive Git tree, leaving out symbolic links.
 *
 * @param value - Tree object.
 * @returns The files and whether GitHub cut the tree.
 */
export function parseGitHubTree(value: unknown): { files: GitHubRepositoryFile[], truncated: boolean } {
  const tree = requireRecord(value, 'tree')
  // A comparison removes the documents a complete tree lacks, so a body without the entry list or
  // the cut flag fails the read instead of passing for an empty, complete tree.
  if (!Array.isArray(tree.tree) || typeof tree.truncated !== 'boolean') throw unexpected('tree')
  const entries: unknown[] = tree.tree
  const files: GitHubRepositoryFile[] = []
  for (const entry of entries) {
    if (!isRecord(entry)) throw unexpected('tree entry')
    // Directories and submodules hold no document; an entry of another or no type cannot be told
    // apart from a file, so it fails the read rather than reading as a removed document.
    if (entry.type === 'tree' || entry.type === 'commit') continue
    if (entry.type !== 'blob') throw unexpected('tree entry')
    // Dropping a blob that lacks its path, hash, or mode would read as a removed document, so it fails the read.
    if (typeof entry.path !== 'string' || typeof entry.sha !== 'string' || typeof entry.mode !== 'string') throw unexpected('tree entry')
    // A symbolic link is no document, even when its name matches the patterns: the contents API
    // answers for it with the file it points to, which the patterns may not match. Left out, its
    // path reads as absent, so a copy stored under it is removed.
    if (entry.mode === GIT_SYMLINK_MODE) continue
    if (!GIT_FILE_MODE.test(entry.mode)) throw unexpected('tree entry')
    files.push({ path: entry.path, blobSha: entry.sha })
  }
  return { files, truncated: tree.truncated }
}

/** Entry of one level of a Git tree, as a lookup of a path sees it. */
export type GitHubTreeEntry =
  | {
    /** A regular file, executable or not. */
    kind: 'file'
    /** Blob SHA. */
    sha: string
  }
  | {
    /** A directory. */
    kind: 'directory'
    /** Tree SHA. */
    sha: string
  }
  | {
    /** A symbolic link or a submodule, which holds no document. */
    kind: 'other'
  }

/**
 * Parses one level of a Git tree (read without `recursive`), keyed by entry name.
 *
 * @param value - Tree object.
 * @returns The entries, and whether GitHub cut the level.
 */
export function parseGitHubTreeLevel(value: unknown): { entries: Map<string, GitHubTreeEntry>, truncated: boolean } {
  const tree = requireRecord(value, 'tree')
  // A lookup takes a name the level lacks as an absent file, so a body without the entry list or
  // the cut flag fails the read instead of passing for an empty, complete level.
  if (!Array.isArray(tree.tree) || typeof tree.truncated !== 'boolean') throw unexpected('tree')
  const items: unknown[] = tree.tree
  const entries = new Map<string, GitHubTreeEntry>()
  for (const item of items) {
    if (!isRecord(item) || typeof item.path !== 'string' || typeof item.mode !== 'string') throw unexpected('tree entry')
    if (item.type === 'commit' || (item.type === 'blob' && item.mode === GIT_SYMLINK_MODE)) {
      entries.set(item.path, { kind: 'other' })
      continue
    }
    if (typeof item.sha !== 'string') throw unexpected('tree entry')
    // An entry of another or no type, or a blob of another mode, cannot be told apart from a file,
    // so it fails the read rather than reading as a removed document.
    if (item.type === 'tree') entries.set(item.path, { kind: 'directory', sha: item.sha })
    else if (item.type === 'blob' && GIT_FILE_MODE.test(item.mode)) entries.set(item.path, { kind: 'file', sha: item.sha })
    else throw unexpected('tree entry')
  }
  return { entries, truncated: tree.truncated }
}

/**
 * Reads a title, cut to its bound.
 *
 * @param value - Candidate.
 * @returns The title, or an empty string.
 */
function readTitle(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, TITLE_MAX_LENGTH) : ''
}

/**
 * Reads a body; GitHub sends `null` for an empty one.
 *
 * @param value - Candidate.
 * @returns The text.
 */
function readText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Reads the author's login.
 *
 * @param value - User object.
 * @returns `{ authorLogin }`, or nothing for a deleted user.
 */
function readAuthor(value: unknown): { authorLogin?: string } {
  return isRecord(value) && typeof value.login === 'string' && value.login.length > 0 ? { authorLogin: value.login.slice(0, 100) } : {}
}

/**
 * Reads an open or closed state.
 *
 * @param value - Candidate.
 * @returns The state, or `undefined`.
 */
function readState(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-z_]{1,30}$/u.test(value) ? value : undefined
}

/**
 * Reads an HTTPS link to github.com.
 *
 * @param value - Candidate.
 * @returns The link.
 * @throws GitHubIntegrationError when the link is missing or points elsewhere.
 */
function readUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('https://github.com/')) throw unexpected('link')
  return value
}

/**
 * Reads an ISO time.
 *
 * @param value - Candidate.
 * @param label - What is read, for the error.
 * @returns The time in ISO form.
 */
function readTime(value: unknown, label: string): string {
  const time = typeof value === 'string' ? Date.parse(value) : Number.NaN
  if (!Number.isFinite(time)) throw unexpected(label)
  return new Date(time).toISOString()
}

/**
 * Reads an optional creation time.
 *
 * @param value - Candidate.
 * @returns `{ createdAt }`, or nothing.
 */
function readCreatedAt(value: unknown): { createdAt?: string } {
  const time = typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(time) ? { createdAt: new Date(time).toISOString() } : {}
}

/**
 * Reads a numeric GitHub ID as a decimal string.
 *
 * @param value - Candidate.
 * @param label - What is read.
 * @returns The ID.
 */
function readId(value: unknown, label: string): string {
  return String(readPositiveInteger(value, label))
}

/**
 * Reads a positive integer.
 *
 * @param value - Candidate.
 * @param label - What is read.
 * @returns The integer.
 */
function readPositiveInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw unexpected(label)
  return value
}

/**
 * Requires an object.
 *
 * @param value - Candidate.
 * @param label - What is read.
 * @returns The object.
 */
function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw unexpected(label)
  return value
}

/**
 * Checks whether a value is a plain object.
 *
 * @param value - Value.
 * @returns True for a non-null, non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Builds the error of a GitHub response that does not have the expected shape.
 *
 * @param label - What was malformed.
 * @returns The error.
 */
function unexpected(label: string): GitHubIntegrationError {
  return new GitHubIntegrationError('unavailable', 'GitHubResponseMalformed', `GitHub returned an unexpected ${label}.`)
}
