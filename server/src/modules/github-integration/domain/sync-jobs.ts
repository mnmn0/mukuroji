import { GITHUB_REPOSITORY_ID_PATTERN } from '@mukuroji/contracts'

/** Most pull request numbers one sync job names. */
export const GITHUB_SYNC_JOB_MAX_NUMBERS = 20

/** Attempts a job makes while GitHub has not finished computing the merge conflict state. */
export const GITHUB_SYNC_JOB_MAX_ATTEMPTS = 4

/** `owner/repo` of a GitHub repository. */
const REPOSITORY_NAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/u

/** Commit SHA GitHub reports: 40 (SHA-1) or 64 (SHA-256) hexadecimal digits. */
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u

/** Installation ID: a positive decimal integer. */
const INSTALLATION_ID_PATTERN = /^[1-9][0-9]{0,19}$/u

/** Branch names longer than this are not synchronized. */
const BRANCH_NAME_MAX_LENGTH = 255

/** Most commits one push job reads (ADR 0112). */
export const GITHUB_PUSH_JOB_MAX_COMMITS = 20

/** Most commits read from one push: GitHub sends at most 2,048 in a push delivery. */
const GITHUB_PUSH_MAX_COMMITS = 2_048

/** Most jobs one fan-out job queues: the jobs of a push with the most commits, and a few more. */
const GITHUB_FAN_OUT_MAX_JOBS = 110

/** Most changed files one push job reads (ADR 0112): few enough to read within the worker's timeout, two jobs to a batch. */
export const GITHUB_PUSH_JOB_MAX_PATHS = 10

/**
 * Most changed files read from one push, split into jobs of {@link GITHUB_PUSH_JOB_MAX_PATHS}: the
 * webhook does not know the link's patterns, so it carries every possible document up to this
 * bound and the worker filters them. Fifty jobs fit in a fan-out beside the commit jobs, as the
 * commit and path parts share jobs.
 */
const GITHUB_PUSH_MAX_PATHS = 500

/**
 * Most bytes the changed files of one push take as JSON: the push's jobs go to the queue as one
 * fan-out message, which SQS caps at 1 MiB, beside up to 2,048 commit SHAs.
 */
const GITHUB_PUSH_MAX_PATH_BYTES = 512 * 1_024

/** Longest file path a push job carries. */
const FILE_PATH_MAX_LENGTH = 1_024

/** File extensions a push job considers as possible documents; the worker applies the link's patterns. */
const DOCUMENT_EXTENSION_PATTERN = /\.(?:md|mdx|markdown|txt|adoc|rst)$/iu

/** Repository a sync job reads, as the signed webhook named it. */
export type GitHubSyncJobRepository = {
  /** GitHub App installation the delivery came from. */
  installationId: string
  /** GitHub's numeric repository ID, as a decimal string. */
  repositoryId: string
  /** `owner/repo` at delivery time. */
  repository: string
}

/**
 * Work the sync worker does for one webhook delivery. Jobs carry only identifiers: the worker
 * reads the current state from GitHub, so a duplicated or reordered delivery is harmless.
 */
export type GitHubSyncJob = GitHubSyncJobRepository & {
  /** Retry count of a job requeued while the merge conflict state was still being computed. */
  attempt: number
} & (
  | GitHubSyncJobWork
  | {
    /**
     * Queue these jobs of the same repository one by one. A delivery that implies several jobs is
     * accepted as this one message, so a failed send never leaves part of it queued; the worker
     * queues the parts and is retried until all of them are.
     */
    kind: 'fan-out'
    /** Jobs to queue, each without the repository and the attempt. */
    jobs: GitHubSyncJobWork[]
  }
)

/** What one job reads, without the repository and the attempt. */
export type GitHubSyncJobWork =
  | {
    /** Read the named pull requests. */
    kind: 'pull-requests'
    /** Pull request numbers. */
    numbers: number[]
  }
  | {
    /** Read the open pull requests whose head is this commit. */
    kind: 'commit'
    /** Commit SHA. */
    sha: string
  }
  | {
    /** Read the open pull requests that target this branch, whose conflict state may have changed. */
    kind: 'base-branch'
    /** Branch name without `refs/heads/`. */
    branch: string
  }
  | {
    /** Read every open pull request; queued when an administrator links the repository. */
    kind: 'repository'
  }
  | GitHubActivityJobTarget

/** What an ingest job reads (ADR 0112). */
export type GitHubActivityJobTarget =
  | {
    /** Read an issue or pull request. */
    kind: 'activity-issue'
    /** Number. */
    number: number
    /**
     * Set when a `pull_request` delivery named the number, so it is read from the pulls API alone
     * and needs no Issues permission.
     */
    pullRequest?: true
  }
  | {
    /** Read an issue comment or a pull request review comment. */
    kind: 'activity-comment'
    /** Which kind of comment. */
    commentType: 'comment' | 'review-comment'
    /** Comment ID. */
    commentId: string
  }
  | {
    /** Read a pull request review. */
    kind: 'activity-review'
    /** Pull request number. */
    number: number
    /** Review ID. */
    reviewId: string
  }
  | {
    /** Read a check suite. */
    kind: 'activity-check-suite'
    /** Check suite ID. */
    checkSuiteId: string
  }
  | {
    /** Read pushed commits and, on the default branch, the changed documents. */
    kind: 'activity-push'
    /** Branch without `refs/heads/`. */
    branch: string
    /** Whether the branch is the repository's default branch. */
    defaultBranch: boolean
    /** Commits, newest last. */
    shas: string[]
    /** Changed files that may be documents. */
    paths: string[]
  }
  | {
    /** Compare the repository's items now; queued when an administrator links the repository. */
    kind: 'activity-repository'
  }

/** Result of reading one webhook delivery. */
export type GitHubWebhookInterpretation =
  | {
    /** The delivery is handled by queuing jobs. */
    kind: 'jobs'
    /** Jobs to queue, in order. */
    jobs: GitHubSyncJob[]
  }
  | {
    /** GitHub's test delivery sent when the webhook is set up. */
    kind: 'ping'
  }
  | {
    /** A delivery that needs no work. */
    kind: 'ignored'
  }

/**
 * Turns a signature-verified webhook delivery into sync jobs (ADR 0079, ADR 0112).
 *
 * Pull request, review, check, status, and push events are read for the snapshots (ADR 0079);
 * issue, comment, review, check suite, and push events are also read for the ingested copies
 * (ADR 0112). Every other event, and a delivery without an installation or repository, is ignored.
 *
 * @param eventName - `X-GitHub-Event` header.
 * @param payload - Parsed JSON body.
 * @returns The jobs, a ping, or ignored.
 */
export function interpretGitHubWebhook(eventName: string, payload: unknown): GitHubWebhookInterpretation {
  if (eventName === 'ping') return { kind: 'ping' }
  if (!isRecord(payload)) return { kind: 'ignored' }
  const repository = readRepository(payload)
  if (!repository) return { kind: 'ignored' }
  const targets = interpretTargets(eventName, payload)
  const [first] = targets
  if (first === undefined) return { kind: 'ignored' }
  // Several jobs travel as one message, so the delivery is either queued whole or not at all.
  const job: GitHubSyncJob = targets.length === 1
    ? { ...repository, attempt: 0, ...first }
    : { ...repository, attempt: 0, kind: 'fan-out', jobs: targets }
  return { kind: 'jobs', jobs: [job] }
}

/**
 * Lists the jobs one delivery implies: the pull request snapshot reads of ADR 0079 and the ingest
 * reads of ADR 0112.
 *
 * @param eventName - `X-GitHub-Event` header.
 * @param payload - Webhook body.
 * @returns The job targets; empty for an event that is not read.
 */
function interpretTargets(eventName: string, payload: Record<string, unknown>): GitHubSyncJobWork[] {
  const pullRequestNumber = readNumber(isRecord(payload.pull_request) ? payload.pull_request.number : payload.number)
  switch (eventName) {
    case 'pull_request':
      return pullRequestNumber === undefined
        ? []
        : [{ kind: 'pull-requests', numbers: [pullRequestNumber] }, { kind: 'activity-issue', number: pullRequestNumber, pullRequest: true }]
    case 'pull_request_review': {
      if (pullRequestNumber === undefined) return []
      const reviewId = readId(isRecord(payload.review) ? payload.review.id : undefined)
      return [
        { kind: 'pull-requests', numbers: [pullRequestNumber] },
        ...(reviewId === undefined ? [] : [{ kind: 'activity-review' as const, number: pullRequestNumber, reviewId }]),
      ]
    }
    case 'pull_request_review_comment': {
      if (pullRequestNumber === undefined) return []
      const commentId = readId(isRecord(payload.comment) ? payload.comment.id : undefined)
      return [
        { kind: 'pull-requests', numbers: [pullRequestNumber] },
        ...(commentId === undefined ? [] : [{ kind: 'activity-comment' as const, commentType: 'review-comment' as const, commentId }]),
      ]
    }
    case 'pull_request_review_thread':
      return pullRequestNumber === undefined ? [] : [{ kind: 'pull-requests', numbers: [pullRequestNumber] }]
    case 'issues': {
      const number = readNumber(isRecord(payload.issue) ? payload.issue.number : undefined)
      return number === undefined ? [] : [{ kind: 'activity-issue', number }]
    }
    case 'issue_comment': {
      const commentId = readId(isRecord(payload.comment) ? payload.comment.id : undefined)
      return commentId === undefined ? [] : [{ kind: 'activity-comment', commentType: 'comment', commentId }]
    }
    case 'check_suite':
    case 'check_run': {
      const subject = eventName === 'check_suite' ? payload.check_suite : payload.check_run
      if (!isRecord(subject)) return []
      const checkSuiteId = eventName === 'check_suite' ? readId(subject.id) : undefined
      const activity = checkSuiteId === undefined ? [] : [{ kind: 'activity-check-suite' as const, checkSuiteId }]
      const numbers = readPullRequestNumbers(subject.pull_requests)
      if (numbers.length > 0) return [{ kind: 'pull-requests', numbers }, ...activity]
      // GitHub leaves the list empty for a pull request from a fork, so the commit is looked up.
      const sha = readSha(subject.head_sha)
      return [...(sha === undefined ? [] : [{ kind: 'commit' as const, sha }]), ...activity]
    }
    case 'status': {
      const sha = readSha(payload.sha)
      return sha === undefined ? [] : [{ kind: 'commit', sha }]
    }
    case 'push': {
      if (payload.deleted === true || typeof payload.ref !== 'string' || !payload.ref.startsWith('refs/heads/')) {
        return []
      }
      const branch = payload.ref.slice('refs/heads/'.length)
      if (!isBranchName(branch)) return []
      const defaultBranch = isRecord(payload.repository) && payload.repository.default_branch === branch
      const { shas, paths } = readPushedCommits(payload.commits)
      // Every pushed commit is read: commits are not listed by the daily comparison, so the push is
      // split into jobs of at most 20 commits and 10 changed possible documents each.
      const documentPaths = defaultBranch ? paths : []
      const pushJobs: GitHubSyncJobWork[] = []
      for (let part = 0; part === 0 || part * GITHUB_PUSH_JOB_MAX_COMMITS < shas.length || part * GITHUB_PUSH_JOB_MAX_PATHS < documentPaths.length; part += 1) {
        const chunk = shas.slice(part * GITHUB_PUSH_JOB_MAX_COMMITS, (part + 1) * GITHUB_PUSH_JOB_MAX_COMMITS)
        const chunkPaths = documentPaths.slice(part * GITHUB_PUSH_JOB_MAX_PATHS, (part + 1) * GITHUB_PUSH_JOB_MAX_PATHS)
        if (chunk.length > 0 || chunkPaths.length > 0) {
          pushJobs.push({ kind: 'activity-push', branch, defaultBranch, shas: chunk, paths: chunkPaths })
        }
      }
      // A push to a head branch also sends `pull_request` `synchronize`, so the snapshot read only
      // matters for pull requests that target the branch: their conflict state may have changed.
      return [{ kind: 'base-branch', branch }, ...pushJobs]
    }
    default:
      return []
  }
}

/**
 * Reads the commits and the changed possible documents of a push.
 *
 * @param value - `commits` array of the push payload.
 * @returns Up to {@link GITHUB_PUSH_MAX_COMMITS} SHAs, the most recent ones, and up to
 *   {@link GITHUB_PUSH_MAX_PATHS} paths of at most {@link GITHUB_PUSH_MAX_PATH_BYTES} bytes in all,
 *   removed ones first.
 */
function readPushedCommits(value: unknown): { shas: string[], paths: string[] } {
  if (!Array.isArray(value)) return { shas: [], paths: [] }
  const shas: string[] = []
  const paths = new Set<string>()
  let pathBytes = 0
  for (const commit of value) {
    if (!isRecord(commit)) continue
    const sha = readSha(commit.id)
    if (sha !== undefined && !shas.includes(sha)) shas.push(sha)
  }
  // Removed paths come first: a comparison finds an added or changed document again from the tree,
  // but cannot find a removal when GitHub cuts the tree of a large repository.
  for (const field of ['removed', 'added', 'modified'] as const) {
    for (const commit of value) {
      const listed = isRecord(commit) ? commit[field] : undefined
      if (!Array.isArray(listed)) continue
      for (const path of listed) {
        if (paths.size >= GITHUB_PUSH_MAX_PATHS || !isDocumentCandidate(path) || paths.has(path)) continue
        // Long paths stop the list before the count does, so the fan-out message stays within SQS's cap.
        const bytes = new TextEncoder().encode(JSON.stringify(path)).length
        if (pathBytes + bytes > GITHUB_PUSH_MAX_PATH_BYTES) continue
        pathBytes += bytes
        paths.add(path)
      }
    }
  }
  return { shas: shas.slice(-GITHUB_PUSH_MAX_COMMITS), paths: [...paths] }
}

/**
 * Checks whether a pushed path may be a document: a bounded relative path with a text extension.
 *
 * @param value - Candidate path.
 * @returns True when the worker should consider it.
 */
function isDocumentCandidate(value: unknown): value is string {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= FILE_PATH_MAX_LENGTH &&
    !value.startsWith('/') &&
    !/\p{Cc}/u.test(value) &&
    !value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..') &&
    DOCUMENT_EXTENSION_PATTERN.test(value)
}

/**
 * Validates a sync job read back from the queue.
 *
 * @param value - Untrusted queue message body, parsed.
 * @returns The job.
 * @throws TypeError when the message is not a sync job.
 */
export function parseGitHubSyncJob(value: unknown): GitHubSyncJob {
  if (!isRecord(value)) throw new TypeError('GitHub sync job must be an object.')
  const { installationId, repositoryId, repository, attempt } = value
  if (
    typeof installationId !== 'string' || !INSTALLATION_ID_PATTERN.test(installationId) ||
    typeof repositoryId !== 'string' || !GITHUB_REPOSITORY_ID_PATTERN.test(repositoryId) ||
    typeof repository !== 'string' || !REPOSITORY_NAME_PATTERN.test(repository) ||
    typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 0 || attempt >= GITHUB_SYNC_JOB_MAX_ATTEMPTS
  ) {
    throw new TypeError('GitHub sync job repository is invalid.')
  }
  const base = { installationId, repositoryId, repository, attempt }
  switch (value.kind) {
    case 'pull-requests': {
      if (!Array.isArray(value.numbers)) throw new TypeError('GitHub sync job numbers are invalid.')
      const numbers = value.numbers.map(readNumber)
      if (numbers.length === 0 || numbers.length > GITHUB_SYNC_JOB_MAX_NUMBERS || numbers.some((number) => number === undefined)) {
        throw new TypeError('GitHub sync job numbers are invalid.')
      }
      return { ...base, kind: 'pull-requests', numbers: numbers.filter((number) => number !== undefined) }
    }
    case 'commit': {
      const sha = readSha(value.sha)
      if (sha === undefined) throw new TypeError('GitHub sync job commit is invalid.')
      return { ...base, kind: 'commit', sha }
    }
    case 'base-branch': {
      if (typeof value.branch !== 'string' || !isBranchName(value.branch)) {
        throw new TypeError('GitHub sync job branch is invalid.')
      }
      return { ...base, kind: 'base-branch', branch: value.branch }
    }
    case 'repository':
      return { ...base, kind: 'repository' }
    case 'activity-issue': {
      const number = readNumber(value.number)
      if (number === undefined || (value.pullRequest !== undefined && value.pullRequest !== true)) {
        throw new TypeError('GitHub sync job number is invalid.')
      }
      return { ...base, kind: 'activity-issue', number, ...(value.pullRequest === true ? { pullRequest: true as const } : {}) }
    }
    case 'activity-comment': {
      if ((value.commentType !== 'comment' && value.commentType !== 'review-comment') || !isIdString(value.commentId)) {
        throw new TypeError('GitHub sync job comment is invalid.')
      }
      return { ...base, kind: 'activity-comment', commentType: value.commentType, commentId: value.commentId }
    }
    case 'activity-review': {
      const number = readNumber(value.number)
      if (number === undefined || !isIdString(value.reviewId)) throw new TypeError('GitHub sync job review is invalid.')
      return { ...base, kind: 'activity-review', number, reviewId: value.reviewId }
    }
    case 'activity-check-suite': {
      if (!isIdString(value.checkSuiteId)) throw new TypeError('GitHub sync job check suite is invalid.')
      return { ...base, kind: 'activity-check-suite', checkSuiteId: value.checkSuiteId }
    }
    case 'activity-push': {
      const { branch, defaultBranch, shas, paths } = value
      if (
        typeof branch !== 'string' || !isBranchName(branch) || typeof defaultBranch !== 'boolean' ||
        !Array.isArray(shas) || shas.length > GITHUB_PUSH_JOB_MAX_COMMITS ||
        !Array.isArray(paths) || paths.length > GITHUB_PUSH_JOB_MAX_PATHS
      ) {
        throw new TypeError('GitHub sync job push is invalid.')
      }
      const commits = shas.map(readSha)
      if (commits.some((sha) => sha === undefined) || !paths.every(isDocumentCandidate)) {
        throw new TypeError('GitHub sync job push is invalid.')
      }
      return {
        ...base,
        kind: 'activity-push',
        branch,
        defaultBranch,
        shas: commits.filter((sha) => sha !== undefined),
        paths: paths.filter(isDocumentCandidate),
      }
    }
    case 'activity-repository':
      return { ...base, kind: 'activity-repository' }
    case 'fan-out': {
      if (!Array.isArray(value.jobs) || value.jobs.length === 0 || value.jobs.length > GITHUB_FAN_OUT_MAX_JOBS) {
        throw new TypeError('GitHub sync job fan-out is invalid.')
      }
      const jobs = value.jobs.map((entry: unknown): GitHubSyncJobWork => {
        if (!isRecord(entry) || entry.kind === 'fan-out') throw new TypeError('GitHub sync job fan-out is invalid.')
        const { installationId: _installation, repositoryId: _repository, repository: _name, attempt: _attempt, ...work } = parseGitHubSyncJob({ ...entry, ...base })
        if (work.kind === 'fan-out') throw new TypeError('GitHub sync job fan-out is invalid.')
        return work
      })
      return { ...base, kind: 'fan-out', jobs }
    }
    default:
      throw new TypeError('GitHub sync job kind is invalid.')
  }
}

/**
 * Checks a GitHub numeric ID carried as a decimal string.
 *
 * @param value - Candidate.
 * @returns True for a positive decimal ID.
 */
function isIdString(value: unknown): value is string {
  return typeof value === 'string' && INSTALLATION_ID_PATTERN.test(value)
}

/**
 * Reads the installation and repository every repository event carries.
 *
 * @param payload - Webhook body.
 * @returns The repository, or `undefined` when either is missing or malformed.
 */
function readRepository(payload: Record<string, unknown>): GitHubSyncJobRepository | undefined {
  const installation = isRecord(payload.installation) ? payload.installation.id : undefined
  const repository = isRecord(payload.repository) ? payload.repository : undefined
  if (!repository) return undefined
  const installationId = readId(installation)
  const repositoryId = readId(repository.id)
  const fullName = repository.full_name
  if (
    installationId === undefined ||
    repositoryId === undefined ||
    typeof fullName !== 'string' ||
    !REPOSITORY_NAME_PATTERN.test(fullName)
  ) {
    return undefined
  }
  return { installationId, repositoryId, repository: fullName }
}

/**
 * Reads the distinct pull request numbers of a check suite or check run.
 *
 * @param value - `pull_requests` array.
 * @returns Up to {@link GITHUB_SYNC_JOB_MAX_NUMBERS} numbers.
 */
function readPullRequestNumbers(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  const numbers = new Set<number>()
  for (const entry of value) {
    const number = isRecord(entry) ? readNumber(entry.number) : undefined
    if (number !== undefined) numbers.add(number)
    if (numbers.size === GITHUB_SYNC_JOB_MAX_NUMBERS) break
  }
  return [...numbers]
}

/**
 * Reads a GitHub numeric ID as a decimal string.
 *
 * @param value - Candidate ID.
 * @returns The ID, or `undefined`.
 */
function readId(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return undefined
  return String(value)
}

/**
 * Reads a pull request number.
 *
 * @param value - Candidate number.
 * @returns The number, or `undefined`.
 */
function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

/**
 * Reads a commit SHA.
 *
 * @param value - Candidate SHA.
 * @returns The SHA, or `undefined`.
 */
function readSha(value: unknown): string | undefined {
  return typeof value === 'string' && COMMIT_SHA_PATTERN.test(value) ? value : undefined
}

/**
 * Checks a branch name closely enough to pass it to GitHub as a GraphQL variable.
 *
 * @param value - Branch name.
 * @returns True for a non-empty name without control characters.
 */
function isBranchName(value: string): boolean {
  return value.length > 0 && value.length <= BRANCH_NAME_MAX_LENGTH && !/\p{Cc}/u.test(value)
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
