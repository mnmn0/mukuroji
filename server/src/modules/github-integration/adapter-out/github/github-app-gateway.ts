import { createSign } from 'node:crypto'
import { GitHubIntegrationError } from '../../domain/github-integration-error'
import {
  parseGitHubPullRequestNode,
  type GitHubPullRequestSnapshot,
} from '../../domain/pull-request-snapshot'
import { GITHUB_SYNC_JOB_MAX_NUMBERS } from '../../domain/sync-jobs'
import type { GitHubActivityRead } from '../../domain/activity'
import {
  parseGitHubCheckSuite,
  parseGitHubComment,
  parseGitHubCommit,
  parseGitHubBlobDocument,
  parseGitHubIssue,
  parseGitHubLastCommitTime,
  parseGitHubPullRequest,
  parseGitHubReview,
  parseGitHubTree,
  parseGitHubTreeLevel,
  type GitHubTreeEntry,
} from './github-activity-parsers'
import type {
  GitHubActivityGateway,
  GitHubActivityListResult,
  GitHubListingOptions,
  GitHubAppCredentialSource,
  GitHubAppCredentials,
  GitHubAppGateway,
  GitHubDocumentReadResult,
  GitHubCommentType,
  GitHubFileLookup,
  GitHubRepositoryFile,
  GitHubInstallationRepository,
  GitHubOpenPullRequestReadResult,
  GitHubPullRequestActivityRead,
  GitHubPullRequestReadResult,
  GitHubRepositoryDispatcher,
  GitHubRepositoryReference,
} from '../../application/ports'
import { GITHUB_PULL_REQUEST_ACTIVITY_KIND_MAX, type GitHubRepositoryDispatchOptions } from '../../application/ports'

/** One level of a Git tree, keyed by entry name. */
type TreeLevel = {
  /** Entries by name. */
  entries: Map<string, GitHubTreeEntry>
  /** Whether GitHub cut the level. */
  truncated: boolean
}

/**
 * Most tree levels one lookup of pushed paths reads (ADR 0112): the root and the directories of a
 * typical push, while a push job's reads stay about as many as one recursive tree read and its
 * blobs took.
 */
const GITHUB_TREE_LEVEL_READS_MAX = 5

/**
 * Creates the error for a dispatch that ran out of time before its POST and sent nothing.
 *
 * @returns The retryable error.
 */
function createDispatchNotSentError(): GitHubIntegrationError {
  return new GitHubIntegrationError('unavailable', 'GitHubDispatchNotSent', 'There was no time left to send the repository dispatch.', {
    retryable: true,
  })
}

/** The only host the gateway calls. */
const GITHUB_API_ORIGIN = 'https://api.github.com'

/** Milliseconds one GitHub request may take. */
const REQUEST_TIMEOUT_MILLISECONDS = 10_000

/** Largest response body read. */
const RESPONSE_MAX_BYTES = 4 * 1024 * 1024

/** Seconds before expiry an installation token is replaced. */
const TOKEN_REFRESH_MARGIN_SECONDS = 300

/** Installations and repository pages listed for the administrator. */
const INSTALLATIONS_MAX = 100
const REPOSITORY_PAGES_MAX = 5
const PAGE_SIZE = 100

/** Open pull requests one read returns. */
const OPEN_PULL_REQUESTS_PAGE_SIZE = 50

/** Most pages of open pull requests one read follows; 500 pull requests in all. */
const OPEN_PULL_REQUESTS_PAGES_MAX = 10

/**
 * Statuses that mean an item is gone or moved away: deleted, not readable, or (301) transferred
 * to another repository. A 301 also answers a read under a repository's old name, so
 * {@link GitHubAppHttpGateway.readItem} counts it as gone only while the repository keeps the name
 * the read used; after a rename the read fails to be retried under the new name.
 */
const GONE_STATUSES: readonly number[] = [301, 404, 410]

/**
 * Statuses that mean a comment is gone. A comment is never transferred alone, so a redirect only
 * says its repository moved, and the read fails to be retried under the repository's current name.
 */
const COMMENT_GONE_STATUSES: readonly number[] = [404, 410]

/** Items per page of the REST listings the ingest compares. */
const ACTIVITY_PAGE_SIZE = 100

/**
 * Next smaller page size for a listing page too large to read, each one dividing the one before
 * it so the smaller pages cover exactly the entries of the larger one; one entry always fits.
 */
const SMALLER_ACTIVITY_PAGE_SIZES: ReadonlyMap<number, number> = new Map([[100, 20], [20, 4], [4, 1]])

/** Pages of each REST listing one comparison reads: 1,000 items. */
const ACTIVITY_PAGES_MAX = 10

/** Pages of reviews a comparison reads for one pull request. */
const PULL_REQUEST_REVIEW_PAGES_MAX = GITHUB_PULL_REQUEST_ACTIVITY_KIND_MAX / ACTIVITY_PAGE_SIZE

/** Pages of check suites a comparison reads for one pull request's head commit. */
const CHECK_SUITE_PAGES_MAX = GITHUB_PULL_REQUEST_ACTIVITY_KIND_MAX / ACTIVITY_PAGE_SIZE

/** A commit SHA: SHA-1, or SHA-256 in repositories that use it. */
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u

/** Pull requests whose branches one GraphQL request reads. */
const BRANCH_READ_BATCH = 100

/** Most top-level properties GitHub accepts in a `repository_dispatch` client payload. */
const DISPATCH_PAYLOAD_PROPERTIES_MAX = 10

/**
 * Statuses with which GitHub refuses a `repository_dispatch`: the App lacks the Contents write
 * permission (403), the installation no longer reads the repository (404), or the event is invalid (422).
 */
const DISPATCH_REJECTED_STATUSES: readonly number[] = [403, 404, 422]

/** How long the read-only permissions learned for an installation are used before learning them again. */
const READ_PERMISSIONS_RELEARN_MILLISECONDS = 6 * 60 * 60_000

/** Repository ID: a positive decimal integer. */
const NUMERIC_ID_PATTERN = /^[1-9][0-9]{0,19}$/u

/** `owner/repo`. */
const REPOSITORY_NAME_PATTERN = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/u

/** GraphQL selection of every field a snapshot needs (ADR 0079). */
const PULL_REQUEST_FRAGMENT = `
fragment PullRequestSnapshot on PullRequest {
  number title url state isDraft createdAt updatedAt mergedAt closedAt
  headRefName baseRefName headRefOid mergeable reviewDecision
  baseRepository { databaseId nameWithOwner }
  author { login }
  reviewRequests(first: 20) {
    nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } ... on Bot { login } ... on Mannequin { login } } }
  }
  latestOpinionatedReviews(first: 20) { nodes { state author { login } } }
  commits(last: 1) {
    nodes { commit { statusCheckRollup { state contexts(first: 50) {
      totalCount
      nodes { __typename ... on CheckRun { name conclusion } ... on StatusContext { context state } }
    } } } }
  }
}`

/** Performs an HTTP request; replaced in tests. */
export type GitHubFetch = (url: string, init: RequestInit) => Promise<Response>

/** Parsed GitHub response. */
type GitHubResponse = {
  /** HTTP status. */
  status: number
  /** Parsed JSON body, or `undefined` for an empty body. */
  body: unknown
}

/**
 * Reads GitHub with the deployment's GitHub App (ADR 0079): an RS256 App JWT lists installations
 * and mints installation tokens, and installation tokens read repositories with REST and GraphQL.
 *
 * Requests go only to `https://api.github.com`, refuse redirects, time out after 10 seconds, and
 * read at most 4 MiB. Tokens stay in memory for their lifetime minus five minutes and are never
 * logged. Read tokens carry every permission of the installation lowered to `read`, so the
 * Contents write that `repository_dispatch` needs is never in a cached token; each dispatch mints
 * its own token for that one repository and revokes it after use.
 */
export class GitHubAppHttpGateway implements GitHubAppGateway, GitHubActivityGateway, GitHubRepositoryDispatcher {
  /** App credentials. */
  private readonly credentials: GitHubAppCredentialSource

  /** HTTP client. */
  private readonly fetch: GitHubFetch

  /** Clock in milliseconds. */
  private readonly now: () => number

  /** Installation tokens by installation ID. */
  private readonly tokens = new Map<string, { token: string, expiresAt: number }>()
  /**
   * Read-only permissions of installations that can write, learned from an earlier mint, so a
   * later read token is minted with them directly instead of minting a token that can write first.
   */
  private readonly readPermissions = new Map<string, {
    /** Every permission of the installation, lowered to `read`. */
    permissions: Record<string, string>
    /** When they were learned, in epoch milliseconds. */
    learnedAt: number
  }>()

  /**
   * Creates the gateway.
   *
   * @param credentials - App credentials.
   * @param fetchImplementation - HTTP client.
   * @param now - Clock.
   */
  constructor(
    credentials: GitHubAppCredentialSource,
    fetchImplementation: GitHubFetch = (url, init) => fetch(url, init),
    now: () => number = Date.now,
  ) {
    this.credentials = credentials
    this.fetch = fetchImplementation
    this.now = now
  }

  /**
   * Lists the repositories of every installation.
   *
   * @returns Repositories and whether the listing stopped at its bound.
   */
  async listRepositories(): Promise<{ repositories: GitHubInstallationRepository[], incomplete: boolean }> {
    const credentials = await this.requireCredentials()
    const installations = await this.request('GET', `/app/installations?per_page=${INSTALLATIONS_MAX}`, { kind: 'app', credentials })
    if (installations.status !== 200 || !Array.isArray(installations.body)) throw unexpected('installations')
    let incomplete = installations.body.length >= INSTALLATIONS_MAX
    const repositories: GitHubInstallationRepository[] = []
    for (const installation of installations.body) {
      const installationId = isRecord(installation) ? readNumericId(installation.id) : undefined
      if (!installationId) throw unexpected('installation')
      for (let page = 1; page <= REPOSITORY_PAGES_MAX; page += 1) {
        const response = await this.request(
          'GET',
          `/installation/repositories?per_page=${PAGE_SIZE}&page=${page}`,
          { kind: 'installation', installationId },
        )
        if (response.status !== 200 || !isRecord(response.body) || !Array.isArray(response.body.repositories)) {
          throw unexpected('installation repositories')
        }
        for (const repository of response.body.repositories) {
          const parsed = parseRepository(repository, installationId)
          if (parsed) repositories.push(parsed)
        }
        const total = typeof response.body.total_count === 'number' ? response.body.total_count : 0
        if (response.body.repositories.length < PAGE_SIZE || page * PAGE_SIZE >= total) break
        if (page === REPOSITORY_PAGES_MAX) incomplete = true
      }
    }
    return { repositories, incomplete }
  }

  /**
   * Reads a repository's current name.
   *
   * @param reference - Installation and repository ID.
   * @returns `owner/repo`, or `null` when the installation cannot read the repository.
   */
  async readRepositoryName(reference: GitHubRepositoryReference): Promise<string | null> {
    if (!NUMERIC_ID_PATTERN.test(reference.repositoryId)) throw unexpected('repository ID')
    const response = await this.request('GET', `/repositories/${reference.repositoryId}`, {
      kind: 'installation',
      installationId: reference.installationId,
    }, [403, 404])
    if (response.status === 403 || response.status === 404) return null
    const parsed = parseRepository(response.body, reference.installationId)
    if (!parsed || parsed.repositoryId !== reference.repositoryId) throw unexpected('repository')
    return parsed.repository
  }

  /**
   * Reads which repository is called `owner/repo` now. A renamed repository's old name answers
   * with a redirect, which is not followed: only the current name counts.
   *
   * @param installationId - Installation to read through.
   * @param repository - `owner/repo`, in any case.
   * @returns The repository ID, or `null` when the installation reads no repository by that name.
   */
  async readRepositoryIdByName(installationId: string, repository: string): Promise<string | null> {
    const match = REPOSITORY_NAME_PATTERN.exec(repository)
    if (!match) return null
    const response = await this.request('GET', `/repos/${encodeURIComponent(match[1])}/${encodeURIComponent(match[2])}`, {
      kind: 'installation',
      installationId,
    }, [301, 302, 307, 403, 404], undefined, 'manual')
    if (response.status !== 200) return null
    const parsed = parseRepository(response.body, installationId)
    if (!parsed) throw unexpected('repository')
    return parsed.repository.toLowerCase() === repository.toLowerCase() ? parsed.repositoryId : null
  }

  /**
   * Reads pull requests by number with one GraphQL request.
   *
   * @param reference - Repository.
   * @param numbers - At most 20 numbers.
   * @param syncedAt - Read time.
   * @returns Snapshots and missing numbers.
   */
  async readPullRequests(
    reference: GitHubRepositoryReference,
    numbers: readonly number[],
    syncedAt: string,
  ): Promise<GitHubPullRequestReadResult> {
    if (
      numbers.length === 0 ||
      numbers.length > GITHUB_SYNC_JOB_MAX_NUMBERS ||
      numbers.some((number) => !Number.isSafeInteger(number) || number < 1)
    ) {
      throw unexpected('pull request numbers')
    }
    // The numbers are validated integers, so they are written into the query as aliases' arguments.
    const fields = numbers.map((number, index) => `pr${index}: pullRequest(number: ${number}) { ...PullRequestSnapshot }`).join('\n')
    const data = await this.graphql(
      reference,
      `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }${PULL_REQUEST_FRAGMENT}`,
      splitRepository(reference.repository),
      true,
    )
    const repository = requireRecord(data.repository, 'repository')
    const snapshots: GitHubPullRequestSnapshot[] = []
    const missing: number[] = []
    numbers.forEach((number, index) => {
      const node = repository[`pr${index}`]
      if (node === null || node === undefined) missing.push(number)
      else snapshots.push(parseNode(node, reference, syncedAt))
    })
    return { snapshots, missing }
  }

  /**
   * Reads the open pull requests whose head is a commit.
   *
   * @param reference - Repository.
   * @param sha - Commit SHA.
   * @param syncedAt - Read time.
   * @returns Snapshots.
   */
  async readCommitPullRequests(
    reference: GitHubRepositoryReference,
    sha: string,
    syncedAt: string,
  ): Promise<GitHubPullRequestSnapshot[]> {
    const data = await this.graphql(
      reference,
      `query($owner: String!, $name: String!, $sha: GitObjectID!) { repository(owner: $owner, name: $name) {
        object(oid: $sha) { ... on Commit { associatedPullRequests(first: 10) { nodes { ...PullRequestSnapshot } } } }
      } }${PULL_REQUEST_FRAGMENT}`,
      { ...splitRepository(reference.repository), sha },
      false,
    )
    const repository = requireRecord(data.repository, 'repository')
    const object = isRecord(repository.object) ? repository.object : {}
    // A commit pushed to a fork is also associated with pull requests of other repositories; only
    // this repository's pull requests are read, so one foreign node does not fail the whole job.
    return readNodes(object.associatedPullRequests)
      .filter((node) => isBaseRepository(node, reference.repositoryId))
      .map((node) => parseNode(node, reference, syncedAt))
      .filter((snapshot) => snapshot.state === 'open' && snapshot.headSha === sha)
  }

  /**
   * Reads open pull requests, most recently updated first.
   *
   * @param reference - Repository.
   * @param options - Base branch filter.
   * @param syncedAt - Read time.
   * @returns Snapshots and whether more exist.
   */
  async readOpenPullRequests(
    reference: GitHubRepositoryReference,
    options: { baseRef?: string },
    syncedAt: string,
  ): Promise<GitHubOpenPullRequestReadResult> {
    const snapshots: GitHubPullRequestSnapshot[] = []
    let after: string | null = null
    for (let page = 1; page <= OPEN_PULL_REQUESTS_PAGES_MAX; page += 1) {
      const data = await this.graphql(
        reference,
        `query($owner: String!, $name: String!, $base: String, $after: String) { repository(owner: $owner, name: $name) {
          pullRequests(states: OPEN, first: ${OPEN_PULL_REQUESTS_PAGE_SIZE}, after: $after, baseRefName: $base, orderBy: { field: UPDATED_AT, direction: DESC }) {
            pageInfo { hasNextPage endCursor } nodes { ...PullRequestSnapshot }
          }
        } }${PULL_REQUEST_FRAGMENT}`,
        { ...splitRepository(reference.repository), base: options.baseRef ?? null, after },
        false,
      )
      const repository = requireRecord(data.repository, 'repository')
      const connection = requireRecord(repository.pullRequests, 'pull requests')
      snapshots.push(...readNodes(connection).map((node) => parseNode(node, reference, syncedAt)))
      const pageInfo = isRecord(connection.pageInfo) ? connection.pageInfo : {}
      if (pageInfo.hasNextPage !== true) return { snapshots, incomplete: false }
      if (typeof pageInfo.endCursor !== 'string' || pageInfo.endCursor === '') {
        throw unexpected('pull request page cursor')
      }
      after = pageInfo.endCursor
    }
    return { snapshots, incomplete: true }
  }

  /**
   * Reads a repository's default branch.
   *
   * @param reference - Repository.
   * @returns The branch, or `null` when the installation cannot read the repository.
   */
  async readDefaultBranch(reference: GitHubRepositoryReference): Promise<string | null> {
    if (!NUMERIC_ID_PATTERN.test(reference.repositoryId)) throw unexpected('repository ID')
    const response = await this.request('GET', `/repositories/${reference.repositoryId}`, this.installation(reference), [403, 404])
    if (response.status !== 200) return null
    const branch = isRecord(response.body) ? response.body.default_branch : undefined
    if (typeof branch !== 'string' || branch.length === 0) throw unexpected('default branch')
    return branch
  }

  /**
   * Reads an issue or pull request. A number known to be a pull request is read from the pulls API
   * alone, which the Pull requests permission covers; any other number is read from the issues API
   * and, when it is a pull request, again from the pulls API for its branch.
   *
   * @param reference - Repository.
   * @param number - Number.
   * @param syncedAt - Read time.
   * @param options - What the delivery said the number is.
   * @param options.pullRequest - Whether the number is known to be a pull request.
   * @returns The item, or `null` when it is gone or was transferred.
   */
  async readIssue(
    reference: GitHubRepositoryReference,
    number: number,
    syncedAt: string,
    options: { pullRequest?: boolean } = {},
  ): Promise<GitHubActivityRead | null> {
    if (!options.pullRequest) {
      const response = await this.readItem(reference, `${repositoryPath(reference)}/issues/${number}`)
      if (response.status !== 200) return null
      if (!isRecord(response.body) || !isRecord(response.body.pull_request)) return parseGitHubIssue(response.body, reference, syncedAt)
    }
    const pull = await this.readItem(reference, `${repositoryPath(reference)}/pulls/${number}`)
    if (pull.status !== 200) return null
    requireSameRepository(pull.body, reference)
    return parseGitHubPullRequest(pull.body, reference, syncedAt)
  }

  /**
   * Sends one `repository_dispatch` event with the repository's installation token (ADR 0147). The
   * event goes to the name read for the repository ID just before: after a rename, the stored name
   * can belong to another repository. A rename between that read and the POST can make the POST
   * fail, which the caller records as a failed dispatch.
   *
   * @param reference - Repository ID and installation; the stored name is not used.
   * @param eventType - `event_type` the workflow filters on.
   * @param clientPayload - At most 10 string properties, none of them secret.
   * @param options - Latest time the POST may start.
   * @returns `owner/repo` the event went to.
   */
  async dispatchRepositoryEvent(
    reference: GitHubRepositoryReference,
    eventType: string,
    clientPayload: Readonly<Record<string, string>>,
    options: GitHubRepositoryDispatchOptions = {},
  ): Promise<string> {
    if (Object.keys(clientPayload).length > DISPATCH_PAYLOAD_PROPERTIES_MAX) {
      throw new GitHubIntegrationError('invalid-input', 'GitHubDispatchPayloadInvalid', 'The dispatch payload has too many properties.')
    }
    // Each step before the POST stops waiting at the deadline, so a slow read cannot use up the
    // time the caller keeps to record the outcome.
    const repository = await this.beforeSendDeadline(() => this.readRepositoryName(reference), options.sendBefore)
    if (repository === null) {
      throw new GitHubIntegrationError('unavailable', 'GitHubDispatchRejected', 'The installation cannot read the repository to dispatch to.', {
        retryable: false,
      })
    }
    // The only token that can write: this repository, Contents write, and nothing else.
    const token = await this.beforeSendDeadline(
      () => this.mintInstallationToken(reference.installationId, {
        repository_ids: [Number(reference.repositoryId)],
        permissions: { contents: 'write', metadata: 'read' },
      }),
      options.sendBefore,
      // A token minted after the deadline is revoked without being used.
      (late) => { void this.revokeInstallationToken(late.token) },
    )
    let response: GitHubResponse
    try {
      // Starting the POST later could leave the caller no time to record whether GitHub took it.
      if (options.sendBefore !== undefined && this.now() > options.sendBefore.getTime()) throw createDispatchNotSentError()
      response = await this.request(
        'POST',
        `${repositoryPath({ ...reference, repository })}/dispatches`,
        { kind: 'token', token: token.token },
        DISPATCH_REJECTED_STATUSES,
        { event_type: eventType, client_payload: clientPayload },
      )
    } finally {
      // Not awaited, so a slow revocation cannot keep the caller from confirming an event GitHub
      // took. Revoking never throws, and a token left unrevoked expires within the hour.
      void this.revokeInstallationToken(token.token)
    }
    if (DISPATCH_REJECTED_STATUSES.includes(response.status)) {
      throw new GitHubIntegrationError('unavailable', 'GitHubDispatchRejected', `GitHub refused the repository dispatch (${response.status}).`, {
        retryable: false,
      })
    }
    if (response.status !== 204) throw unexpected('repository dispatch response')
    return repository
  }

  /**
   * Runs one step before a dispatch's POST, but does not start it once the time the POST may
   * start has passed, and stops waiting for it at that time.
   *
   * @param start - Starts the step.
   * @param sendBefore - Latest time the POST may start, if any.
   * @param discard - Releases what the step yields when it finishes after the deadline.
   * @returns What the step yields.
   * @throws GitHubIntegrationError `GitHubDispatchNotSent` once the deadline passes first.
   */
  private async beforeSendDeadline<T>(
    start: () => Promise<T>,
    sendBefore: Date | undefined,
    discard?: (late: T) => void,
  ): Promise<T> {
    if (sendBefore === undefined) return await start()
    // A step started after the deadline could only mint a token that is never used.
    if (this.now() > sendBefore.getTime()) throw createDispatchNotSentError()
    const step = start()
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(createDispatchNotSentError()), Math.max(0, sendBefore.getTime() - this.now()))
    })
    try {
      return await Promise.race([step, deadline])
    } catch (error) {
      if (error instanceof GitHubIntegrationError && error.code === 'GitHubDispatchNotSent') {
        void step.then((late) => discard?.(late), () => undefined)
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Reads one item of a repository, answering a gone item with its status. A 301 counts as gone
   * (the item was transferred) only once the repository is read again with the name the read used:
   * when the repository was renamed in between, or its name cannot be read, the read fails to be
   * retried, so neither a rename nor an unreadable repository removes a copy.
   *
   * @param reference - Repository, with the name the read uses.
   * @param path - Path and query of the item.
   * @returns Status and parsed body.
   */
  private async readItem(reference: GitHubRepositoryReference, path: string): Promise<GitHubResponse> {
    const response = await this.request('GET', path, this.installation(reference), GONE_STATUSES, undefined, 'manual')
    if (response.status !== 301) return response
    const name = await this.readRepositoryName(reference)
    if (name === null) {
      throw new GitHubIntegrationError('unavailable', 'GitHubRepositoryUnreadable', 'The GitHub repository could not be read to confirm a moved item.', {
        retryable: true,
      })
    }
    if (name.toLowerCase() !== reference.repository.toLowerCase()) {
      throw new GitHubIntegrationError('unavailable', 'GitHubRepositoryRenamed', 'The GitHub repository was renamed during the read.', {
        retryable: true,
      })
    }
    return response
  }

  /**
   * Reads an issue comment or a pull request review comment.
   *
   * @param reference - Repository.
   * @param commentType - Which kind.
   * @param commentId - Comment ID.
   * @param syncedAt - Read time.
   * @returns The item, or `null` when it is gone.
   */
  async readComment(
    reference: GitHubRepositoryReference,
    commentType: GitHubCommentType,
    commentId: string,
    syncedAt: string,
  ): Promise<GitHubActivityRead | null> {
    if (!NUMERIC_ID_PATTERN.test(commentId)) throw unexpected('comment ID')
    const collection = commentType === 'comment' ? 'issues' : 'pulls'
    const response = await this.request('GET', `${repositoryPath(reference)}/${collection}/comments/${commentId}`, this.installation(reference), COMMENT_GONE_STATUSES, undefined, 'manual')
    return response.status === 200 ? parseGitHubComment(response.body, commentType, reference, syncedAt) : null
  }

  /**
   * Reads a pull request review.
   *
   * @param reference - Repository.
   * @param number - Pull request number.
   * @param reviewId - Review ID.
   * @param syncedAt - Read time.
   * @returns The item, or `null` when it is gone.
   */
  async readReview(reference: GitHubRepositoryReference, number: number, reviewId: string, syncedAt: string): Promise<GitHubActivityRead | null> {
    if (!NUMERIC_ID_PATTERN.test(reviewId)) throw unexpected('review ID')
    const response = await this.readItem(reference, `${repositoryPath(reference)}/pulls/${number}/reviews/${reviewId}`)
    return response.status === 200 ? parseGitHubReview(response.body, number, reference, syncedAt) : null
  }

  /**
   * Reads a check suite.
   *
   * @param reference - Repository.
   * @param checkSuiteId - Check suite ID.
   * @param syncedAt - Read time.
   * @returns The item, or `null` when it is gone.
   */
  async readCheckSuite(reference: GitHubRepositoryReference, checkSuiteId: string, syncedAt: string): Promise<GitHubActivityRead | null> {
    if (!NUMERIC_ID_PATTERN.test(checkSuiteId)) throw unexpected('check suite ID')
    const response = await this.readItem(reference, `${repositoryPath(reference)}/check-suites/${checkSuiteId}`)
    return response.status === 200 ? parseGitHubCheckSuite(response.body, reference, syncedAt) : null
  }

  /**
   * Reads the reviews of a pull request, up to {@link PULL_REQUEST_REVIEW_PAGES_MAX} pages, and the
   * check suites of its head commit, up to {@link CHECK_SUITE_PAGES_MAX} pages. A failed check suite
   * read is returned beside the reviews, so they are stored all the same.
   *
   * @param reference - Repository.
   * @param number - Pull request number.
   * @param syncedAt - Read time.
   * @returns The reviews and check suites, or none when the pull request is gone, and the check
   *   suite read's failure.
   */
  async listPullRequestActivity(reference: GitHubRepositoryReference, number: number, syncedAt: string): Promise<GitHubPullRequestActivityRead> {
    if (!Number.isSafeInteger(number) || number < 1) throw unexpected('pull request number')
    const pull = await this.readItem(reference, `${repositoryPath(reference)}/pulls/${number}`)
    if (pull.status !== 200) return { items: [] }
    requireSameRepository(pull.body, reference)
    const head = isRecord(pull.body) && isRecord(pull.body.head) ? pull.body.head.sha : undefined
    if (typeof head !== 'string' || !COMMIT_SHA_PATTERN.test(head)) throw unexpected('pull request head')
    const items: GitHubActivityRead[] = []
    for (let page = 1; page <= PULL_REQUEST_REVIEW_PAGES_MAX; page += 1) {
      const entries = await this.readListingPage(reference, `/pulls/${number}/reviews?`, page, ACTIVITY_PAGE_SIZE)
      items.push(...entries.map((entry) => parseGitHubReview(entry, number, reference, syncedAt)))
      if (entries.length < ACTIVITY_PAGE_SIZE) break
    }
    try {
      for (let page = 1; page <= CHECK_SUITE_PAGES_MAX; page += 1) {
        const suites = await this.request(
          'GET',
          `${repositoryPath(reference)}/commits/${head}/check-suites?per_page=${ACTIVITY_PAGE_SIZE}&page=${page}`,
          this.installation(reference),
        )
        if (!isRecord(suites.body) || !Array.isArray(suites.body.check_suites)) throw unexpected('check suites')
        const entries: unknown[] = suites.body.check_suites
        items.push(...entries.map((entry) => parseGitHubCheckSuite(entry, reference, syncedAt)))
        if (entries.length < ACTIVITY_PAGE_SIZE) break
      }
    } catch (failure) {
      return { items, failure, head }
    }
    return { items, head }
  }

  /**
   * Reads commits by SHA with one GraphQL request.
   *
   * @param reference - Repository.
   * @param branch - Branch they were pushed to.
   * @param shas - At most 20 SHAs.
   * @param syncedAt - Read time.
   * @returns The commits GitHub returned.
   */
  async readCommits(reference: GitHubRepositoryReference, branch: string, shas: readonly string[], syncedAt: string): Promise<GitHubActivityRead[]> {
    if (shas.length === 0) return []
    if (shas.length > GITHUB_SYNC_JOB_MAX_NUMBERS) throw unexpected('commit count')
    const fields = shas.map((_, index) => `c${index}: object(oid: $c${index}) { ... on Commit { oid message url committedDate author { user { login } } } }`)
    const variables = shas.map((_, index) => `$c${index}: GitObjectID!`)
    const data = await this.graphql(
      reference,
      `query($owner: String!, $name: String!, ${variables.join(', ')}) { repository(owner: $owner, name: $name) { ${fields.join(' ')} } }`,
      { ...splitRepository(reference.repository), ...Object.fromEntries(shas.map((sha, index) => [`c${index}`, sha])) },
      true,
    )
    const repository = requireRecord(data.repository, 'repository')
    return shas
      .map((_, index) => parseGitHubCommit(repository[`c${index}`], branch, reference, syncedAt))
      .filter((commit) => commit !== undefined)
  }

  /**
   * Reads a document file of a branch from the blob its tree lists.
   *
   * @param reference - Repository.
   * @param branch - Branch the tree was read from, which the document's link names.
   * @param path - File path.
   * @param syncedAt - Read time.
   * @param blobSha - Blob SHA the tree lists at the path.
   * @returns The document, or whether the blob is gone or was read and rejected as too large or not UTF-8 text.
   */
  async readDocument(
    reference: GitHubRepositoryReference,
    branch: string,
    path: string,
    syncedAt: string,
    blobSha: string,
  ): Promise<GitHubDocumentReadResult> {
    // The blob the tree listed is read, not the path on the branch: a push in between, or a file
    // replaced by a symbolic link, whose path the contents API answers with the target's body,
    // cannot put other content under the path.
    const response = await this.readItem(reference, `${repositoryPath(reference)}/git/blobs/${encodeURIComponent(blobSha)}`).catch((error: unknown) => {
      // A blob too large to read is past the size bound; it is remembered, so it is not read again.
      if (error instanceof GitHubIntegrationError && error.code === 'GitHubResponseTooLarge') return null
      throw error
    })
    if (response === null) return { kind: 'rejected', blobSha }
    if (response.status !== 200) return { kind: 'gone' }
    const read = parseGitHubBlobDocument(response.body, path, blobSha, branch, reference, syncedAt)
    if (!read) return { kind: 'rejected', blobSha }
    // A blob has no change time; the read time would date every document of a newly linked
    // repository today, so the last commit that touched the path dates it instead.
    const changedAt = await this.readLastCommitTime(reference, branch, path)
    return { kind: 'document', read: changedAt === undefined ? read : { ...read, updatedAt: changedAt } }
  }

  /**
   * Reads when the last commit that touched a path on a branch was committed.
   *
   * @param reference - Repository.
   * @param branch - Branch.
   * @param path - File path.
   * @returns The ISO commit time, or `undefined` when GitHub names none, such as for a branch
   *   renamed after the tree was read.
   */
  private async readLastCommitTime(reference: GitHubRepositoryReference, branch: string, path: string): Promise<string | undefined> {
    const query = new URLSearchParams({ sha: branch, path, per_page: '1' })
    const response = await this.request('GET', `${repositoryPath(reference)}/commits?${query.toString()}`, this.installation(reference), [404, 409])
    return response.status === 200 ? parseGitHubLastCommitTime(response.body) : undefined
  }

  /**
   * Lists the blob files of a branch with one recursive tree read.
   *
   * @param reference - Repository.
   * @param branch - Branch.
   * @returns Files, and whether the tree was cut, by GitHub or because it is too large to read.
   */
  async listFiles(reference: GitHubRepositoryReference, branch: string): Promise<{ files: GitHubRepositoryFile[], truncated: boolean }> {
    const response = await this.request(
      'GET',
      `${repositoryPath(reference)}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
      this.installation(reference),
      [404, 409],
    ).catch((error: unknown) => {
      // A tree too large to read is reported as cut, so the rest of the comparison still finishes
      // and documents keep following push webhooks; retrying the same read would never succeed.
      if (error instanceof GitHubIntegrationError && error.code === 'GitHubResponseTooLarge') return null
      throw error
    })
    if (response === null) return { files: [], truncated: true }
    if (response.status === 200) return parseGitHubTree(response.body)
    // A missing branch (404) was renamed or removed after it was read. GitHub answers 409 for an
    // empty repository but also for one it cannot serve for now, and the two cannot be told apart,
    // so neither listing says anything about the documents: both are reported as cut, which
    // removes no copy.
    return { files: [], truncated: true }
  }

  /**
   * Looks up paths in one tree of a branch: reads the branch's root level, then, by SHA, only the
   * directories on the paths' way, so every level comes from the same tree and a repository whose
   * recursive tree is cut still answers for the paths. At most {@link GITHUB_TREE_LEVEL_READS_MAX}
   * levels are read; paths under the others are unconfirmed.
   *
   * @param reference - Repository.
   * @param branch - Branch.
   * @param paths - Paths to look up.
   * @returns Regular files with their blobs, and the paths a cut, too large, or gone level could not answer for.
   */
  async findFiles(reference: GitHubRepositoryReference, branch: string, paths: readonly string[]): Promise<GitHubFileLookup> {
    const levels = new Map<string, Promise<TreeLevel | null>>()
    /**
     * Reads one tree level once per lookup.
     *
     * @param treeish - Branch or tree SHA, encoded for the URL.
     * @returns The level, or `null` when it cannot answer.
     */
    const level = (treeish: string): Promise<TreeLevel | null> => {
      const known = levels.get(treeish)
      if (known !== undefined) return known
      // Past the bound, a level is not read and answers for nothing, so a push of documents in
      // many directories stays within the worker's time; the paths it leaves are unconfirmed.
      if (levels.size >= GITHUB_TREE_LEVEL_READS_MAX) return Promise.resolve(null)
      const read = this.readTreeLevel(reference, treeish)
      levels.set(treeish, read)
      return read
    }
    /**
     * Follows one path down the tree.
     *
     * @param path - Path.
     * @returns The file; `absent` when the path is no regular file of the tree; or `unknown`.
     */
    const lookup = async (path: string): Promise<GitHubRepositoryFile | 'absent' | 'unknown'> => {
      const names = path.split('/')
      let current = await level(encodeURIComponent(branch))
      for (const [index, name] of names.entries()) {
        if (current === null) return 'unknown'
        const entry = current.entries.get(name)
        // A name a cut level lacks may still be there; one a complete level lacks is not.
        if (entry === undefined) return current.truncated ? 'unknown' : 'absent'
        if (index === names.length - 1) return entry.kind === 'file' ? { path, blobSha: entry.sha } : 'absent'
        if (entry.kind !== 'directory') return 'absent'
        current = await level(encodeURIComponent(entry.sha))
      }
      return 'absent'
    }
    const files: GitHubRepositoryFile[] = []
    const unconfirmed: string[] = []
    for (const path of paths) {
      const found = await lookup(path)
      if (found === 'unknown') unconfirmed.push(path)
      else if (found !== 'absent') files.push(found)
    }
    return { files, unconfirmed }
  }

  /**
   * Reads one level of a tree.
   *
   * @param reference - Repository.
   * @param treeish - Branch or tree SHA, encoded for the URL.
   * @returns The level; or `null` when the level is too large to read, gone (a branch renamed or
   *   removed after it was read), or refused with 409, which GitHub answers both for an empty
   *   repository and for one it cannot serve for now.
   */
  private async readTreeLevel(reference: GitHubRepositoryReference, treeish: string): Promise<TreeLevel | null> {
    const response = await this.request('GET', `${repositoryPath(reference)}/git/trees/${treeish}`, this.installation(reference), [404, 409])
      .catch((error: unknown) => {
        if (error instanceof GitHubIntegrationError && error.code === 'GitHubResponseTooLarge') return null
        throw error
      })
    if (response === null || response.status !== 200) return null
    return parseGitHubTreeLevel(response.body)
  }

  /**
   * Lists the issues and pull requests updated since a time, and names the branch of each listed
   * pull request by reading those pull requests by number, because the issues API omits it.
   *
   * @param reference - Repository.
   * @param since - Lower bound.
   * @param syncedAt - Read time.
   * @param firstPage - Page to start at.
   * @param options - Listing limits.
   * @returns Items, least recently updated first.
   */
  async listUpdatedIssues(
    reference: GitHubRepositoryReference,
    since: string,
    syncedAt: string,
    firstPage = 1,
    options: GitHubListingOptions = {},
  ): Promise<GitHubActivityListResult> {
    // Each page's branches are read with the page, so a caller short of time stops after a whole
    // page rather than after every page has waited for its branches.
    return this.listPages(reference, `/issues?state=all&sort=updated&direction=asc&since=${encodeURIComponent(since)}`,
      (item) => parseGitHubIssue(item, reference, syncedAt), firstPage, options, (items) => this.addPullRequestBranches(reference, items))
  }

  /**
   * Names the branch of each listed pull request by reading those pull requests by number.
   *
   * @param reference - Repository.
   * @param items - Items of one listing page.
   * @returns The items, pull requests with their branches.
   */
  private async addPullRequestBranches(reference: GitHubRepositoryReference, items: GitHubActivityRead[]): Promise<GitHubActivityRead[]> {
    const numbers = items.flatMap((item) => (item.kind === 'pull-request' && item.branch === undefined && item.number !== undefined ? [item.number] : []))
    if (numbers.length === 0) return items
    const branches = await this.readPullRequestBranches(reference, numbers)
    return items.map((item) => {
      const branch = item.kind === 'pull-request' && item.branch === undefined && item.number !== undefined ? branches.get(item.number) : undefined
      return branch === undefined ? item : { ...item, branch }
    })
  }

  /**
   * Reads the head branches of pull requests by number, {@link BRANCH_READ_BATCH} per GraphQL
   * request, so every pull request a listing returned gets its branch whatever the window holds.
   *
   * @param reference - Repository.
   * @param numbers - Pull request numbers.
   * @returns Branch by pull request number; a pull request GitHub no longer shows is left out.
   */
  private async readPullRequestBranches(reference: GitHubRepositoryReference, numbers: readonly number[]): Promise<Map<number, string>> {
    const branches = new Map<number, string>()
    const unique = [...new Set(numbers)].filter((number) => Number.isSafeInteger(number) && number > 0)
    for (let index = 0; index < unique.length; index += BRANCH_READ_BATCH) {
      const batch = unique.slice(index, index + BRANCH_READ_BATCH)
      // The numbers are validated integers, so they are written into the query as aliases' arguments.
      const fields = batch.map((number, position) => `pr${position}: pullRequest(number: ${number}) { headRefName }`).join('\n')
      const data = await this.graphql(
        reference,
        `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`,
        splitRepository(reference.repository),
        true,
      )
      const repository = requireRecord(data.repository, 'repository')
      batch.forEach((number, position) => {
        const node = repository[`pr${position}`]
        if (isRecord(node) && typeof node.headRefName === 'string' && node.headRefName.length > 0) branches.set(number, node.headRefName)
      })
    }
    return branches
  }

  /**
   * Lists the comments of one kind updated since a time.
   *
   * @param reference - Repository.
   * @param commentType - Which kind.
   * @param since - Lower bound.
   * @param syncedAt - Read time.
   * @param firstPage - Page to start at.
   * @param options - Listing limits.
   * @returns Items, least recently updated first.
   */
  async listUpdatedComments(
    reference: GitHubRepositoryReference,
    commentType: GitHubCommentType,
    since: string,
    syncedAt: string,
    firstPage = 1,
    options: GitHubListingOptions = {},
  ): Promise<GitHubActivityListResult> {
    const collection = commentType === 'comment' ? 'issues' : 'pulls'
    return this.listPages(reference, `/${collection}/comments?sort=updated&direction=asc&since=${encodeURIComponent(since)}`,
      (item) => parseGitHubComment(item, commentType, reference, syncedAt), firstPage, options)
  }

  /**
   * Reads up to {@link ACTIVITY_PAGES_MAX} pages of a REST listing of the repository.
   *
   * @param reference - Repository.
   * @param pathAndQuery - Path under the repository and its query.
   * @param parse - Parser of one entry.
   * @param firstPage - Page to start at.
   * @param options - Listing limits; `continueWhile` can end the listing before a later page.
   * @param complete - Fills in what one page's items lack, read with that page.
   * @returns Items, whether more pages exist, the page that continues the listing, and the page size.
   */
  private async listPages(
    reference: GitHubRepositoryReference,
    pathAndQuery: string,
    parse: (item: unknown) => GitHubActivityRead,
    firstPage: number,
    options: GitHubListingOptions,
    complete: (items: GitHubActivityRead[]) => Promise<GitHubActivityRead[]> = async (items) => items,
  ): Promise<GitHubActivityListResult> {
    if (!Number.isSafeInteger(firstPage) || firstPage < 1) throw unexpected('listing page')
    const items: GitHubActivityRead[] = []
    for (let page = firstPage; page < firstPage + ACTIVITY_PAGES_MAX; page += 1) {
      // A caller short of time ends the listing here, cut off at this page.
      if (page > firstPage && options.continueWhile?.() === false) return { items, incomplete: true, nextPage: page, pageSize: ACTIVITY_PAGE_SIZE }
      const entries = await this.readListingPage(reference, pathAndQuery, page, ACTIVITY_PAGE_SIZE)
      items.push(...await complete(entries.map(parse)))
      if (entries.length < ACTIVITY_PAGE_SIZE) return { items, incomplete: false, pageSize: ACTIVITY_PAGE_SIZE }
    }
    return { items, incomplete: true, nextPage: firstPage + ACTIVITY_PAGES_MAX, pageSize: ACTIVITY_PAGE_SIZE }
  }

  /**
   * Reads one page of a REST listing. A page too large to read is read again as the smaller pages
   * that cover the same entries, so long bodies never stop a listing and its page numbers stay the
   * ones the cursor names.
   *
   * @param reference - Repository.
   * @param pathAndQuery - Path under the repository and its query.
   * @param page - Page number at this page size.
   * @param size - Entries per page.
   * @returns The page's raw entries.
   */
  private async readListingPage(reference: GitHubRepositoryReference, pathAndQuery: string, page: number, size: number): Promise<unknown[]> {
    try {
      const response = await this.request('GET', `${repositoryPath(reference)}${pathAndQuery}&per_page=${size}&page=${page}`, this.installation(reference))
      if (!Array.isArray(response.body)) throw unexpected('listing')
      return response.body
    } catch (error) {
      const smaller = SMALLER_ACTIVITY_PAGE_SIZES.get(size)
      if (!(error instanceof GitHubIntegrationError) || error.code !== 'GitHubResponseTooLarge' || smaller === undefined) throw error
      const parts = size / smaller
      const entries: unknown[] = []
      for (let part = (page - 1) * parts + 1; part <= page * parts; part += 1) {
        const read = await this.readListingPage(reference, pathAndQuery, part, smaller)
        entries.push(...read)
        if (read.length < smaller) break
      }
      return entries
    }
  }

  /**
   * Builds the installation authorization of a repository read.
   *
   * @param reference - Repository.
   * @returns The authorization.
   */
  private installation(reference: GitHubRepositoryReference): { kind: 'installation', installationId: string } {
    return { kind: 'installation', installationId: reference.installationId }
  }

  /**
   * Sends one GraphQL query with an installation token.
   *
   * @param reference - Repository whose installation authorizes the query.
   * @param query - Query text.
   * @param variables - Variables.
   * @param allowNotFound - Whether `NOT_FOUND` errors on individual fields are data (a missing pull request).
   * @returns The `data` object.
   */
  private async graphql(
    reference: GitHubRepositoryReference,
    query: string,
    variables: Record<string, unknown>,
    allowNotFound: boolean,
  ): Promise<Record<string, unknown>> {
    const response = await this.request('POST', '/graphql', {
      kind: 'installation',
      installationId: reference.installationId,
    }, [], { query, variables })
    if (response.status !== 200 || !isRecord(response.body)) throw unexpected('GraphQL response')
    const errors = Array.isArray(response.body.errors) ? response.body.errors : []
    const onlyMissingFields = allowNotFound && errors.every((error) =>
      isRecord(error) && error.type === 'NOT_FOUND' && Array.isArray(error.path) && error.path.length === 2)
    if (errors.length > 0 && !onlyMissingFields) {
      const types = errors.map((error) => (isRecord(error) && typeof error.type === 'string' ? error.type : 'UNKNOWN'))
      throw new GitHubIntegrationError('unavailable', 'GitHubGraphQLFailed', `GitHub GraphQL returned errors: ${types.slice(0, 5).join(', ')}.`, {
        retryable: !types.includes('NOT_FOUND'),
      })
    }
    return requireRecord(response.body.data, 'GraphQL data')
  }

  /**
   * Sends one request to the GitHub API.
   *
   * @param method - HTTP method.
   * @param path - Path and query under the API origin.
   * @param auth - App JWT or installation token.
   * @param allowedStatuses - Non-2xx statuses returned instead of thrown.
   * @param body - JSON body.
   * @param redirect - `manual` returns a redirect as its status (a transferred issue answers 301)
   *   instead of failing; redirects are never followed.
   * @returns Status and parsed body.
   */
  private async request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    auth:
      | { kind: 'app', credentials: GitHubAppCredentials }
      | { kind: 'installation', installationId: string }
      | { kind: 'token', token: string },
    allowedStatuses: readonly number[] = [],
    body?: unknown,
    redirect: 'error' | 'manual' = 'error',
  ): Promise<GitHubResponse> {
    const authorization = auth.kind === 'app'
      ? `Bearer ${createGitHubAppJwt(auth.credentials, this.now())}`
      : `token ${auth.kind === 'token' ? auth.token : await this.installationToken(auth.installationId)}`
    let response: Response
    try {
      response = await this.fetch(`${GITHUB_API_ORIGIN}${path}`, {
        method,
        redirect,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MILLISECONDS),
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: authorization,
          'User-Agent': 'mukuroji-github-app',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } catch (error) {
      throw new GitHubIntegrationError('unavailable', 'GitHubRequestFailed', 'The GitHub request failed.', { cause: error })
    }
    const text = await readBoundedText(response)
    if (response.status === 401 && auth.kind === 'installation') this.tokens.delete(auth.installationId)
    if (isRateLimited(response)) {
      throw new GitHubIntegrationError('unavailable', 'GitHubRateLimited', `GitHub rate limited the request (${response.status}).`, {
        retryable: true,
      })
    }
    if (!response.ok && !allowedStatuses.includes(response.status)) {
      throw new GitHubIntegrationError('unavailable', 'GitHubRequestRejected', `GitHub answered ${response.status}.`, {
        // A redirect not taken as an answer means the repository moved; a later read uses its new name.
        retryable: response.status === 429 || response.status >= 500 || response.status === 401 || response.status === 301,
      })
    }
    if (text.length === 0) return { status: response.status, body: undefined }
    try {
      return { status: response.status, body: JSON.parse(text) }
    } catch (error) {
      throw new GitHubIntegrationError('unavailable', 'GitHubResponseMalformed', 'GitHub returned invalid JSON.', { cause: error })
    }
  }

  /**
   * Returns a live installation token, minting a new one when needed.
   *
   * @param installationId - Installation.
   * @returns The token.
   */
  private async installationToken(installationId: string): Promise<string> {
    const cached = this.tokens.get(installationId)
    if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_SECONDS * 1000 > this.now()) return cached.token
    const minted = await this.mintReadToken(installationId)
    this.tokens.set(installationId, { token: minted.token, expiresAt: minted.expiresAt })
    return minted.token
  }

  /**
   * Mints a token that can only read. An installation that can write (Contents, for
   * repository_dispatch) gets a token with every permission lowered to `read`: directly once its
   * permissions are known, or else after one mint that reveals them, whose token is then revoked.
   *
   * @param installationId - Installation.
   * @returns The read token.
   */
  private async mintReadToken(installationId: string): Promise<MintedInstallationToken> {
    const known = this.readPermissions.get(installationId)
    // Learned again now and then, so a permission the installation gained is read too.
    if (known !== undefined && this.now() - known.learnedAt < READ_PERMISSIONS_RELEARN_MILLISECONDS) {
      try {
        return await this.mintInstallationToken(installationId, { permissions: known.permissions })
      } catch (error) {
        // The installation's permissions may have changed; learn them again from a full mint.
        if (!(error instanceof GitHubIntegrationError) || error.retryable) throw error
        this.readPermissions.delete(installationId)
      }
    }
    const granted = await this.mintInstallationToken(installationId, undefined)
    const readPermissions = toReadOnlyPermissions(granted.permissions)
    if (readPermissions === undefined) return granted
    this.readPermissions.set(installationId, { permissions: readPermissions, learnedAt: this.now() })
    try {
      return await this.mintInstallationToken(installationId, { permissions: readPermissions })
    } finally {
      // Revoked even when the read token could not be minted, and not awaited, so reads do not wait
      // on it; revoking never throws, and a token left unrevoked expires within the hour.
      void this.revokeInstallationToken(granted.token)
    }
  }

  /**
   * Mints an installation token, narrowed to some repositories and permissions when asked.
   *
   * @param installationId - Installation.
   * @param scope - `repository_ids` and `permissions` of the token; undefined for the installation's own.
   * @returns The token, when it expires, and the permissions GitHub granted it.
   */
  private async mintInstallationToken(
    installationId: string,
    scope: Readonly<Record<string, unknown>> | undefined,
  ): Promise<MintedInstallationToken> {
    if (!NUMERIC_ID_PATTERN.test(installationId)) throw unexpected('installation ID')
    const credentials = await this.requireCredentials()
    const response = await this.request(
      'POST', `/app/installations/${installationId}/access_tokens`, { kind: 'app', credentials }, [], scope,
    )
    const token = isRecord(response.body) ? response.body.token : undefined
    const expiresAt = isRecord(response.body) && typeof response.body.expires_at === 'string'
      ? Date.parse(response.body.expires_at)
      : Number.NaN
    if (response.status !== 201 || typeof token !== 'string' || token.length === 0 || !Number.isFinite(expiresAt)) {
      throw unexpected('installation token')
    }
    const permissions = isRecord(response.body) && isRecord(response.body.permissions) ? response.body.permissions : {}
    return { token, expiresAt, permissions }
  }

  /**
   * Revokes an installation token that is no longer used. A failure is logged and left to the
   * token's one-hour expiry.
   *
   * @param token - Token to revoke.
   */
  private async revokeInstallationToken(token: string): Promise<void> {
    try {
      await this.request('DELETE', '/installation/token', { kind: 'token', token }, [401])
    } catch (error) {
      console.warn('Revoking a GitHub installation token failed.', {
        error: error instanceof GitHubIntegrationError ? error.code : 'unknown',
      })
    }
  }

  /**
   * Reads the credentials or fails when the App is not configured.
   *
   * @returns The credentials.
   */
  private async requireCredentials(): Promise<GitHubAppCredentials> {
    const credentials = await this.credentials.read()
    if (!credentials) {
      throw new GitHubIntegrationError('not-configured', 'GitHubAppNotConfigured', 'No GitHub App is configured for this deployment.')
    }
    return credentials
  }
}

/** An installation token as GitHub minted it. */
type MintedInstallationToken = {
  /** The token. */
  token: string
  /** Expiry in epoch milliseconds. */
  expiresAt: number
  /** Permissions GitHub granted the token, by name. */
  permissions: Readonly<Record<string, unknown>>
}

/** Permissions a token can only hold at `write`, which the installation-token API refuses to mint at `read`. */
const WRITE_ONLY_APP_PERMISSIONS: ReadonlySet<string> = new Set(['workflows', 'profile'])

/**
 * Lowers every permission an installation token was granted to `read`, leaving out those that
 * have no read level, so a read token holds none of them.
 *
 * @param permissions - Permissions of the token, as GitHub answered them.
 * @returns The read-only permissions, or undefined when none of them can write.
 */
function toReadOnlyPermissions(permissions: Readonly<Record<string, unknown>>): Record<string, string> | undefined {
  const entries = Object.entries(permissions)
  if (!entries.some(([, level]) => level === 'write' || level === 'admin')) return undefined
  return Object.fromEntries(entries.flatMap(([name]) => WRITE_ONLY_APP_PERMISSIONS.has(name) ? [] : [[name, 'read']]))
}

/**
 * Creates the RS256 JWT that authenticates as the App for up to nine minutes.
 *
 * `iat` is a minute in the past to absorb clock drift, as GitHub recommends.
 *
 * @param credentials - App ID and private key.
 * @param nowMilliseconds - Current time.
 * @returns The JWT.
 */
export function createGitHubAppJwt(credentials: Pick<GitHubAppCredentials, 'appId' | 'privateKey'>, nowMilliseconds: number): string {
  const now = Math.floor(nowMilliseconds / 1000)
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = base64Url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: credentials.appId }))
  const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(credentials.privateKey)
  return `${header}.${payload}.${signature.toString('base64url')}`
}

/**
 * Encodes text as base64url.
 *
 * @param text - Text.
 * @returns The encoding.
 */
function base64Url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url')
}

/**
 * Tells whether GitHub refused a request for its primary or secondary rate limit.
 *
 * GitHub answers either limit with 403 or 429 and marks it with `retry-after` or
 * `x-ratelimit-remaining: 0`; a plain 403 is a permission refusal instead.
 *
 * @param response - Response.
 * @returns Whether the response is a rate limit refusal.
 */
function isRateLimited(response: Response): boolean {
  if (response.status !== 403 && response.status !== 429) return false
  return response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0'
}

/**
 * Reads a response body up to a byte limit, cancelling the read once it is exceeded.
 *
 * @param response - Response.
 * @param maxBytes - Largest body accepted; {@link RESPONSE_MAX_BYTES} by default.
 * @returns The text.
 */
export async function readBoundedText(response: Response, maxBytes: number = RESPONSE_MAX_BYTES): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    let chunk: Awaited<ReturnType<typeof reader.read>>
    try {
      chunk = await reader.read()
    } catch (error) {
      throw new GitHubIntegrationError('unavailable', 'GitHubRequestFailed', 'The GitHub response could not be read.', { cause: error })
    }
    const { done, value } = chunk
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw new GitHubIntegrationError('unavailable', 'GitHubResponseTooLarge', 'The GitHub response is too large.', { retryable: false })
    }
    chunks.push(value)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

/**
 * Parses one repository of a REST listing.
 *
 * @param value - REST repository object.
 * @param installationId - Installation it was read through.
 * @returns The repository, or `undefined` when it is malformed.
 */
function parseRepository(value: unknown, installationId: string): GitHubInstallationRepository | undefined {
  if (!isRecord(value)) return undefined
  const repositoryId = readNumericId(value.id)
  if (!repositoryId || typeof value.full_name !== 'string' || !REPOSITORY_NAME_PATTERN.test(value.full_name)) return undefined
  return { installationId, repositoryId, repository: value.full_name, private: value.private === true }
}

/**
 * Confirms that a pull request read by the repository's name belongs to the linked repository: a
 * name the job read through the repository ID can be given to another repository by a rename
 * before the read, and a copy stamped with the link's ID must not hold that repository's item.
 *
 * @param value - Pull request object.
 * @param reference - Repository the read used.
 * @throws GitHubIntegrationError A retryable `GitHubRepositoryRenamed` when the base repository is
 *   another one, so the job reads the name again.
 */
function requireSameRepository(value: unknown, reference: GitHubRepositoryReference): void {
  const base = isRecord(value) && isRecord(value.base) && isRecord(value.base.repo) ? value.base.repo.id : undefined
  if (typeof base !== 'number' || !Number.isSafeInteger(base)) throw unexpected('pull request base repository')
  if (String(base) !== reference.repositoryId) {
    throw new GitHubIntegrationError('unavailable', 'GitHubRepositoryRenamed', 'The GitHub repository name now names another repository.', {
      retryable: true,
    })
  }
}

/**
 * Builds the REST path of a repository.
 *
 * @param reference - Repository with a validated `owner/repo`.
 * @returns `/repos/<owner>/<repo>`.
 */
function repositoryPath(reference: GitHubRepositoryReference): string {
  const { owner, name } = splitRepository(reference.repository)
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
}

/**
 * Splits `owner/repo` into GraphQL variables.
 *
 * @param repository - `owner/repo`.
 * @returns Owner and name.
 */
function splitRepository(repository: string): { owner: string, name: string } {
  const match = REPOSITORY_NAME_PATTERN.exec(repository)
  if (!match) throw unexpected('repository name')
  return { owner: match[1], name: match[2] }
}

/**
 * Parses one pull request node, classifying a malformed node as a GitHub failure.
 *
 * @param node - GraphQL node.
 * @param reference - Repository it must belong to.
 * @param syncedAt - Read time.
 * @returns The snapshot.
 */
function parseNode(node: unknown, reference: GitHubRepositoryReference, syncedAt: string): GitHubPullRequestSnapshot {
  try {
    return parseGitHubPullRequestNode(node, reference, syncedAt)
  } catch (error) {
    throw new GitHubIntegrationError('unavailable', 'GitHubResponseMalformed', 'GitHub returned an unexpected pull request.', {
      cause: error,
      retryable: false,
    })
  }
}

/**
 * Tells whether a GraphQL pull request node belongs to the given repository.
 *
 * @param node - Untrusted node.
 * @param repositoryId - Numeric repository ID.
 * @returns Whether its base repository has that ID.
 */
function isBaseRepository(node: unknown, repositoryId: string): boolean {
  return isRecord(node) && isRecord(node.baseRepository) && readNumericId(node.baseRepository.databaseId) === repositoryId
}

/**
 * Reads the `nodes` of a GraphQL connection.
 *
 * @param value - Connection.
 * @returns The nodes.
 */
function readNodes(value: unknown): unknown[] {
  return isRecord(value) && Array.isArray(value.nodes) ? value.nodes : []
}

/**
 * Reads a GitHub numeric ID as a decimal string.
 *
 * @param value - Candidate.
 * @returns The ID, or `undefined`.
 */
function readNumericId(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? String(value) : undefined
}

/**
 * Requires an object.
 *
 * @param value - Candidate.
 * @param label - Name for the error.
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
 * Builds the error of an unexpected GitHub answer.
 *
 * @param label - What was unexpected.
 * @returns The error.
 */
function unexpected(label: string): GitHubIntegrationError {
  return new GitHubIntegrationError('unavailable', 'GitHubResponseMalformed', `GitHub returned an unexpected ${label}.`, { retryable: false })
}
