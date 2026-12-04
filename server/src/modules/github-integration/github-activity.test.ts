import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { BatchGetCommand, DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb'
import { expect, test } from 'bun:test'
import {
  extractGitHubActivityReferences,
  githubDocumentItemId,
  isGitHubDocumentPath,
  readGitHubDocumentTitle,
  toGitHubActivityRecord,
  type GitHubActivityRead,
} from './domain/activity'
import { compareGitHubRepository, isGitHubComparisonDue, processGitHubActivityJob, purgeUnlinkedGitHubActivity } from './application/activity-sync'
import { listReadableWorkItemGitHubActivity, listWorkItemGitHubActivity } from './application/activity-read'
import type { GitHubActivityJobTarget } from './domain/sync-jobs'
import { processGitHubSyncJob, reconcileGitHubPullRequests } from './application/pull-request-sync'
import type {
  GitHubActivityGateway,
  GitHubActivityListResult,
  GitHubAppGateway,
  GitHubCommentType,
  GitHubDocumentReadResult,
  GitHubListingOptions,
  GitHubPullRequestActivityRead,
  GitHubFileLookup,
  GitHubRepositoryFile,
  GitHubRepositoryLinkRecord,
  GitHubRepositoryReference,
} from './application/ports'
import { DynamoDbGitHubActivityStore, InMemoryGitHubActivityStore } from './adapter-out/dynamodb/github-activity-store'
import { InMemoryGitHubIntegrationStore } from './adapter-out/dynamodb/github-integration-store'
import { InMemoryGitHubNotificationSink } from './adapter-out/dynamodb/github-notification-sink'
import { InMemoryGitHubSyncQueue } from './adapter-out/sqs/github-sync-queue'
import {
  parseGitHubCheckSuite,
  parseGitHubComment,
  parseGitHubBlobDocument,
  parseGitHubIssue,
  parseGitHubPullRequest,
  parseGitHubReview,
} from './adapter-out/github/github-activity-parsers'

/** Workspace of the tests. */
const WORKSPACE_ID = 'workspace-1'

/** Head commit of every pull request the fake gateway lists. */
const HEAD_SHA = 'a'.repeat(40)

/** Link of the test repository. */
const link: GitHubRepositoryLinkRecord = {
  installationId: '7',
  repositoryId: '42',
  repository: 'acme/app',
  private: true,
  teamId: 'core-team',
  revision: 1,
  linkedAt: '2026-11-28T00:00:00.000Z',
}

/** Repository reference of the test repository. */
const reference = { installationId: '7', repositoryId: '42', repository: 'acme/app' }

/**
 * Builds an item read from GitHub.
 *
 * @param overrides - Fields to replace.
 * @returns The read.
 */
function read(overrides: Partial<GitHubActivityRead> = {}): GitHubActivityRead {
  return {
    repositoryId: '42',
    repository: 'acme/app',
    itemType: 'issue',
    itemId: '12',
    kind: 'issue',
    number: 12,
    title: 'Fix login MK-7',
    text: 'Details',
    authorLogin: 'alice',
    url: 'https://github.com/acme/app/issues/12',
    state: 'open',
    updatedAt: '2026-11-28T01:00:00.000Z',
    syncedAt: '2026-11-28T01:00:00.000Z',
    ...overrides,
  }
}

/** Fake gateway whose answers each test sets. */
class FakeActivityGateway implements GitHubActivityGateway {
  /** Issues by number; `null` for a deleted one. */
  issues = new Map<number, GitHubActivityRead | null>()
  /** Comments by ID. */
  comments = new Map<string, GitHubActivityRead | null>()
  /** Commits by SHA. */
  commits = new Map<string, GitHubActivityRead>()
  /** Documents by path. */
  documents = new Map<string, GitHubActivityRead | null>()
  /** Documents by blob SHA, read before those by path. */
  blobDocuments = new Map<string, GitHubActivityRead>()
  /** Files of the default branch. */
  files: GitHubRepositoryFile[] = []
  /** Paths each lookup was called with. */
  readonly lookups: string[][] = []
  /** Blob read and rejected, by path. */
  rejectedBlobs = new Map<string, string>()
  /** Issues the listing returns. */
  updatedIssues: GitHubActivityRead[] = []
  /** Whether the issue listing was cut off. */
  updatedIssuesIncomplete = false
  /** `since` values the listings were called with. */
  readonly since: string[] = []
  /** First pages the issue listings were called with. */
  readonly firstPages: number[] = []
  /** Paths of the documents read. */
  readonly documentReads: string[] = []
  /** Blob SHAs the documents were read from, in the order read. */
  readonly documentBlobs: (string | undefined)[] = []
  /** Repository names the issue reads used. */
  readonly repositories: string[] = []
  /** Current repository names by repository ID; a missing ID keeps the name it was asked with. */
  names = new Map<string, string | null>()
  /** Repository IDs whose names were read. */
  readonly nameReads: string[] = []
  /** Whether name reads fail as GitHub being unavailable would. */
  nameReadsFail = false
  /** Repository names looked up. */
  readonly nameLookups: string[] = []
  /** Current default branch. */
  defaultBranch = 'main'
  /** Whether the tree listing was cut. */
  filesTruncated = false
  /** Issue comments the listing returns, stamped with the listing's read time as GitHub reads are. */
  updatedComments: GitHubActivityRead[] = []
  /** Error the issue comment listing fails with, as without the Issues permission. */
  commentListingError: Error | null = null
  /** First pages the issue comment listings were called with. */
  readonly commentFirstPages: number[] = []
  /** `since` values the issue comment listings were called with. */
  readonly commentSince: string[] = []
  /** Most pages one paged listing of updated issues reads; when set, the listing reads page by page. */
  issuePagesPerRead: number | undefined = undefined
  /** Entries per page of the issue listing; when set, a listing starts at its first page's items. */
  issuePageSize: number | undefined = undefined
  /** Reviews and check suites of each pull request, by number. */
  pullRequestActivity = new Map<number, GitHubActivityRead[]>()
  /** Check suites read again by ID, or `null` when gone. */
  checkSuites = new Map<string, GitHubActivityRead | null>()
  /** Options the issue reads were called with. */
  readonly issueReadOptions: ({ pullRequest?: boolean } | undefined)[] = []

  /**
   * Reads the current name of a repository.
   *
   * @param reference - Repository.
   * @returns The set name, or the name it was asked with.
   */
  async readRepositoryName(reference: GitHubRepositoryReference): Promise<string | null> {
    this.nameReads.push(reference.repositoryId)
    if (this.nameReadsFail) throw new Error('GitHub is unavailable.')
    const name = this.names.get(reference.repositoryId)
    return name === undefined ? reference.repository : name
  }

  /**
   * Looks up a repository by its current name among the names set.
   *
   * @param _installationId - Installation; every one reads every repository here.
   * @param repository - `owner/repo`.
   * @returns The ID whose set name it is, or `null`.
   */
  async readRepositoryIdByName(_installationId: string, repository: string): Promise<string | null> {
    this.nameLookups.push(repository)
    if (this.nameReadsFail) throw new Error('GitHub is unavailable.')
    for (const [repositoryId, name] of this.names) {
      if (name?.toLowerCase() === repository.toLowerCase()) return repositoryId
    }
    return null
  }

  /**
   * Reads the default branch.
   *
   * @returns The set branch.
   */
  async readDefaultBranch(): Promise<string | null> {
    return this.defaultBranch
  }

  /**
   * Reads an issue.
   *
   * @param reference - Repository.
   * @param number - Number.
   * @param _syncedAt - Read time.
   * @param options - What the delivery said the number is.
   * @returns The set answer.
   */
  async readIssue(
    reference: GitHubRepositoryReference,
    number: number,
    _syncedAt: string,
    options?: { pullRequest?: boolean },
  ): Promise<GitHubActivityRead | null> {
    this.repositories.push(reference.repository)
    this.issueReadOptions.push(options)
    return this.issues.get(number) ?? null
  }

  /**
   * Reads a comment.
   *
   * @param _reference - Repository.
   * @param _type - Kind.
   * @param id - ID.
   * @returns The set answer.
   */
  async readComment(_reference: unknown, _type: GitHubCommentType, id: string): Promise<GitHubActivityRead | null> {
    return this.comments.get(id) ?? null
  }

  /**
   * Reads a review.
   *
   * @returns Nothing.
   */
  async readReview(): Promise<GitHubActivityRead | null> {
    return null
  }

  /**
   * Reads a check suite.
   *
   * @param _reference - Repository.
   * @param checkSuiteId - Check suite ID.
   * @returns The set check suite, or nothing.
   */
  async readCheckSuite(_reference: unknown, checkSuiteId: string): Promise<GitHubActivityRead | null> {
    return this.checkSuites.get(checkSuiteId) ?? null
  }

  /**
   * Lists the reviews and check suites of a pull request, stamped with the read time as GitHub reads are.
   *
   * @param _reference - Repository.
   * @param number - Pull request number.
   * @param syncedAt - Read time.
   * @returns Copies of the set items.
   */
  async listPullRequestActivity(_reference: unknown, number: number, syncedAt: string): Promise<GitHubPullRequestActivityRead> {
    return { items: (this.pullRequestActivity.get(number) ?? []).map((item) => ({ ...item, syncedAt })), head: HEAD_SHA }
  }

  /**
   * Reads commits.
   *
   * @param _reference - Repository.
   * @param _branch - Branch.
   * @param shas - SHAs.
   * @returns The set commits.
   */
  async readCommits(_reference: unknown, _branch: string, shas: readonly string[]): Promise<GitHubActivityRead[]> {
    return shas.map((sha) => this.commits.get(sha)).filter((commit) => commit !== undefined)
  }

  /**
   * Reads a document.
   *
   * @param _reference - Repository.
   * @param branch - Branch.
   * @param path - Path.
   * @param syncedAt - Read time.
   * @param blobSha - Blob the tree listed, recorded.
   * @returns The set answer.
   */
  async readDocument(_reference: unknown, branch: string, path: string, syncedAt: string, blobSha?: string): Promise<GitHubDocumentReadResult> {
    this.documentReads.push(path)
    this.documentBlobs.push(blobSha)
    const document = (blobSha === undefined ? undefined : this.blobDocuments.get(blobSha)) ?? this.documents.get(path)
    // The read names its branch and is timed by the read, as the REST parser does.
    if (document) return { kind: 'document', read: { ...document, branch, updatedAt: syncedAt, syncedAt } }
    const rejected = this.rejectedBlobs.get(path)
    return rejected === undefined ? { kind: 'gone' } : { kind: 'rejected', blobSha: rejected }
  }

  /**
   * Lists files.
   *
   * @returns The set files.
   */
  async listFiles(): Promise<{ files: GitHubRepositoryFile[], truncated: boolean }> {
    return { files: this.files, truncated: this.filesTruncated }
  }

  /**
   * Looks up paths among the set files; a cut listing cannot answer for the paths it lacks.
   *
   * @param _reference - Repository.
   * @param _branch - Branch.
   * @param paths - Paths.
   * @returns The files found, and the paths a cut listing lacks.
   */
  async findFiles(_reference: GitHubRepositoryReference, _branch: string, paths: readonly string[]): Promise<GitHubFileLookup> {
    this.lookups.push([...paths])
    const files = new Map(this.files.map((file) => [file.path, file]))
    return {
      files: paths.flatMap((path) => files.get(path) ?? []),
      unconfirmed: this.filesTruncated ? paths.filter((path) => !files.has(path)) : [],
    }
  }

  /**
   * Lists updated issues.
   *
   * @param _reference - Repository.
   * @param since - Lower bound.
   * @param _syncedAt - Read time.
   * @param firstPage - Page to start at.
   * @param options - Listing limits, which a paged listing asks before each page after the first.
   * @returns The set issues, with the page that continues them when cut off.
   */
  async listUpdatedIssues(
    _reference: unknown,
    since: string,
    _syncedAt: string,
    firstPage = 1,
    options: GitHubListingOptions = {},
  ): Promise<GitHubActivityListResult> {
    this.since.push(since)
    this.firstPages.push(firstPage)
    const size = this.issuePageSize
    const pages = this.issuePagesPerRead
    if (size !== undefined && pages !== undefined) {
      // Pages are read one at a time, as the gateway does, until the caller is short of time or
      // the set number of pages is read.
      let page = firstPage
      while ((page - firstPage + 1) < pages && page * size < this.updatedIssues.length && options.continueWhile?.() !== false) page += 1
      const end = page * size
      const cut = end < this.updatedIssues.length
      return { items: this.updatedIssues.slice((firstPage - 1) * size, end), incomplete: cut, ...(cut ? { nextPage: page + 1 } : {}), pageSize: size }
    }
    return {
      items: size === undefined ? this.updatedIssues : this.updatedIssues.slice((firstPage - 1) * size),
      incomplete: this.updatedIssuesIncomplete,
      ...(this.updatedIssuesIncomplete ? { nextPage: firstPage + 10 } : {}),
      ...(size === undefined ? {} : { pageSize: size }),
    }
  }

  /**
   * Lists updated comments: the set issue comments, and no review comments.
   *
   * @param _reference - Repository.
   * @param commentType - Kind.
   * @param since - Lower bound.
   * @param syncedAt - Read time.
   * @param firstPage - Page to start at.
   * @returns The set comments.
   */
  async listUpdatedComments(
    _reference: unknown,
    commentType: GitHubCommentType,
    since: string,
    syncedAt: string,
    firstPage = 1,
  ): Promise<{ items: GitHubActivityRead[], incomplete: boolean }> {
    if (commentType === 'review-comment') return { items: [], incomplete: false }
    this.commentFirstPages.push(firstPage)
    this.commentSince.push(since)
    if (this.commentListingError) throw this.commentListingError
    return { items: this.updatedComments.map((comment) => ({ ...comment, syncedAt })), incomplete: false }
  }
}

/**
 * Builds linked stores and a fake gateway.
 *
 * @returns The fixtures.
 */
async function fixtures() {
  const links = new InMemoryGitHubIntegrationStore()
  await links.saveRepositoryLink({ workspaceId: WORKSPACE_ID, record: link })
  const store = InMemoryGitHubActivityStore.forLinks(links)
  const gateway = new FakeActivityGateway()
  return { links, store, gateway, dependencies: { links, store, gateway } }
}

test('reads Work Item keys and issue references from text and branch names', () => {
  const names = new Map([['acme/web', '43'], ['acme/app', '42']])
  expect(extractGitHubActivityReferences({
    texts: ['Fixes MK-12 and mk-13, see #4, acme/web#9, other/repo#3, utf-8, ABC-0, #12'],
    branch: 'feature/mk-20-login',
    repositoryId: '42',
    repositoryIdsByName: names,
    number: 12,
  })).toEqual({
    workItemKeys: ['MK-20', 'MK-12'],
    references: [{ repositoryId: '42', number: 4 }, { repositoryId: '43', number: 9 }],
  })
  const many = Array.from({ length: 30 }, (_, index) => `MK-${index + 1}`).join(' ')
  const limited = extractGitHubActivityReferences({ texts: [many], repositoryId: '42', repositoryIdsByName: names })
  expect(limited.workItemKeys).toHaveLength(20)
})

test('matches document paths by segment-aware patterns and text extensions', () => {
  const patterns = ['docs/**', '*.md']
  expect(isGitHubDocumentPath('docs/adr/0001-x.md', patterns)).toBe(true)
  expect(isGitHubDocumentPath('docs/spec.txt', patterns)).toBe(true)
  expect(isGitHubDocumentPath('README.md', patterns)).toBe(true)
  expect(isGitHubDocumentPath('src/README.md', patterns)).toBe(false)
  expect(isGitHubDocumentPath('docs/diagram.png', patterns)).toBe(false)
  expect(isGitHubDocumentPath('design/a.md', ['design/*.md'])).toBe(true)
  expect(isGitHubDocumentPath('design/x/a.md', ['design/*.md'])).toBe(false)
  expect(readGitHubDocumentTitle('docs/a.md', 'intro\n# Login flow ##\ntext')).toBe('Login flow')
  expect(readGitHubDocumentTitle('docs/a.md', 'no heading')).toBe('a.md')
})

test('cuts long text, reads references past the cut, and keeps a pull request from referring to itself', () => {
  const record = toGitHubActivityRecord(read({ text: `${'x'.repeat(8_100)} #12 MK-9` }), new Map())
  expect(record.body).toHaveLength(8_000)
  expect(record.bodyTruncated).toBe(true)
  expect(record.workItemKeys).toEqual(['MK-7', 'MK-9'])
  expect(toGitHubActivityRecord(read({ text: 'Closes #12 and #3' }), new Map()).references).toEqual([{ repositoryId: '42', number: 3 }])
})

test('counts keys and issue references in the order they appear', () => {
  const keys = Array.from({ length: 20 }, (_, index) => `MK-${index + 1}`).join(' ')
  const record = toGitHubActivityRecord(read({ title: '', text: `#4 ${keys}` }), new Map())
  expect(record.references).toEqual([{ repositoryId: '42', number: 4 }])
  expect(record.workItemKeys).toEqual(Array.from({ length: 19 }, (_, index) => `MK-${index + 1}`))
})

test('stores an issue, follows its edits, and replaces it with a tombstone once deleted', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.issues.set(12, read())
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number: 12 }, new Date('2026-11-28T01:00:00Z'))
  expect((await store.listActivityByKey(WORKSPACE_ID, 'MK-7', 10)).items).toEqual([{ repositoryId: '42', itemType: 'issue', itemId: '12' }])
  // An edit that moves the issue to another key moves its index row.
  gateway.issues.set(12, read({ title: 'Fix login MK-8', updatedAt: '2026-11-28T02:00:00.000Z', syncedAt: '2026-11-28T02:00:00.000Z' }))
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number: 12 }, new Date('2026-11-28T02:00:00Z'))
  expect((await store.listActivityByKey(WORKSPACE_ID, 'MK-7', 10)).items).toEqual([])
  expect((await store.listActivityByKey(WORKSPACE_ID, 'MK-8', 10)).items).toHaveLength(1)
  // A job that read before the edit cannot write its older copy back.
  expect(await store.putActivity(WORKSPACE_ID, toGitHubActivityRecord(read(), new Map()), 1)).toBe('stale')
  gateway.issues.set(12, null)
  expect(await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number: 12 }, new Date('2026-11-28T03:00:00Z')))
    .toEqual({ written: 0, deleted: 1 })
  expect((await store.listActivityByKey(WORKSPACE_ID, 'MK-8', 10)).items).toEqual([])
  // The tombstone keeps a read from before the deletion from restoring the issue.
  expect(await store.putActivity(WORKSPACE_ID, toGitHubActivityRecord(read({ syncedAt: '2026-11-28T02:30:00.000Z' }), new Map()), 1)).toBe('stale')
  expect(await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'issue', itemId: '12' })).toMatchObject({ kind: 'tombstone' })
})

test('does not write a copy or a tombstone after the link changed', async () => {
  const { links, store } = await fixtures()
  await links.saveRepositoryLink({ workspaceId: WORKSPACE_ID, record: { ...link, revision: 2 }, expectedRevision: 1 })
  const identity = { repositoryId: '42', itemType: 'issue' as const, itemId: '12' }
  expect(await store.putActivity(WORKSPACE_ID, toGitHubActivityRecord(read(), new Map()), 1)).toBe('stale')
  expect(await store.deleteActivity(WORKSPACE_ID, identity, '2026-11-28T09:00:00.000Z', 1)).toBe('stale')
  expect(await store.getActivity(WORKSPACE_ID, identity)).toBeNull()
  expect(await store.putActivity(WORKSPACE_ID, toGitHubActivityRecord(read(), new Map()), 2)).toBe('written')
  expect(await store.deleteActivity(WORKSPACE_ID, identity, '2026-11-28T09:00:00.000Z', 2)).toBe('deleted')
})

test('keeps pushed commits that link somewhere and the default branch documents the link names', async () => {
  const { store, gateway, dependencies } = await fixtures()
  const linked = 'a'.repeat(40)
  const plain = 'b'.repeat(40)
  const commit = (sha: string, message: string, branch: string) => read({
    itemType: 'commit', itemId: sha, kind: 'commit', title: message, text: message, branch, url: `https://github.com/acme/app/commit/${sha}`,
  })
  gateway.commits.set(linked, commit(linked, 'Refactor MK-3', 'main'))
  gateway.commits.set(plain, commit(plain, 'Tidy up', 'main'))
  const doc = read({
    itemType: 'document', itemId: githubDocumentItemId('docs/login.md'), kind: 'document', title: 'Login', text: 'Spec for MK-3',
    path: 'docs/login.md', blobSha: 'f'.repeat(40), url: 'https://github.com/acme/app/blob/main/docs/login.md',
  })
  gateway.documents.set('docs/login.md', doc)
  gateway.files = [{ path: 'docs/login.md', blobSha: 'f'.repeat(40) }]
  const result = await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, {
    kind: 'activity-push', branch: 'main', defaultBranch: true, shas: [linked, plain], paths: ['docs/login.md', 'notes/todo.md'],
  }, new Date('2026-11-28T01:00:00Z'))
  expect(result).toEqual({ written: 2, deleted: 0 })
  // `notes/todo.md` matches neither `docs/**` nor `*.md` at the root, so it is not read.
  expect(gateway.documentReads).toEqual(['docs/login.md'])
  const keyed = await store.getActivities(WORKSPACE_ID, (await store.listActivityByKey(WORKSPACE_ID, 'MK-3', 10)).items)
  expect(keyed.map((record) => record.kind).sort()).toEqual(['commit', 'document'])
})

test('compares a repository from 90 days back the first time and from the last run afterwards', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.updatedIssues = [read({ kind: 'pull-request', branch: undefined })]
  gateway.files = [{ path: 'docs/a.md', blobSha: '1'.repeat(40) }, { path: 'src/a.ts', blobSha: '2'.repeat(40) }]
  gateway.documents.set('docs/a.md', read({
    itemType: 'document', itemId: githubDocumentItemId('docs/a.md'), kind: 'document', title: 'A', text: 'MK-5', path: 'docs/a.md', blobSha: '1'.repeat(40),
  }))
  const now = new Date('2026-11-28T05:00:00Z')
  expect(isGitHubComparisonDue(undefined, link, now)).toBe(true)
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, now)
  expect(gateway.since[0]).toBe('2026-08-30T05:00:00.000Z')
  const cursor = (await store.listIngestCursors(WORKSPACE_ID))[0]
  expect(cursor).toMatchObject({ repositoryId: '42', reconciledAt: now.toISOString(), linkRevision: 1 })
  expect(cursor?.listings?.issue).toEqual({ readAt: '2026-11-28T05:00:00.001Z' })
  expect(isGitHubComparisonDue(cursor, link, new Date('2026-11-29T04:00:00Z'))).toBe(false)
  expect(isGitHubComparisonDue(cursor, link, new Date('2026-11-29T05:00:00Z'))).toBe(true)
  expect(isGitHubComparisonDue(cursor, { ...link, revision: 2 }, now)).toBe(true)
  // An unchanged blob is not read again, and a file gone from the branch loses its copy.
  gateway.documentReads.length = 0
  gateway.files = []
  const later = new Date('2026-11-29T05:00:00Z')
  expect(await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, later)).toMatchObject({ deleted: 1 })
  expect(gateway.since[1]).toBe('2026-11-28T04:00:00.001Z')
  expect(gateway.documentReads).toEqual([])
})

test('does not read again a document blob that could not be ingested', async () => {
  const { gateway, dependencies } = await fixtures()
  // `docs/big.md` is read and rejected, so it leaves a tombstone that remembers its blob.
  gateway.files = [{ path: 'docs/big.md', blobSha: '3'.repeat(40) }]
  gateway.rejectedBlobs.set('docs/big.md', '3'.repeat(40))
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  expect(gateway.documentReads).toEqual(['docs/big.md'])
  gateway.documentReads.length = 0
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-29T05:00:00Z'))
  expect(gateway.documentReads).toEqual([])
  // A changed blob is read again.
  gateway.files = [{ path: 'docs/big.md', blobSha: '4'.repeat(40) }]
  gateway.rejectedBlobs.clear()
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-30T05:00:00Z'))
  expect(gateway.documentReads).toEqual(['docs/big.md'])
  // That file was gone by the time it was read, so no blob is remembered and it is read again.
  gateway.documentReads.length = 0
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-12-01T05:00:00Z'))
  expect(gateway.documentReads).toEqual(['docs/big.md'])
})

test('continues a cut-off comparison from the last update it reached', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.updatedIssues = [read({ updatedAt: '2026-11-20T03:00:00.000Z' })]
  gateway.updatedIssuesIncomplete = true
  const now = new Date('2026-11-28T05:00:00Z')
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, now)
  const cursor = (await store.listIngestCursors(WORKSPACE_ID))[0]
  expect(cursor).toMatchObject({ reconciledAt: now.toISOString(), listings: { issue: { continueFrom: '2026-11-20T03:00:00.000Z' } } })
  // The comparison was cut off, so the next hourly run continues it.
  expect(isGitHubComparisonDue(cursor, link, new Date('2026-11-28T06:00:00Z'))).toBe(true)
  // A cut-off page that fits inside the hour of overlap still moves the next run forward; it resumes a
  // second early, as `since` is exclusive and items left at the same second must be read.
  gateway.updatedIssues = [read({ updatedAt: '2026-11-20T03:00:00.000Z' }), read({ itemId: '13', number: 13, updatedAt: '2026-11-20T03:30:00.000Z' })]
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T06:00:00Z'))
  expect(gateway.since[1]).toBe('2026-11-20T02:59:59.000Z')
  gateway.updatedIssuesIncomplete = false
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T07:00:00Z'))
  expect(gateway.since[2]).toBe('2026-11-20T03:29:59.000Z')
  const completed = (await store.listIngestCursors(WORKSPACE_ID))[0]
  expect(completed).toMatchObject({ repositoryId: '42', reconciledAt: '2026-11-28T07:00:00.000Z', linkRevision: 1 })
  expect(completed?.listings?.issue?.continueFrom).toBeUndefined()
  // A complete comparison is read again from an hour before it.
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-29T07:00:00Z'))
  expect(gateway.since[3]).toBe('2026-11-28T06:00:00.001Z')
})

test('reads on by page when a cut-off comparison cannot move past the second it stopped in', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.updatedIssues = [read({ updatedAt: '2026-11-20T03:00:00.000Z' })]
  gateway.updatedIssuesIncomplete = true
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  // The next comparison stops in the same second again, so the one after it reads on from page 11,
  // starting one page early so items that removals moved back to page 10 are still read.
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T06:00:00Z'))
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.listings?.issue).toMatchObject({ continueFrom: '2026-11-20T03:00:00.000Z', continuePage: 11 })
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T07:00:00Z'))
  expect(gateway.firstPages).toEqual([1, 1, 10])
  expect(gateway.since.slice(1)).toEqual(['2026-11-20T02:59:59.000Z', '2026-11-20T02:59:59.000Z'])
  // Once it moves past that second, it reads from page 1 again.
  gateway.updatedIssues = [read({ updatedAt: '2026-11-20T04:00:00.000Z' })]
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T08:00:00Z'))
  const moved = (await store.listIngestCursors(WORKSPACE_ID))[0]?.listings?.issue
  expect(moved).toMatchObject({ continueFrom: '2026-11-20T04:00:00.000Z' })
  expect(moved?.continuePage).toBeUndefined()
})

test('rechecks stored comments in batches and replaces the ones GitHub answers as gone', async () => {
  const { store, gateway, dependencies } = await fixtures()
  for (let id = 1; id <= 60; id += 1) {
    gateway.comments.set(String(id), read({ itemType: 'comment', itemId: String(id), kind: 'comment', title: '', text: 'MK-7', url: `https://github.com/acme/app/issues/12#issuecomment-${id}` }))
    await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-comment', commentType: 'comment', commentId: String(id) }, new Date('2026-11-28T01:00:00Z'))
  }
  // Comment 1 was deleted while its webhook was missed; the update listings never show it.
  gateway.comments.set('1', null)
  const first = await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  expect(first.deleted).toBe(1)
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'comment', itemId: '1' }))?.kind).toBe('tombstone')
  const cursor = (await store.listIngestCursors(WORKSPACE_ID))[0]
  expect(cursor?.recheckAfter?.itemType).toBe('comment')
  // The next comparison continues after the 50 comments the first one read, and finishes the pass.
  gateway.comments.set('9', null)
  const second = await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-29T05:00:00Z'))
  expect(second.deleted).toBe(1)
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.recheckAfter).toBeUndefined()
})

test('rechecks stored issues, so one deleted while its webhook was missed is replaced, and passes over pull requests', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.issues.set(5, read({ itemId: '5', number: 5, title: 'MK-7 issue', url: 'https://github.com/acme/app/issues/5' }))
  gateway.issues.set(6, read({ itemId: '6', number: 6, kind: 'pull-request', title: 'MK-7 pull', url: 'https://github.com/acme/app/pull/6' }))
  for (const number of [5, 6]) {
    await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number }, new Date('2026-11-28T01:00:00Z'))
  }
  // Issue 5 was deleted; the update listings never show a deleted issue.
  gateway.issues.delete(5)
  gateway.issues.delete(6)
  const reads = gateway.issueReadOptions.length
  const result = await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  expect(result.deleted).toBe(1)
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'issue', itemId: '5' }))?.kind).toBe('tombstone')
  // The pull request is not read again, so its copy stays.
  expect(gateway.issueReadOptions.length - reads).toBe(1)
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'issue', itemId: '6' }))?.kind).toBe('record')
})

test('resolves references by the current names of renamed repositories', async () => {
  const { links, store, gateway, dependencies } = await fixtures()
  await links.saveRepositoryLink({
    workspaceId: WORKSPACE_ID,
    record: { ...link, repositoryId: '43', repository: 'acme/old-lib' },
  })
  // The run's repository was saved as `acme/old-app`; the run knows it as `acme/app`.
  const renamed = { ...link, repository: 'acme/old-app' }
  gateway.names.set('43', 'acme/lib')
  const sha = 'c'.repeat(40)
  gateway.commits.set(sha, read({
    itemType: 'commit', itemId: sha, kind: 'commit', title: 'Fix acme/lib#5 and acme/app#7', text: 'Fix acme/lib#5 and acme/app#7', branch: 'main',
  }))
  const result = await processGitHubActivityJob(dependencies, WORKSPACE_ID, renamed, reference, {
    kind: 'activity-push', branch: 'main', defaultBranch: true, shas: [sha], paths: [],
  }, new Date('2026-11-28T01:00:00Z'))
  expect(result.written).toBe(1)
  // Only the name another repository is referenced by is looked up.
  expect(gateway.nameLookups).toEqual(['acme/lib'])
  const stored = await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'commit', itemId: sha })
  expect(stored?.kind === 'record' ? stored.record.references : []).toEqual([
    { repositoryId: '43', number: 5 },
    { repositoryId: '42', number: 7 },
  ])
  // Names the links already know need no reads.
  gateway.nameLookups.length = 0
  const plain = 'd'.repeat(40)
  gateway.commits.set(plain, read({ itemType: 'commit', itemId: plain, kind: 'commit', title: 'See acme/app#7', text: '', branch: 'main' }))
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, renamed, reference, {
    kind: 'activity-push', branch: 'main', defaultBranch: true, shas: [plain], paths: [],
  }, new Date('2026-11-28T01:00:00Z'))
  expect(gateway.nameLookups).toEqual([])
  // A saved name GitHub no longer uses for the repository links nothing.
  const stale = 'f'.repeat(40)
  gateway.commits.set(stale, read({ itemType: 'commit', itemId: stale, kind: 'commit', title: 'See acme/old-lib#9', text: '', branch: 'main' }))
  expect((await processGitHubActivityJob(dependencies, WORKSPACE_ID, renamed, reference, {
    kind: 'activity-push', branch: 'main', defaultBranch: true, shas: [stale], paths: [],
  }, new Date('2026-11-28T01:00:00Z'))).written).toBe(0)
})

test('looks up only the names referenced, however many repositories are linked', async () => {
  const { links, store, gateway, dependencies } = await fixtures()
  for (let id = 43; id < 93; id += 1) {
    await links.saveRepositoryLink({ workspaceId: WORKSPACE_ID, record: { ...link, repositoryId: String(id), repository: `acme/repo-${id}` } })
    gateway.names.set(String(id), `acme/repo-${id}`)
  }
  const sha = 'a'.repeat(40)
  gateway.commits.set(sha, read({ itemType: 'commit', itemId: sha, kind: 'commit', title: 'Fix acme/repo-50#5', text: '', branch: 'main' }))
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, {
    kind: 'activity-push', branch: 'main', defaultBranch: true, shas: [sha], paths: [],
  }, new Date('2026-11-28T01:00:00Z'))
  expect(gateway.nameReads).toEqual([])
  expect(gateway.nameLookups).toEqual(['acme/repo-50'])
  const stored = await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'commit', itemId: sha })
  expect(stored?.kind === 'record' ? stored.record.references : []).toEqual([{ repositoryId: '50', number: 5 }])
})

test('stops looking up a name at the run\'s bound, however many installations hold links', async () => {
  const { links, gateway, dependencies } = await fixtures()
  for (let id = 43; id < 68; id += 1) {
    await links.saveRepositoryLink({ workspaceId: WORKSPACE_ID, record: { ...link, installationId: String(id), repositoryId: String(id), repository: `acme/repo-${id}` } })
  }
  const sha = 'b'.repeat(40)
  gateway.commits.set(sha, read({ itemType: 'commit', itemId: sha, kind: 'commit', title: 'Fix acme/unknown#5', text: '', branch: 'main' }))
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, {
    kind: 'activity-push', branch: 'main', defaultBranch: true, shas: [sha], paths: [],
  }, new Date('2026-11-28T01:00:00Z'))
  expect(gateway.nameLookups).toHaveLength(20)
})

test('fails a run whose repository name read fails so the job is retried', async () => {
  const { links, gateway, dependencies } = await fixtures()
  await links.saveRepositoryLink({ workspaceId: WORKSPACE_ID, record: { ...link, repositoryId: '43', repository: 'acme/old-lib' } })
  gateway.nameReadsFail = true
  const sha = 'e'.repeat(40)
  gateway.commits.set(sha, read({ itemType: 'commit', itemId: sha, kind: 'commit', title: 'Fix acme/lib#5', text: '', branch: 'main' }))
  await expect(processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, {
    kind: 'activity-push', branch: 'main', defaultBranch: true, shas: [sha], paths: [],
  }, new Date('2026-11-28T01:00:00Z'))).rejects.toThrow('GitHub is unavailable.')
})

test('skips the documents of a queued push to a branch that is no longer the default', async () => {
  const { gateway, dependencies } = await fixtures()
  gateway.defaultBranch = 'trunk'
  gateway.documents.set('docs/login.md', read({
    itemType: 'document', itemId: githubDocumentItemId('docs/login.md'), kind: 'document', title: 'Login', text: 'MK-3', path: 'docs/login.md',
  }))
  const result = await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, {
    kind: 'activity-push', branch: 'main', defaultBranch: true, shas: [], paths: ['docs/login.md'],
  }, new Date('2026-11-28T01:00:00Z'))
  expect(result.written).toBe(0)
  expect(gateway.documentReads).toEqual([])
})

test('keeps the stored branch of a pull request that a listing reads without one', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.issues.set(12, read({ kind: 'pull-request', title: 'Login', branch: 'mk-40-login' }))
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number: 12 }, new Date('2026-11-28T01:00:00Z'))
  gateway.updatedIssues = [read({ kind: 'pull-request', title: 'Login page', syncedAt: '2026-11-28T06:00:00.000Z' })]
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T06:00:00Z'))
  // The listing's title is written, and the branch kept from the stored copy still links MK-40.
  const stored = await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'issue', itemId: '12' })
  expect(stored?.kind === 'record' ? [stored.record.title, stored.record.branch] : undefined).toEqual(['Login page', 'mk-40-login'])
  expect((await store.listActivityByKey(WORKSPACE_ID, 'MK-40', 10)).items).toHaveLength(1)
})

test('removes the copies of an unlinked repository in batches and then its cursor', async () => {
  const { links, store, gateway, dependencies } = await fixtures()
  gateway.issues.set(12, read())
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number: 12 }, new Date('2026-11-28T01:00:00Z'))
  expect(await purgeUnlinkedGitHubActivity(dependencies, WORKSPACE_ID, new Set(['42']))).toBe(0)
  await links.deleteRepositoryLink({ workspaceId: WORKSPACE_ID, record: link, now: 'now' })
  expect(await purgeUnlinkedGitHubActivity(dependencies, WORKSPACE_ID, new Set())).toBe(1)
  expect(await store.listIngestCursors(WORKSPACE_ID)).toEqual([])
  expect((await store.listActivityByKey(WORKSPACE_ID, 'MK-7', 10)).items).toEqual([])
})

test('keeps the cursor when a copy is written after the purge listed it', async () => {
  const { links, store, gateway, dependencies } = await fixtures()
  gateway.issues.set(12, read())
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number: 12 }, new Date('2026-11-28T01:00:00Z'))
  await links.deleteRepositoryLink({ workspaceId: WORKSPACE_ID, record: link, now: 'now' })
  const listed = (await store.listIngestCursors(WORKSPACE_ID))[0]
  if (!listed) throw new Error('cursor expected')
  // The repository is linked again and a copy is written before the purge removes the cursor.
  await links.saveRepositoryLink({ workspaceId: WORKSPACE_ID, record: { ...link, revision: 2 } })
  gateway.issues.set(13, read({ itemId: '13', number: 13 }))
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, { ...link, revision: 2 }, reference, { kind: 'activity-issue', number: 13 }, new Date('2026-11-28T02:00:00Z'))
  await links.deleteRepositoryLink({ workspaceId: WORKSPACE_ID, record: { ...link, revision: 2 }, now: 'now' })
  await store.deleteIngestCursor(WORKSPACE_ID, listed)
  expect(await store.listIngestCursors(WORKSPACE_ID)).toHaveLength(1)
  // The next purge finds the copy through the cursor and removes both.
  expect(await purgeUnlinkedGitHubActivity(dependencies, WORKSPACE_ID, new Set())).toBe(2)
  expect(await store.listIngestCursors(WORKSPACE_ID)).toEqual([])
})

test('keeps a cursor made again after another purge removed the one a slower purge listed', async () => {
  const { links, store, gateway, dependencies } = await fixtures()
  gateway.issues.set(12, read())
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number: 12 }, new Date('2026-11-28T01:00:00Z'))
  await links.deleteRepositoryLink({ workspaceId: WORKSPACE_ID, record: link, now: 'now' })
  // A slow purge lists the cursor; a faster one removes the copy and the cursor first.
  const listed = (await store.listIngestCursors(WORKSPACE_ID))[0]
  if (!listed) throw new Error('cursor expected')
  expect(await purgeUnlinkedGitHubActivity(dependencies, WORKSPACE_ID, new Set())).toBe(1)
  // The repository is linked again, and one copy makes the cursor anew with the same count.
  await links.saveRepositoryLink({ workspaceId: WORKSPACE_ID, record: { ...link, revision: 2 } })
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, { ...link, revision: 2 }, reference, { kind: 'activity-issue', number: 12 }, new Date('2026-11-28T02:00:00Z'))
  await links.deleteRepositoryLink({ workspaceId: WORKSPACE_ID, record: { ...link, revision: 2 }, now: 'now' })
  const remade = (await store.listIngestCursors(WORKSPACE_ID))[0]
  expect(remade?.marks).toBe(listed.marks)
  // The slow purge's generation is gone, so it leaves the new cursor for the next purge.
  await store.deleteIngestCursor(WORKSPACE_ID, listed)
  expect(await store.listIngestCursors(WORKSPACE_ID)).toHaveLength(1)
  expect(await purgeUnlinkedGitHubActivity(dependencies, WORKSPACE_ID, new Set())).toBe(1)
  expect(await store.listIngestCursors(WORKSPACE_ID)).toEqual([])
})

test('leaves the copies alone when the repository is linked again during a purge', async () => {
  const { links, store, gateway, dependencies } = await fixtures()
  gateway.issues.set(12, read())
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number: 12 }, new Date('2026-11-28T01:00:00Z'))
  // The purge read the links before the administrator linked the repository again, so it removes
  // nothing and counts nothing.
  expect(await purgeUnlinkedGitHubActivity(dependencies, WORKSPACE_ID, new Set())).toBe(0)
  expect(await store.listIngestCursors(WORKSPACE_ID)).toHaveLength(1)
  expect((await store.listActivityByKey(WORKSPACE_ID, 'MK-7', 10)).items).toHaveLength(1)
  expect(await links.getRepositoryLink(WORKSPACE_ID, '42')).not.toBeNull()
})

test('lists a Work Item key with the items that refer to its issues, for readers of the link', async () => {
  const { links, store, gateway, dependencies } = await fixtures()
  gateway.issues.set(12, read())
  gateway.comments.set('5', read({
    itemType: 'comment', itemId: '5', kind: 'comment', title: '', text: 'Done in #12', url: 'https://github.com/acme/app/issues/12#issuecomment-5',
    updatedAt: '2026-11-28T02:00:00.000Z', syncedAt: '2026-11-28T02:00:00.000Z',
  }))
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number: 12 }, new Date('2026-11-28T01:00:00Z'))
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-comment', commentType: 'comment', commentId: '5' }, new Date('2026-11-28T02:00:00Z'))
  const listed = await listWorkItemGitHubActivity({ links, store }, WORKSPACE_ID, 'MK-7', { canReadLink: async () => true })
  expect(listed.items.map((item) => item.kind)).toEqual(['comment', 'issue'])
  expect(listed.items[1]).toMatchObject({ title: 'Fix login MK-7', excerpt: 'Details', number: 12, authorLogin: 'alice' })
  const denied = await listWorkItemGitHubActivity({ links, store }, WORKSPACE_ID, 'MK-7', { canReadLink: async () => false })
  expect(denied.items).toEqual([])
  // An unlinked repository's copies are hidden at once, before the reconcile removes them.
  await links.deleteRepositoryLink({ workspaceId: WORKSPACE_ID, record: link, now: 'now' })
  expect((await listWorkItemGitHubActivity({ links, store }, WORKSPACE_ID, 'MK-7', { canReadLink: async () => true })).items).toEqual([])
})

test('reads the links again before returning, so a link moved or removed during the read hides its copies', async () => {
  const { links, store, gateway, dependencies } = await fixtures()
  gateway.issues.set(12, read())
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number: 12 }, new Date('2026-11-28T01:00:00Z'))
  const listLinks = links.listRepositoryLinks.bind(links)
  const moveDuringRead = async (change: () => Promise<unknown>) => {
    links.listRepositoryLinks = async (workspaceId) => {
      const listed = await listLinks(workspaceId)
      await change()
      return listed
    }
  }
  // The caller may read only the link as it was when the listing began.
  const reader = { canReadLink: async (current: { revision: number }) => current.revision === 1 }
  await moveDuringRead(() => links.saveRepositoryLink({ workspaceId: WORKSPACE_ID, record: { ...link, revision: 2 }, expectedRevision: 1 }))
  expect((await listWorkItemGitHubActivity({ links, store }, WORKSPACE_ID, 'MK-7', reader)).items).toEqual([])
  // A link moved during the read that the caller may still read returns the copy under the new link.
  await moveDuringRead(() => links.saveRepositoryLink({ workspaceId: WORKSPACE_ID, record: { ...link, revision: 3 }, expectedRevision: 2 }))
  const checked: number[] = []
  const readable = await listReadableWorkItemGitHubActivity({ links, store }, WORKSPACE_ID, 'MK-7', {
    canReadLink: async (current) => {
      checked.push(current.revision)
      return true
    },
  })
  expect(readable.items.map((item) => item.link.revision)).toEqual([3])
  expect(checked).toEqual([2, 3])
  await moveDuringRead(() => links.deleteRepositoryLink({ workspaceId: WORKSPACE_ID, record: { ...link, revision: 3 }, now: 'now' }))
  expect((await listWorkItemGitHubActivity({ links, store }, WORKSPACE_ID, 'MK-7', { canReadLink: async () => true })).items).toEqual([])
})

test('says the list is cut when more issues mention the key than are followed', async () => {
  const { links, store, dependencies, gateway } = await fixtures()
  for (let number = 1; number <= 11; number += 1) {
    gateway.issues.set(number, read({ itemId: String(number), number, url: `https://github.com/acme/app/issues/${number}` }))
    await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number }, new Date('2026-11-28T01:00:00Z'))
  }
  const listed = await listWorkItemGitHubActivity({ links, store }, WORKSPACE_ID, 'MK-7', { canReadLink: async () => true })
  expect(listed.items).toHaveLength(11)
  expect(listed.truncated).toBe(true)
})

test('shows only copies that still mention the key or refer to a followed issue', async () => {
  const { links, store, gateway, dependencies } = await fixtures()
  gateway.issues.set(12, read())
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number: 12 }, new Date('2026-11-28T01:00:00Z'))
  // The copy changed after its index row was read, so the row is left behind.
  const reader = { canReadLink: async () => true }
  const listByKey = store.listActivityByKey.bind(store)
  store.listActivityByKey = async (workspaceId, key, limit) => {
    const page = await listByKey(workspaceId, key, limit)
    gateway.issues.set(12, read({ title: 'Renamed', syncedAt: '2026-11-28T02:00:00.000Z' }))
    await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number: 12 }, new Date('2026-11-28T02:00:00Z'))
    return page
  }
  expect((await listWorkItemGitHubActivity({ links, store }, WORKSPACE_ID, 'MK-7', reader)).items).toEqual([])
})

test('stores one copy when an activity job runs twice, as after a fan-out retry', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.issues.set(12, read())
  const job = { kind: 'activity-issue' as const, number: 12 }
  expect(await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, job, new Date('2026-11-28T01:00:00Z'))).toMatchObject({ written: 1 })
  // The second run reads the issue anew, as GitHub stamps each read with its own time, and rewrites
  // the copy in place: one copy, one index row per key, and the newer read kept.
  gateway.issues.set(12, read({ syncedAt: '2026-11-28T01:00:01.000Z' }))
  expect(await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, job, new Date('2026-11-28T01:00:01Z'))).toMatchObject({ written: 1, deleted: 0 })
  const listed = (await store.listActivityByKey(WORKSPACE_ID, 'MK-7', 10)).items
  expect(listed).toHaveLength(1)
  const stored = await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'issue', itemId: '12' })
  expect(stored?.kind === 'record' ? stored.record.syncedAt : undefined).toBe('2026-11-28T01:00:01.000Z')
  expect((await store.listRepositoryActivity(WORKSPACE_ID, '42', { limit: 10 })).items).toHaveLength(1)
})

test('reconciles pull requests even when the ingest cursors cannot be read, then reports the failure', async () => {
  const { links, store, gateway } = await fixtures()
  let openReads = 0
  const snapshots: GitHubAppGateway = {
    async listRepositories() { return { repositories: [], incomplete: false } },
    async readRepositoryName() { return 'acme/app' },
    async readPullRequests() { return { snapshots: [], missing: [] } },
    async readCommitPullRequests() { return [] },
    async readOpenPullRequests() { openReads += 1; return { snapshots: [], incomplete: false } },
  }
  store.listIngestCursors = async () => { throw new Error('corrupt cursor') }
  const dependencies = {
    store: links, gateway: snapshots, queue: new InMemoryGitHubSyncQueue(), notifications: new InMemoryGitHubNotificationSink(), activity: { store, gateway },
  }
  await expect(reconcileGitHubPullRequests(dependencies, WORKSPACE_ID, new Date('2026-11-28T05:00:00Z'), () => undefined)).rejects.toThrow('corrupt cursor')
  expect(openReads).toBe(1)
  expect(gateway.since).toEqual([])
})

test('runs ingest jobs through the sync worker and compares once a day in the reconcile', async () => {
  const { links, store, gateway } = await fixtures()
  gateway.issues.set(12, read())
  let currentName: string | null = 'acme/app'
  const snapshots: GitHubAppGateway = {
    async listRepositories() { return { repositories: [], incomplete: false } },
    async readRepositoryName() { return currentName },
    async readPullRequests() { return { snapshots: [], missing: [] } },
    async readCommitPullRequests() { return [] },
    async readOpenPullRequests() { return { snapshots: [], incomplete: false } },
  }
  const queue = new InMemoryGitHubSyncQueue()
  const notifications = new InMemoryGitHubNotificationSink()
  const job = { ...reference, attempt: 0, kind: 'activity-issue' as const, number: 12 }
  // Without ingest adapters the job is acknowledged without reading.
  expect(await processGitHubSyncJob({ store: links, gateway: snapshots, queue, notifications }, WORKSPACE_ID, job, new Date()))
    .toMatchObject({ skipped: true })
  const dependencies = { store: links, gateway: snapshots, queue, notifications, activity: { store, gateway } }
  // The job names the repository as it was queued; it is read under its current name.
  expect(await processGitHubSyncJob(dependencies, WORKSPACE_ID, { ...job, repository: 'acme/old-name' }, new Date('2026-11-28T01:00:00Z')))
    .toMatchObject({ skipped: false, written: 1 })
  expect(gateway.repositories).toEqual(['acme/app'])
  // A repository the installation can no longer read is skipped.
  currentName = null
  expect(await processGitHubSyncJob(dependencies, WORKSPACE_ID, job, new Date('2026-11-28T01:30:00Z'))).toMatchObject({ skipped: true })
  currentName = 'acme/app'
  gateway.updatedIssues = [read({ itemId: '13', number: 13, title: 'MK-9', syncedAt: '2026-11-28T05:00:00.000Z' })]
  // The comparison reads stored issues again, and issue 13 is still there.
  gateway.issues.set(13, read({ itemId: '13', number: 13, title: 'MK-9', syncedAt: '2026-11-28T05:00:00.000Z' }))
  await reconcileGitHubPullRequests(dependencies, WORKSPACE_ID, new Date('2026-11-28T05:00:00Z'), () => undefined)
  expect(gateway.since).toHaveLength(1)
  // The next hourly run does not compare again.
  await reconcileGitHubPullRequests(dependencies, WORKSPACE_ID, new Date('2026-11-28T06:00:00Z'), () => undefined)
  expect(gateway.since).toHaveLength(1)
  expect((await store.listActivityByKey(WORKSPACE_ID, 'MK-9', 10)).items).toHaveLength(1)
})

test('parses REST issues, pull requests, comments, reviews, check suites, and documents', () => {
  const syncedAt = '2026-11-28T01:00:00.000Z'
  const issue = { number: 12, title: ' Login ', body: null, user: { login: 'alice' }, html_url: 'https://github.com/acme/app/issues/12', state: 'open', created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-02T00:00:00Z' }
  expect(parseGitHubIssue(issue, reference, syncedAt)).toMatchObject({ kind: 'issue', title: 'Login', text: '', state: 'open', updatedAt: '2026-11-02T00:00:00.000Z' })
  expect(parseGitHubIssue({ ...issue, pull_request: { merged_at: '2026-11-03T00:00:00Z' } }, reference, syncedAt)).toMatchObject({ kind: 'pull-request', state: 'merged' })
  expect(parseGitHubPullRequest({ ...issue, head: { ref: 'mk-1-x' }, merged_at: null, state: 'closed' }, reference, syncedAt))
    .toMatchObject({ kind: 'pull-request', branch: 'mk-1-x', state: 'closed' })
  expect(() => parseGitHubIssue({ ...issue, html_url: 'https://evil.example/x' }, reference, syncedAt)).toThrow()
  expect(parseGitHubComment({ id: 5, body: 'hi', issue_url: 'https://api.github.com/repos/acme/app/issues/12', html_url: 'https://github.com/acme/app/issues/12#issuecomment-5', updated_at: '2026-11-02T00:00:00Z' }, 'comment', reference, syncedAt))
    .toMatchObject({ itemType: 'comment', itemId: '5', number: 12 })
  expect(parseGitHubReview({ id: 9, state: 'CHANGES_REQUESTED', body: 'see', html_url: 'https://github.com/acme/app/pull/12#pullrequestreview-9', submitted_at: '2026-11-02T00:00:00Z' }, 12, reference, syncedAt))
    .toMatchObject({ itemType: 'review', state: 'changes-requested', number: 12 })
  expect(parseGitHubCheckSuite({ id: 3, app: { name: 'GitHub Actions' }, conclusion: 'failure', head_branch: 'mk-1-x', head_sha: 'a'.repeat(40), pull_requests: [{ number: 12 }], updated_at: '2026-11-02T00:00:00Z' }, reference, syncedAt))
    .toMatchObject({ title: 'GitHub Actions', state: 'failure', number: 12, url: `https://github.com/acme/app/commit/${'a'.repeat(40)}/checks?check_suite_id=3` })
  const content = Buffer.from('# Spec\nMK-1').toString('base64')
  const sha = 'c'.repeat(40)
  expect(parseGitHubBlobDocument({ sha, size: 11, encoding: 'base64', content }, 'docs/a b.md', sha, 'main', reference, syncedAt))
    .toMatchObject({ title: 'Spec', text: '# Spec\nMK-1', blobSha: sha, itemId: githubDocumentItemId('docs/a b.md'), url: 'https://github.com/acme/app/blob/main/docs/a%20b.md' })
  // A malformed answer, or one for another blob, fails, so it does not remove the copy.
  expect(() => parseGitHubBlobDocument(null, 'docs/a.md', sha, 'main', reference, syncedAt)).toThrow()
  expect(() => parseGitHubBlobDocument({}, 'docs/a.md', sha, 'main', reference, syncedAt)).toThrow()
  expect(() => parseGitHubBlobDocument({ sha: 'd'.repeat(40), size: 11, encoding: 'base64', content }, 'docs/a.md', sha, 'main', reference, syncedAt)).toThrow()
  expect(() => parseGitHubBlobDocument({ sha, size: 2, encoding: 'base64' }, 'docs/a.md', sha, 'main', reference, syncedAt)).toThrow()
  // A blob past the size bound, in another encoding, or not UTF-8 text is rejected, not malformed.
  expect(parseGitHubBlobDocument({ sha, size: 2_000_000, encoding: 'base64', content: '' }, 'docs/a.md', sha, 'main', reference, syncedAt)).toBeNull()
  expect(parseGitHubBlobDocument({ sha, size: 2, encoding: 'utf-8', content: 'hi' }, 'docs/a.md', sha, 'main', reference, syncedAt)).toBeNull()
  expect(parseGitHubBlobDocument({ sha, size: 2, encoding: 'base64', content: Buffer.from([0xff, 0xfe]).toString('base64') }, 'docs/a.md', sha, 'main', reference, syncedAt))
    .toBeNull()
})

test('writes nothing once the tenant began closing', async () => {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  const transactions: unknown[] = []
  Object.defineProperty(client, 'send', {
    configurable: true,
    value: async (command: unknown): Promise<unknown> => {
      if (command instanceof GetCommand) return {}
      transactions.push(command)
      throw Object.assign(new Error('Transaction cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
      })
    },
  })
  const tenantCheck = { ConditionCheck: { TableName: 'tenant-table', Key: { workspaceId: WORKSPACE_ID, recordKey: 'PROFILE' }, ConditionExpression: 'lifecycleStatus = :active' } }
  const store = new DynamoDbGitHubActivityStore('planning-table', client, () => tenantCheck)
  const record = toGitHubActivityRecord(read(), new Map())
  expect(await store.putActivity(WORKSPACE_ID, record, 1)).toBe('stale')
  expect(await store.deleteActivity(WORKSPACE_ID, record, '2026-11-28T02:00:00.000Z', 1)).toBe('stale')
  expect(transactions).toHaveLength(2)
  expect(transactions.every((command) => command instanceof TransactWriteCommand && command.input.TransactItems?.[2] === tenantCheck)).toBe(true)
})

test('writes a copy again over a tombstone of the same time that landed after the copy was read', async () => {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  const stored = toGitHubActivityRecord(read({ text: 'MK-7', syncedAt: '2026-11-28T02:00:00.000Z' }), new Map())
  const recordKey = 'GITHUB_ITEM#42#issue#12'
  let row: Record<string, unknown> = { workspaceId: WORKSPACE_ID, recordKey, entryType: 'github-activity', schemaVersion: 1, ...stored }
  const transactions: TransactWriteCommand[] = []
  Object.defineProperty(client, 'send', {
    configurable: true,
    value: async (command: unknown): Promise<unknown> => {
      if (command instanceof GetCommand) return { Item: structuredClone(row) }
      if (!(command instanceof TransactWriteCommand)) throw new Error('unexpected command')
      transactions.push(command)
      if (transactions.length === 1) {
        // Another run stores a tombstone of the copy's time between this write's read and its transaction.
        row = { workspaceId: WORKSPACE_ID, recordKey, entryType: 'github-activity-tombstone', schemaVersion: 1, repositoryId: '42', itemType: 'issue', itemId: '12', syncedAt: stored.syncedAt }
      }
      const put = command.input.TransactItems?.[0]?.Put
      // The condition compares both the entry type and the read time, or a tombstone of the same
      // time would pass for the copy.
      expect(put?.ConditionExpression).toBe('#syncedAt = :currentSyncedAt AND entryType = :currentEntryType')
      expect(put?.ExpressionAttributeNames).toMatchObject({ '#syncedAt': 'syncedAt' })
      const values = put?.ExpressionAttributeValues ?? {}
      if (values[':currentEntryType'] !== row.entryType || values[':currentSyncedAt'] !== row.syncedAt) {
        throw Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }] })
      }
      return {}
    },
  })
  const store = new DynamoDbGitHubActivityStore('planning-table', client)
  const newer = toGitHubActivityRecord(read({ text: 'MK-7', syncedAt: '2026-11-28T03:00:00.000Z' }), new Map())
  expect(await store.putActivity(WORKSPACE_ID, newer, 1)).toBe('written')
  // The first transaction expected the copy and failed; the second read the tombstone, whose index
  // rows are gone, so it puts the copy's index rows back.
  expect(transactions).toHaveLength(2)
  const indexPuts = (transactions[1]?.input.TransactItems ?? []).flatMap((item) => (item.Put && String(item.Put.Item?.recordKey).startsWith('GITHUB_KEY#') ? [item.Put] : []))
  expect(indexPuts).toHaveLength(1)
})

test('fails a write that loses every race so the job runs again', async () => {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  Object.defineProperty(client, 'send', {
    configurable: true,
    value: async (command: unknown): Promise<unknown> => {
      if (command instanceof GetCommand) return {}
      throw Object.assign(new Error('Transaction cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
      })
    },
  })
  const store = new DynamoDbGitHubActivityStore('planning-table', client)
  const record = toGitHubActivityRecord(read(), new Map())
  await expect(store.putActivity(WORKSPACE_ID, record, 1)).rejects.toMatchObject({ code: 'GitHubActivityWriteContended', retryable: true })
  await expect(store.deleteActivity(WORKSPACE_ID, record, '2026-11-28T02:00:00.000Z', 1))
    .rejects.toMatchObject({ code: 'GitHubActivityWriteContended', retryable: true })
})

test('reads Work Item keys from branch names joined by hyphens or slashes, but not from a document\'s branch', () => {
  const keys = (branch: string) => extractGitHubActivityReferences({ texts: [], branch, repositoryId: '42', repositoryIdsByName: new Map() }).workItemKeys
  expect(keys('fix-mk-123-login')).toEqual(['MK-123'])
  expect(keys('feature/mk-123-login')).toEqual(['MK-123'])
  expect(keys('mk-123')).toEqual(['MK-123'])
  // A key runs up to a separator: `mk-123login` is not `MK-123`.
  expect(keys('fix-mk-123login')).toEqual([])
  // The default branch a document was read from says nothing about which Work Item it is for.
  const document = read({ itemType: 'document', itemId: githubDocumentItemId('docs/a.md'), kind: 'document', title: 'A', text: '', path: 'docs/a.md', branch: 'mk-1-dev' })
  expect(toGitHubActivityRecord(document, new Map()).workItemKeys).toEqual([])
})

test('matches patterns with several double-star segments and stars in one segment quickly', () => {
  expect(isGitHubDocumentPath('docs/a/b/c/spec.md', ['docs/**/b/**/*.md'])).toBe(true)
  expect(isGitHubDocumentPath('docs/a-b-c.md', ['docs/a*b*c.md'])).toBe(true)
  expect(isGitHubDocumentPath('docs/a-c-b.md', ['docs/a*b*c.md'])).toBe(false)
  expect(isGitHubDocumentPath('docs/abc.md', ['docs/abc*.md'])).toBe(true)
  expect(isGitHubDocumentPath('docs/ab.md', ['docs/a*b*b.md'])).toBe(false)
  const deep = `${Array.from({ length: 60 }, () => 'aaaa').join('/')}/b.md`
  const pattern = `${Array.from({ length: 10 }, () => '**').join('/')}/a*a*a*a*a*c.md`
  const started = performance.now()
  expect(isGitHubDocumentPath(deep, [pattern])).toBe(false)
  expect(performance.now() - started).toBeLessThan(1_000)
})

test('keeps each listing at its own position, so a stalled issue listing does not skip comments', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.updatedIssues = [read({ updatedAt: '2026-11-20T03:00:00.000Z' })]
  gateway.updatedIssuesIncomplete = true
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T06:00:00Z'))
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T07:00:00Z'))
  expect(gateway.firstPages).toEqual([1, 1, 10])
  // The comment listing was complete each time, so it reads its own window from page 1.
  expect(gateway.commentFirstPages).toEqual([1, 1, 1])
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.listings?.comment).toEqual({ readAt: '2026-11-28T07:00:00.002Z' })
})

test('compares documents and the other listings when GitHub refuses one listing, then reports it', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.files = [{ path: 'docs/a.md', blobSha: '1'.repeat(40) }]
  gateway.documents.set('docs/a.md', read({
    itemType: 'document', itemId: githubDocumentItemId('docs/a.md'), kind: 'document', title: 'A', text: 'MK-5', path: 'docs/a.md', blobSha: '1'.repeat(40),
  }))
  gateway.commentListingError = new Error('Resource not accessible by integration')
  await expect(compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z')))
    .rejects.toThrow('Resource not accessible by integration')
  expect(gateway.documentReads).toEqual(['docs/a.md'])
  const cursor = (await store.listIngestCursors(WORKSPACE_ID))[0]
  expect(cursor?.listings?.issue).toEqual({ readAt: '2026-11-28T05:00:00.001Z' })
  // The refused first listing keeps the start of its window, so a day later it still reads from there.
  expect(cursor?.listings?.comment).toEqual({ readAt: '2026-11-28T05:00:00.000Z', startFrom: '2026-08-30T05:00:00.000Z' })
  gateway.commentListingError = null
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-29T05:00:00Z'))
  expect(gateway.commentSince).toEqual(['2026-08-30T05:00:00.000Z', '2026-08-30T05:00:00.000Z'])
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.listings?.comment).toEqual({ readAt: '2026-11-29T05:00:00.002Z' })
})

test('reads the other repositories\' names again for a later write after a failed name read', async () => {
  const { links, store, gateway, dependencies } = await fixtures()
  await links.saveRepositoryLink({ workspaceId: WORKSPACE_ID, record: { ...link, repositoryId: '43', repository: 'acme/lib' } })
  gateway.names.set('43', 'acme/lib')
  gateway.updatedIssues = [read({ text: 'See acme/lib#5' })]
  gateway.issues.set(12, read({ text: 'See acme/lib#5' }))
  gateway.files = [{ path: 'docs/a.md', blobSha: '1'.repeat(40) }]
  gateway.documents.set('docs/a.md', read({
    itemType: 'document', itemId: githubDocumentItemId('docs/a.md'), kind: 'document', title: 'A', text: 'MK-5 acme/lib#5', path: 'docs/a.md', blobSha: '1'.repeat(40),
  }))
  // The first name read fails while the document is written; the comparison goes on.
  let reads = 0
  const lookUp = gateway.readRepositoryIdByName.bind(gateway)
  gateway.readRepositoryIdByName = async (installationId, repository) => {
    reads += 1
    if (reads === 1) throw new Error('GitHub is unavailable.')
    return lookUp(installationId, repository)
  }
  await expect(compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))).rejects.toThrow('GitHub is unavailable.')
  // The issue written later still links its reference, as the names were read again.
  const stored = await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'issue', itemId: '12' })
  expect(stored?.kind === 'record' ? stored.record.references : []).toEqual([{ repositoryId: '43', number: 5 }])
})

test('moves through a second with more updates than one run writes, item by item', async () => {
  const { store, gateway, dependencies } = await fixtures()
  let time = Date.parse('2026-11-28T05:00:00Z')
  gateway.issuePageSize = 2
  gateway.updatedIssues = Array.from({ length: 9 }, (_, index) => read({
    itemId: String(index + 1), number: index + 1, url: `https://github.com/acme/app/issues/${index + 1}`, updatedAt: '2026-11-20T03:00:00.000Z',
  }))
  const writes: string[] = []
  // Each write takes 41 seconds, so a run writes three before its two minutes run out.
  const put = store.putActivity.bind(store)
  store.putActivity = async (workspaceId, record, linkRevision) => {
    time += 41_000
    writes.push(record.itemId)
    return put(workspaceId, record, linkRevision)
  }
  const timed = { ...dependencies, clock: () => new Date(time) }
  for (let run = 0; run < 8 && (await store.listIngestCursors(WORKSPACE_ID))[0]?.listings?.issue?.continueFrom !== undefined || run === 0; run += 1) {
    await compareGitHubRepository(timed, WORKSPACE_ID, link, reference, new Date(time))
    time += 60 * 60 * 1000
  }
  // The second run cannot move past the second by time, so later runs continue after the last item
  // they wrote, starting at a page a little before it.
  expect(writes).toEqual(['1', '2', '3', '1', '2', '3', '4', '5', '6', '7', '8', '9'])
  expect(gateway.firstPages).toEqual([1, 1, 1, 3])
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.listings?.issue?.continueFrom).toBeUndefined()
})

test('does not pass over an unread item when the last item written moves out of its second', async () => {
  const { store, gateway, dependencies } = await fixtures()
  let time = Date.parse('2026-11-28T05:00:00Z')
  gateway.issuePageSize = 2
  gateway.updatedIssues = Array.from({ length: 9 }, (_, index) => read({
    itemId: String(index + 1), number: index + 1, url: `https://github.com/acme/app/issues/${index + 1}`, updatedAt: '2026-11-20T03:00:00.000Z',
  }))
  const writes: string[] = []
  const put = store.putActivity.bind(store)
  store.putActivity = async (workspaceId, record, linkRevision) => {
    time += 41_000
    writes.push(record.itemId)
    return put(workspaceId, record, linkRevision)
  }
  const timed = { ...dependencies, clock: () => new Date(time) }
  for (let run = 0; run < 8 && (await store.listIngestCursors(WORKSPACE_ID))[0]?.listings?.issue?.continueFrom !== undefined || run === 0; run += 1) {
    await compareGitHubRepository(timed, WORKSPACE_ID, link, reference, new Date(time))
    time += 60 * 60 * 1000
    if (run === 1) {
      // Issue 3, the last one written, is edited: it leaves the second and the rest move forward.
      const edited = gateway.updatedIssues.find((item) => item.itemId === '3')
      if (!edited) throw new Error('issue 3 is listed')
      gateway.updatedIssues = [...gateway.updatedIssues.filter((item) => item !== edited), { ...edited, updatedAt: '2026-11-28T06:30:00.000Z' }]
    }
  }
  // Issue 3, the item to continue after, is gone from its second, so the next run writes that page
  // again rather than guess its place; issue 4, which took the place of issue 3, is still written.
  expect(writes).toEqual(['1', '2', '3', '1', '2', '3', '1', '2', '4', '5', '6', '7', '8', '9', '3'])
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.listings?.issue?.continueFrom).toBeUndefined()
})

test('writes one item past the time a continuation\'s forced page used up, so the next run moves on', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.issuePageSize = 2
  gateway.issuePagesPerRead = 10
  gateway.updatedIssues = Array.from({ length: 5 }, (_, index) => read({
    itemId: String(index + 1), number: index + 1, url: `https://github.com/acme/app/issues/${index + 1}`, updatedAt: '2026-11-20T03:00:00.000Z',
  }))
  let time = Date.parse('2026-11-28T05:00:00Z')
  // Past half its time once it starts, so a run reads only what it must.
  let started = false
  const clock = () => {
    const at = started ? time + 61_000 : time
    started = true
    return new Date(at)
  }
  // A first read and a stalled one read one page each.
  for (let run = 0; run < 2; run += 1) {
    await compareGitHubRepository({ ...dependencies, clock }, WORKSPACE_ID, link, reference, new Date(time))
    time += 60 * 60 * 1000
    started = false
  }
  // The next run continues; its forced page uses the rest of its time.
  const listUpdatedIssues = gateway.listUpdatedIssues.bind(gateway)
  gateway.listUpdatedIssues = async (...args) => {
    const listed = await listUpdatedIssues(...args)
    time += 120_000
    return listed
  }
  const before = (await store.listIngestCursors(WORKSPACE_ID))[0]?.listings?.issue
  await compareGitHubRepository({ ...dependencies, clock }, WORKSPACE_ID, link, reference, new Date(time))
  const after = (await store.listIngestCursors(WORKSPACE_ID))[0]?.listings?.issue
  expect(before?.continueAfter).toBe('issue#2')
  expect(after?.continueAfter).toBe('issue#3')
})

test('moves on when each run reads only one page of a second with more updates than that', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.issuePageSize = 2
  gateway.issuePagesPerRead = 10
  gateway.updatedIssues = Array.from({ length: 5 }, (_, index) => read({
    itemId: String(index + 1), number: index + 1, url: `https://github.com/acme/app/issues/${index + 1}`, updatedAt: '2026-11-20T03:00:00.000Z',
  }))
  let time = Date.parse('2026-11-28T05:00:00Z')
  for (let run = 0; run < 8 && (await store.listIngestCursors(WORKSPACE_ID))[0]?.listings?.issue?.continueFrom !== undefined || run === 0; run += 1) {
    // Past half its time once it starts, so a run reads only what it must.
    let started = false
    const clock = () => {
      const at = started ? time + 61_000 : time
      started = true
      return new Date(at)
    }
    await compareGitHubRepository({ ...dependencies, clock }, WORKSPACE_ID, link, reference, new Date(time))
    time += 60 * 60 * 1000
  }
  // A first read and a stalled one read one page each; a continuation reads the page before the
  // first item it did not reach and that page, so every run after the second moves on a page.
  expect(gateway.firstPages).toEqual([1, 1, 1, 2])
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.listings?.issue?.continueFrom).toBeUndefined()
})

test('writes a tombstone over a copy read in the same millisecond, and keeps it against that copy', async () => {
  const { store } = await fixtures()
  const syncedAt = '2026-11-28T05:00:00.000Z'
  const copy = toGitHubActivityRecord(read({ itemType: 'comment', itemId: '5', kind: 'comment', title: '', text: 'MK-7', url: 'https://github.com/acme/app/issues/12#issuecomment-5', syncedAt }), new Map())
  const target = { repositoryId: '42', itemType: 'comment' as const, itemId: '5' }
  expect(await store.putActivity(WORKSPACE_ID, copy, 1)).toBe('written')
  // Two runs read the comment in the same millisecond, one before and one after it was deleted.
  expect(await store.deleteActivity(WORKSPACE_ID, target, syncedAt, 1)).toBe('deleted')
  expect(await store.putActivity(WORKSPACE_ID, copy, 1)).toBe('stale')
  expect(await store.deleteActivity(WORKSPACE_ID, target, syncedAt, 1)).toBe('stale')
  expect((await store.getActivity(WORKSPACE_ID, target))?.kind).toBe('tombstone')
})

test('saves where a comparison stopped when it runs out of time and continues there', async () => {
  const { store, gateway, dependencies } = await fixtures()
  let time = Date.parse('2026-11-28T05:00:00Z')
  gateway.updatedIssues = [10, 20, 30].map((minute, index) => read({
    itemId: String(index + 1), number: index + 1, url: `https://github.com/acme/app/issues/${index + 1}`, updatedAt: `2026-11-20T03:${minute}:00.000Z`,
  }))
  // The recheck of stored issues reads them again.
  for (const issue of gateway.updatedIssues) if (issue.number !== undefined) gateway.issues.set(issue.number, issue)
  gateway.files = [{ path: 'docs/a.md', blobSha: '1'.repeat(40) }]
  gateway.documents.set('docs/a.md', read({
    itemType: 'document', itemId: githubDocumentItemId('docs/a.md'), kind: 'document', title: 'A', text: 'MK-5', path: 'docs/a.md', blobSha: '1'.repeat(40),
  }))
  // Each write takes a minute, so the budget runs out after two.
  const put = store.putActivity.bind(store)
  store.putActivity = async (workspaceId, record, linkRevision) => {
    time += 61_000
    return put(workspaceId, record, linkRevision)
  }
  const result = await compareGitHubRepository({ ...dependencies, clock: () => new Date(time) }, WORKSPACE_ID, link, reference, new Date(time))
  // The documents are compared first, so the document and one issue are written.
  expect(result.written).toBe(2)
  expect(gateway.documentReads).toEqual(['docs/a.md'])
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'document', itemId: githubDocumentItemId('docs/a.md') }))?.kind).toBe('record')
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'issue', itemId: '1' }))?.kind).toBe('record')
  expect(await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'issue', itemId: '2' })).toBeNull()
  const cursor = (await store.listIngestCursors(WORKSPACE_ID))[0]
  expect(cursor?.listings?.issue?.continueFrom).toBe('2026-11-20T03:10:00.000Z')
  expect(cursor?.unfinished).toBe(true)
  // The comment listings never started; the first of them keeps the start of its 90-day window.
  expect(cursor?.listings?.comment?.startFrom).toBe('2026-08-30T05:00:00.000Z')
  expect(isGitHubComparisonDue(cursor, link, new Date(time + 60 * 60 * 1000))).toBe(true)
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date(time + 60 * 60 * 1000))
  expect(gateway.since.at(-1)).toBe('2026-11-20T03:09:59.000Z')
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.unfinished).toBeUndefined()
  // The resumed run writes the issues the first one did not reach.
  for (const itemId of ['2', '3']) {
    expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'issue', itemId }))?.kind).toBe('record')
  }
})

test('continues an unfinished comparison at the next hourly run even when no listing was cut', () => {
  const cursor = { repositoryId: '42', reconciledAt: '2026-11-28T05:00:00.000Z', linkRevision: 1, listings: { issue: { readAt: '2026-11-28T05:00:00.000Z' } } }
  expect(isGitHubComparisonDue(cursor, link, new Date('2026-11-28T06:00:00Z'))).toBe(false)
  expect(isGitHubComparisonDue({ ...cursor, unfinished: true }, link, new Date('2026-11-28T06:00:00Z'))).toBe(true)
})

test('removes a comment found gone later in the same comparison that listed it', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.updatedComments = [read({ itemType: 'comment', itemId: '5', kind: 'comment', title: '', text: 'MK-7', url: 'https://github.com/acme/app/issues/12#issuecomment-5' })]
  // Deleted after the listing read it and before the recheck asked for it.
  gateway.comments.set('5', null)
  const result = await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  expect(result).toMatchObject({ written: 1, deleted: 1 })
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'comment', itemId: '5' }))?.kind).toBe('tombstone')
})

test('stores the reviews and check suites of a pull request a comparison lists, and rechecks unfinished suites', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.updatedIssues = [read({ kind: 'pull-request', branch: undefined })]
  const suite = read({ itemType: 'check-suite', itemId: '9', kind: 'check-suite', title: 'CI', text: '', url: 'https://github.com/acme/app', state: 'in_progress' })
  gateway.pullRequestActivity.set(12, [
    read({ itemType: 'review', itemId: '7', kind: 'review', title: '', text: 'MK-7', url: 'https://github.com/acme/app/pull/12#pullrequestreview-7', state: 'approved' }),
    suite,
  ])
  // The suite finished after the pull request was read; the recheck of the same run reads that.
  gateway.checkSuites.set('9', { ...suite, state: 'success', syncedAt: '2026-11-28T05:30:00.000Z' })
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  const review = await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'review', itemId: '7' })
  expect(review?.kind === 'record' ? review.record.state : undefined).toBe('approved')
  const stored = await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'check-suite', itemId: '9' })
  expect(stored?.kind === 'record' ? stored.record.state : undefined).toBe('success')
  // A finished suite does not change, so it is not read again.
  gateway.updatedIssues = []
  gateway.checkSuites.set('9', { ...suite, state: 'failure', syncedAt: '2026-11-29T05:30:00.000Z' })
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-29T05:00:00Z'))
  const kept = await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'check-suite', itemId: '9' })
  expect(kept?.kind === 'record' ? kept.record.state : undefined).toBe('success')
})

test('writes none of a pull request\'s reviews read while its repository\'s name went to another one', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.updatedIssues = [read({ kind: 'pull-request', branch: undefined })]
  gateway.pullRequestActivity.set(12, [
    read({ itemType: 'review', itemId: '7', kind: 'review', title: '', text: 'MK-7', url: 'https://github.com/acme/app/pull/12#pullrequestreview-7', state: 'approved' }),
  ])
  // The repository is renamed after the listing confirmed its name, while the reviews are read.
  const listPullRequestActivity = gateway.listPullRequestActivity.bind(gateway)
  gateway.listPullRequestActivity = async (...args) => {
    const activity = await listPullRequestActivity(...args)
    gateway.names.set('42', 'acme/renamed')
    return activity
  }
  await expect(compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))).rejects.toThrow()
  expect(await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'review', itemId: '7' })).toBeNull()
  // The pull request is kept, so its reviews are read again once the name is confirmed.
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.pullRequestRetries).toEqual([12])
})

test('goes on with a listing when a pull request\'s reviews cannot be read, then reports the failure', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.updatedIssues = [
    read({ kind: 'pull-request', branch: undefined }),
    read({ itemId: '13', number: 13, url: 'https://github.com/acme/app/issues/13', updatedAt: '2026-11-28T03:00:00.000Z' }),
  ]
  gateway.issues.set(13, read({ itemId: '13', number: 13, url: 'https://github.com/acme/app/issues/13', updatedAt: '2026-11-28T03:00:00.000Z' }))
  gateway.listPullRequestActivity = async () => { throw new Error('GitHub is unavailable.') }
  await expect(compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))).rejects.toThrow('GitHub is unavailable.')
  // The issue after the pull request is still written, and the listing moves on.
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'issue', itemId: '13' }))?.kind).toBe('record')
  const cursor = (await store.listIngestCursors(WORKSPACE_ID))[0]
  expect(cursor?.listings?.issue).toEqual({ readAt: '2026-11-28T05:00:00.001Z' })
  // The pull request is kept, and the next comparison reads its reviews though the listing no longer shows it.
  expect(cursor?.pullRequestRetries).toEqual([12])
  gateway.updatedIssues = []
  gateway.issues.set(12, read({ kind: 'pull-request', branch: undefined }))
  const review = read({ itemType: 'review', itemId: '7', kind: 'review', title: '', text: 'MK-7', url: 'https://github.com/acme/app/pull/12#pullrequestreview-7' })
  gateway.listPullRequestActivity = async (_reference, _number, syncedAt) => ({ items: [{ ...review, syncedAt }] })
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-29T05:00:00Z'))
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'review', itemId: '7' }))?.kind).toBe('record')
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.pullRequestRetries).toBeUndefined()
})

test('stops a listing before a pull request whose reviews cannot be kept once 50 are waiting', async () => {
  const { store, gateway, dependencies } = await fixtures()
  /**
   * Builds the listed pull request at a position, each a minute after the one before.
   *
   * @param index - Position in the listing.
   * @returns The pull request.
   */
  const pullRequest = (index: number): GitHubActivityRead => read({
    kind: 'pull-request',
    branch: undefined,
    itemId: String(100 + index),
    number: 100 + index,
    url: `https://github.com/acme/app/pull/${100 + index}`,
    updatedAt: new Date(Date.parse('2026-11-28T00:00:00Z') + index * 60_000).toISOString(),
  })
  gateway.updatedIssues = Array.from({ length: 52 }, (_, index) => pullRequest(index))
  for (const item of gateway.updatedIssues) if (item.number !== undefined) gateway.issues.set(item.number, item)
  gateway.listPullRequestActivity = async () => { throw new Error('GitHub is unavailable.') }
  await expect(compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))).rejects.toThrow('GitHub is unavailable.')
  const cursor = (await store.listIngestCursors(WORKSPACE_ID))[0]
  expect(cursor?.pullRequestRetries).toEqual(Array.from({ length: 50 }, (_, index) => 100 + index))
  // The listing stops after the 50th, so the next comparison lists the 51st and 52nd again.
  expect(cursor?.listings?.issue).toMatchObject({ continueFrom: pullRequest(49).updatedAt })
  // Once GitHub answers, the waiting pull requests and the rest of the listing are read.
  const reads: number[] = []
  gateway.listPullRequestActivity = async (_reference, number) => {
    reads.push(number)
    return { items: [] }
  }
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-29T05:00:00Z'))
  expect(reads).toEqual(expect.arrayContaining([150, 151]))
  const next = (await store.listIngestCursors(WORKSPACE_ID))[0]
  expect(next?.pullRequestRetries).toBeUndefined()
  expect(next?.listings?.issue?.continueFrom).toBeUndefined()
})

test('continues writing a pull request\'s reviews where the time ran out, run after run', async () => {
  const { store, gateway, dependencies } = await fixtures()
  let time = Date.parse('2026-11-28T05:00:00Z')
  gateway.updatedIssues = [read({ kind: 'pull-request', branch: undefined })]
  gateway.issues.set(12, read({ kind: 'pull-request', branch: undefined }))
  gateway.pullRequestActivity.set(12, Array.from({ length: 5 }, (_, index) => read({
    itemType: 'review', itemId: String(index + 1), kind: 'review', title: '', text: 'MK-7', url: `https://github.com/acme/app/pull/12#pullrequestreview-${index + 1}`,
  })))
  // Each write takes 50 seconds, so a run's two minutes hold three writes.
  const writes: string[] = []
  const put = store.putActivity.bind(store)
  store.putActivity = async (workspaceId, record, linkRevision) => {
    time += 50_000
    writes.push(`${record.itemType}#${record.itemId}`)
    return put(workspaceId, record, linkRevision)
  }
  const timed = { ...dependencies, clock: () => new Date(time) }
  await compareGitHubRepository(timed, WORKSPACE_ID, link, reference, new Date(time))
  expect(writes).toEqual(['issue#12', 'review#1', 'review#2'])
  const cursor = (await store.listIngestCursors(WORKSPACE_ID))[0]
  expect(cursor).toMatchObject({ pullRequestRetries: [12], pullRequestResume: [{ number: 12, from: 2, head: HEAD_SHA }], unfinished: true })
  // The next run writes from the third review on, not the first ones again.
  time += 60 * 60 * 1000
  await compareGitHubRepository(timed, WORKSPACE_ID, link, reference, new Date(time))
  expect(writes).toEqual(['issue#12', 'review#1', 'review#2', 'review#3', 'review#4', 'review#5'])
  const next = (await store.listIngestCursors(WORKSPACE_ID))[0]
  expect(next?.pullRequestRetries).toBeUndefined()
  expect(next?.pullRequestResume).toBeUndefined()
})

/**
 * Builds the reviews of a pull request.
 *
 * @param number - Pull request number.
 * @returns Five reviews.
 */
function reviewsOf(number: number): GitHubActivityRead[] {
  return Array.from({ length: 5 }, (_, index) => read({
    itemType: 'review', itemId: `${number}${index + 1}`, kind: 'review', title: '', text: 'MK-7', url: `https://github.com/acme/app/pull/${number}#pullrequestreview-${number}${index + 1}`,
  }))
}

/**
 * Makes each copy write take 50 seconds, so a run's two minutes hold three writes, and records the
 * IDs written.
 *
 * @param store - Store whose writes are timed.
 * @param advance - Moves the test clock on.
 * @returns The IDs written, in order.
 */
function timeWrites(store: InMemoryGitHubActivityStore, advance: (milliseconds: number) => void): string[] {
  const writes: string[] = []
  const put = store.putActivity.bind(store)
  store.putActivity = async (workspaceId, record, linkRevision) => {
    advance(50_000)
    writes.push(record.itemId)
    return put(workspaceId, record, linkRevision)
  }
  return writes
}

test('keeps where each waiting pull request stopped, so each continues from its own position', async () => {
  const { store, gateway, dependencies } = await fixtures()
  let time = Date.parse('2026-11-28T05:00:00Z')
  gateway.pullRequestActivity.set(12, reviewsOf(12))
  gateway.pullRequestActivity.set(13, reviewsOf(13))
  // Pull request 13 was cut off after two reviews, and 12 waits before it.
  await store.putIngestCursor(WORKSPACE_ID, {
    repositoryId: '42', reconciledAt: '2026-11-27T05:00:00.000Z', linkRevision: link.revision,
    pullRequestRetries: [12, 13], pullRequestResume: [{ number: 13, from: 2, head: HEAD_SHA }], unfinished: true,
  })
  const writes = timeWrites(store, (milliseconds) => { time += milliseconds })
  const timed = { ...dependencies, clock: () => new Date(time) }
  await compareGitHubRepository(timed, WORKSPACE_ID, link, reference, new Date(time))
  // 12 ran out of time after three reviews; both keep their own positions.
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.pullRequestResume).toEqual([
    { number: 12, from: 3, head: HEAD_SHA },
    { number: 13, from: 2, head: HEAD_SHA },
  ])
  for (let run = 0; run < 4 && (await store.listIngestCursors(WORKSPACE_ID))[0]?.pullRequestRetries !== undefined; run += 1) {
    time += 60 * 60 * 1000
    await compareGitHubRepository(timed, WORKSPACE_ID, link, reference, new Date(time))
  }
  // Every review is written once.
  expect(writes).toEqual(['121', '122', '123', '124', '125', '133', '134', '135'])
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.pullRequestResume).toBeUndefined()
})

test('keeps the positions of a pull request whose read fails and of another that runs out of time', async () => {
  const { store, gateway, dependencies } = await fixtures()
  let time = Date.parse('2026-11-28T05:00:00Z')
  gateway.pullRequestActivity.set(12, reviewsOf(12))
  gateway.pullRequestActivity.set(13, reviewsOf(13))
  await store.putIngestCursor(WORKSPACE_ID, {
    repositoryId: '42', reconciledAt: '2026-11-27T05:00:00.000Z', linkRevision: link.revision,
    pullRequestRetries: [13, 12], pullRequestResume: [{ number: 13, from: 2, head: HEAD_SHA }], unfinished: true,
  })
  // GitHub fails the first two reads of 13.
  let failing = 2
  const listPullRequestActivity = gateway.listPullRequestActivity.bind(gateway)
  gateway.listPullRequestActivity = async (repository, number, syncedAt) => {
    if (number === 13 && failing > 0) {
      failing -= 1
      throw new Error('GitHub is unavailable.')
    }
    return listPullRequestActivity(repository, number, syncedAt)
  }
  const writes = timeWrites(store, (milliseconds) => { time += milliseconds })
  const timed = { ...dependencies, clock: () => new Date(time) }
  await expect(compareGitHubRepository(timed, WORKSPACE_ID, link, reference, new Date(time))).rejects.toThrow('GitHub is unavailable.')
  // 13 keeps its place, and 12, cut off after three reviews, keeps its own.
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.pullRequestResume).toEqual([
    { number: 13, from: 2, head: HEAD_SHA },
    { number: 12, from: 3, head: HEAD_SHA },
  ])
  time += 60 * 60 * 1000
  await expect(compareGitHubRepository(timed, WORKSPACE_ID, link, reference, new Date(time))).rejects.toThrow('GitHub is unavailable.')
  for (let run = 0; run < 4 && (await store.listIngestCursors(WORKSPACE_ID))[0]?.pullRequestRetries !== undefined; run += 1) {
    time += 60 * 60 * 1000
    await compareGitHubRepository(timed, WORKSPACE_ID, link, reference, new Date(time))
  }
  // 12 went on while 13 kept failing, and each review is written once.
  expect(writes).toEqual(['121', '122', '123', '124', '125', '133', '134', '135'])
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.pullRequestRetries).toBeUndefined()
})

test('reads a waiting pull request from its first item once its head changed', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.pullRequestActivity.set(12, reviewsOf(12))
  await store.putIngestCursor(WORKSPACE_ID, {
    repositoryId: '42', reconciledAt: '2026-11-27T05:00:00.000Z', linkRevision: link.revision,
    pullRequestRetries: [12], pullRequestResume: [{ number: 12, from: 3, head: 'b'.repeat(40) }],
  })
  const writes = timeWrites(store, () => {})
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  // The position was for another head, whose check suites are not the ones listed now.
  expect(writes).toEqual(['121', '122', '123', '124', '125'])
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.pullRequestResume).toBeUndefined()
})

test('reads a listed pull request from its first item, so a review added before the position is written', async () => {
  const { store, gateway, dependencies } = await fixtures()
  // Three items were written; a review added since sits before them in the list.
  const added = read({ itemType: 'review', itemId: '120', kind: 'review', title: '', text: 'MK-7', url: 'https://github.com/acme/app/pull/12#pullrequestreview-120' })
  const [first, ...rest] = reviewsOf(12)
  gateway.pullRequestActivity.set(12, [first, added, ...rest])
  gateway.updatedIssues = [read({ kind: 'pull-request', branch: undefined })]
  gateway.issues.set(12, read({ kind: 'pull-request', branch: undefined }))
  await store.putIngestCursor(WORKSPACE_ID, {
    repositoryId: '42', reconciledAt: '2026-11-27T05:00:00.000Z', linkRevision: link.revision,
    pullRequestRetries: [12], pullRequestResume: [{ number: 12, from: 3, head: HEAD_SHA }],
  })
  const writes = timeWrites(store, () => {})
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  // The waiting read continues from its position and misses the review; the listing writes it.
  expect(writes.filter((itemId) => itemId === '120')).toEqual(['120'])
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.pullRequestRetries).toBeUndefined()
})

test('does not overwrite the cursor another comparison saved after this one read it', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.updatedIssues = [read({ kind: 'pull-request', branch: undefined })]
  gateway.issues.set(12, read({ kind: 'pull-request', branch: undefined }))
  gateway.listPullRequestActivity = async () => { throw new Error('GitHub is unavailable.') }
  // Another comparison saves the cursor while this one runs.
  const listIngestCursors = store.listIngestCursors.bind(store)
  let other = true
  store.listIngestCursors = async (workspaceId) => {
    const cursors = await listIngestCursors(workspaceId)
    if (other) {
      other = false
      await store.putIngestCursor(workspaceId, {
        repositoryId: '42', reconciledAt: '2026-11-28T05:30:00.000Z', linkRevision: link.revision, pullRequestRetries: [99],
      })
    }
    return cursors
  }
  await expect(compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))).rejects.toThrow('GitHub is unavailable.')
  // The other comparison's progress stays.
  expect((await listIngestCursors(WORKSPACE_ID))[0]).toMatchObject({ reconciledAt: '2026-11-28T05:30:00.000Z', pullRequestRetries: [99], progress: 1 })
})

test('writes nothing a listing read once the repository\'s name names another repository', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.updatedIssues = [read({ kind: 'pull-request', title: 'Another repository', branch: undefined })]
  // The repository is renamed while the listing is read, and another repository takes its old name.
  const listUpdatedIssues = gateway.listUpdatedIssues.bind(gateway)
  gateway.listUpdatedIssues = async (...args) => {
    gateway.names.set('42', 'acme/renamed')
    return listUpdatedIssues(...args)
  }
  await expect(compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))).rejects.toMatchObject({ code: 'GitHubRepositoryRenamed', retryable: true })
  expect(await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'issue', itemId: '12' })).toBeNull()
  // The listing keeps the start of its window, so the next comparison reads it with the new name.
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.listings?.issue).toMatchObject({ startFrom: '2026-08-30T05:00:00.000Z' })
})

test('stores a pull request\'s reviews when its check suites cannot be read, and reads it again next time', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.updatedIssues = [read({ kind: 'pull-request', branch: undefined })]
  gateway.issues.set(12, read({ kind: 'pull-request', branch: undefined }))
  const review = read({ itemType: 'review', itemId: '7', kind: 'review', title: '', text: 'MK-7', url: 'https://github.com/acme/app/pull/12#pullrequestreview-7' })
  gateway.listPullRequestActivity = async (_reference, _number, syncedAt) => ({ items: [{ ...review, syncedAt }], failure: new Error('Check suites are unavailable.') })
  await expect(compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))).rejects.toThrow('Check suites are unavailable.')
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'review', itemId: '7' }))?.kind).toBe('record')
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.pullRequestRetries).toEqual([12])
})

test('rechecks the other stored issues when one read fails, then reports the failure', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.updatedIssues = [read(), read({ itemId: '13', number: 13, url: 'https://github.com/acme/app/issues/13' })]
  gateway.issues.set(12, read())
  gateway.issues.set(13, read({ itemId: '13', number: 13, url: 'https://github.com/acme/app/issues/13' }))
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  // Issue 12 cannot be read; issue 13 was deleted while its webhook was missed.
  gateway.updatedIssues = []
  gateway.issues.set(13, null)
  const readIssue = gateway.readIssue.bind(gateway)
  gateway.readIssue = async (target, number, syncedAt, options) => {
    if (number === 12) throw new Error('GitHub is unavailable.')
    return readIssue(target, number, syncedAt, options)
  }
  await expect(compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-29T05:00:00Z'))).rejects.toThrow('GitHub is unavailable.')
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'issue', itemId: '12' }))?.kind).toBe('record')
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'issue', itemId: '13' }))?.kind).toBe('tombstone')
})

test('keeps the recheck\'s place when a run runs out of time before a type', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.updatedIssues = [read()]
  gateway.issues.set(12, read())
  const comment = read({ itemType: 'comment', itemId: '5', kind: 'comment', title: '', text: 'MK-7', url: 'https://github.com/acme/app/issues/12#issuecomment-5' })
  gateway.updatedComments = [comment]
  gateway.comments.set('5', comment)
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'comment', itemId: '5' }))?.kind).toBe('record')
  gateway.updatedIssues = []
  gateway.updatedComments = []
  // Reading the issue again takes the rest of the run, so the comments are not started.
  let time = Date.parse('2026-11-29T05:00:00Z')
  const readIssue = gateway.readIssue.bind(gateway)
  gateway.readIssue = async (target, number, syncedAt, options) => {
    time += 121_000
    return readIssue(target, number, syncedAt, options)
  }
  gateway.comments.set('5', null)
  await compareGitHubRepository({ ...dependencies, clock: () => new Date(time) }, WORKSPACE_ID, link, reference, new Date(time))
  const cursor = (await store.listIngestCursors(WORKSPACE_ID))[0]
  expect(cursor?.recheckAfter).toEqual({ itemType: 'comment' })
  expect(cursor?.unfinished).toBe(true)
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'comment', itemId: '5' }))?.kind).toBe('record')
  // The next run starts with the comments and finishes the pass.
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-29T06:00:00Z'))
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'comment', itemId: '5' }))?.kind).toBe('tombstone')
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.recheckAfter).toBeUndefined()
})

test('writes the documents read before one read fails, then reports the failure', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.files = [{ path: 'docs/old.md', blobSha: '3'.repeat(40) }]
  gateway.documents.set('docs/old.md', read({
    itemType: 'document', itemId: githubDocumentItemId('docs/old.md'), kind: 'document', title: 'Old', text: 'MK-6', path: 'docs/old.md', blobSha: '3'.repeat(40),
  }))
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-27T05:00:00Z'))
  // docs/old.md is removed while its webhook is missed.
  gateway.documents.delete('docs/old.md')
  gateway.files = [{ path: 'docs/a.md', blobSha: '1'.repeat(40) }, { path: 'docs/b.md', blobSha: '2'.repeat(40) }]
  gateway.documents.set('docs/a.md', read({
    itemType: 'document', itemId: githubDocumentItemId('docs/a.md'), kind: 'document', title: 'A', text: 'MK-5', path: 'docs/a.md', blobSha: '1'.repeat(40),
  }))
  const readDocument = gateway.readDocument.bind(gateway)
  gateway.readDocument = async (target, branch, path, syncedAt) => {
    if (path === 'docs/b.md') throw new Error('GitHub is unavailable.')
    return readDocument(target, branch, path, syncedAt)
  }
  await expect(compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))).rejects.toThrow('GitHub is unavailable.')
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'document', itemId: githubDocumentItemId('docs/a.md') }))?.kind).toBe('record')
  // The full tree shows docs/old.md gone, so its copy is removed before the failure is reported.
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'document', itemId: githubDocumentItemId('docs/old.md') }))?.kind).toBe('tombstone')
})

test('reads the documents after one that fails, and reports the failure once they are written', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.files = [{ path: 'docs/a.md', blobSha: '1'.repeat(40) }, { path: 'docs/b.md', blobSha: '2'.repeat(40) }]
  gateway.documents.set('docs/b.md', read({
    itemType: 'document', itemId: githubDocumentItemId('docs/b.md'), kind: 'document', title: 'B', text: 'MK-5', path: 'docs/b.md', blobSha: '2'.repeat(40),
  }))
  const readDocument = gateway.readDocument.bind(gateway)
  gateway.readDocument = async (target, branch, path, syncedAt) => {
    if (path === 'docs/a.md') throw new Error('GitHub is unavailable.')
    return readDocument(target, branch, path, syncedAt)
  }
  await expect(compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))).rejects.toThrow('GitHub is unavailable.')
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'document', itemId: githubDocumentItemId('docs/b.md') }))?.kind).toBe('record')
})

test('reads the documents after fifty that keep failing', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.files = Array.from({ length: 51 }, (_, index) => ({ path: `docs/${index}.md`, blobSha: String(index % 10).repeat(40) }))
  gateway.documents.set('docs/50.md', read({
    itemType: 'document', itemId: githubDocumentItemId('docs/50.md'), kind: 'document', title: 'L', text: 'MK-5', path: 'docs/50.md', blobSha: '0'.repeat(40),
  }))
  const readDocument = gateway.readDocument.bind(gateway)
  gateway.readDocument = async (target, branch, path, syncedAt) => {
    if (path !== 'docs/50.md') throw new Error('GitHub is unavailable.')
    return readDocument(target, branch, path, syncedAt)
  }
  await expect(compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))).rejects.toThrow('GitHub is unavailable.')
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'document', itemId: githubDocumentItemId('docs/50.md') }))?.kind).toBe('record')
})

test('keeps the documents left unread after a failed read for the next hourly run, and reports the failure', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.files = [{ path: 'docs/a.md', blobSha: '1'.repeat(40) }, { path: 'docs/b.md', blobSha: '2'.repeat(40) }]
  // The failed read takes past half the run's time, so b is left unread.
  let time = Date.parse('2026-11-28T05:00:00Z')
  gateway.readDocument = async () => {
    time += 61_000
    throw new Error('GitHub is unavailable.')
  }
  await expect(compareGitHubRepository({ ...dependencies, clock: () => new Date(time) }, WORKSPACE_ID, link, reference, new Date(time))).rejects.toThrow('GitHub is unavailable.')
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.unfinished).toBe(true)
})

test('continues at the next hourly run when the default branch changes while it has no changed documents', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.files = []
  // The default branch moves to trunk once the comparison has listed main's tree.
  const listFiles = gateway.listFiles.bind(gateway)
  gateway.listFiles = async (...args) => {
    const listing = await listFiles(...args)
    gateway.defaultBranch = 'trunk'
    return listing
  }
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.unfinished).toBe(true)
})

test('continues at the next hourly run when more documents changed than one run reads', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.files = Array.from({ length: 51 }, (_, index) => ({ path: `docs/${index}.md`, blobSha: String(index % 10).repeat(40) }))
  // Each is read and rejected, so its blob is remembered and it is not read again.
  for (const file of gateway.files) gateway.rejectedBlobs.set(file.path, file.blobSha)
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  expect(gateway.documentReads).toHaveLength(50)
  const cursor = (await store.listIngestCursors(WORKSPACE_ID))[0]
  expect(cursor?.unfinished).toBe(true)
  // The next run reads the one left, the last by path, and finishes.
  gateway.documentReads.length = 0
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T06:00:00Z'))
  expect(gateway.documentReads).toEqual(['docs/9.md'])
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.unfinished).toBeUndefined()
})

test('tries the documents after the last one tried, so documents that keep timing out do not hold back the rest', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.files = ['a', 'b', 'c'].map((name, index) => ({ path: `docs/${name}.md`, blobSha: String(index + 1).repeat(40) }))
  for (const file of gateway.files) gateway.rejectedBlobs.set(file.path, file.blobSha)
  // Each read takes a minute, so a run tries one document; the first always times out.
  let time = Date.parse('2026-11-28T05:00:00Z')
  const readDocument = gateway.readDocument.bind(gateway)
  gateway.readDocument = async (target, branch, path, syncedAt) => {
    time += 61_000
    if (path === 'docs/a.md') {
      gateway.documentReads.push(path)
      throw new Error('GitHub timed out.')
    }
    return readDocument(target, branch, path, syncedAt)
  }
  const run = async () => {
    gateway.documentReads.length = 0
    await compareGitHubRepository({ ...dependencies, clock: () => new Date(time) }, WORKSPACE_ID, link, reference, new Date(time)).catch(() => undefined)
    time += 60 * 60 * 1000
    return [...gateway.documentReads]
  }
  expect(await run()).toEqual(['docs/a.md'])
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.documentsAfter).toBe('docs/a.md')
  expect(await run()).toEqual(['docs/b.md'])
  expect(await run()).toEqual(['docs/c.md'])
  // Past the last path, the reads come round to the one that failed.
  expect(await run()).toEqual(['docs/a.md'])
})

test('writes none of the documents read while the repository\'s name went to another one', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.files = [{ path: 'docs/a.md', blobSha: '1'.repeat(40) }]
  gateway.documents.set('docs/a.md', read({
    itemType: 'document', itemId: githubDocumentItemId('docs/a.md'), kind: 'document', title: 'A', text: 'MK-1',
    path: 'docs/a.md', blobSha: '1'.repeat(40), url: 'https://github.com/acme/app/blob/main/docs/a.md',
  }))
  // Another repository takes the name, with a branch of the same name, while the document is read.
  const readDocument = gateway.readDocument.bind(gateway)
  gateway.readDocument = async (...args) => {
    gateway.names.set('42', 'acme/renamed')
    return readDocument(...args)
  }
  await expect(compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))).rejects.toThrow()
  expect(await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'document', itemId: githubDocumentItemId('docs/a.md') })).toBeNull()
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.unfinished).toBe(true)
})

test('reads each document from the blob the tree listed, even when the branch changes after the tree read', async () => {
  const { store, gateway, dependencies } = await fixtures()
  const doc = (blobSha: string, text: string) => read({
    itemType: 'document', itemId: githubDocumentItemId('docs/a.md'), kind: 'document', title: 'A', text,
    path: 'docs/a.md', blobSha, url: 'https://github.com/acme/app/blob/main/docs/a.md',
  })
  // The blob the tree lists and what the path shows later hold different text.
  gateway.blobDocuments.set('1'.repeat(40), doc('1'.repeat(40), 'listed MK-1'))
  gateway.documents.set('docs/a.md', doc('9'.repeat(40), 'later MK-9'))
  const body = async () => {
    const stored = await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'document', itemId: githubDocumentItemId('docs/a.md') })
    return stored?.kind === 'record' ? stored.record.body : undefined
  }
  // Once the tree is read, a push replaces the file with a symbolic link of another blob.
  const listFiles = gateway.listFiles.bind(gateway)
  gateway.listFiles = async () => {
    const listing = await listFiles()
    gateway.files = [{ path: 'docs/a.md', blobSha: '9'.repeat(40) }]
    return listing
  }
  const findFiles = gateway.findFiles.bind(gateway)
  gateway.findFiles = async (...args) => {
    const lookup = await findFiles(...args)
    gateway.files = [{ path: 'docs/a.md', blobSha: '9'.repeat(40) }]
    return lookup
  }
  gateway.files = [{ path: 'docs/a.md', blobSha: '1'.repeat(40) }]
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  expect(await body()).toBe('listed MK-1')
  gateway.blobDocuments.set('2'.repeat(40), doc('2'.repeat(40), 'pushed MK-2'))
  gateway.files = [{ path: 'docs/a.md', blobSha: '2'.repeat(40) }]
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, {
    kind: 'activity-push', branch: 'main', defaultBranch: true, shas: [], paths: ['docs/a.md'],
  }, new Date('2026-11-28T06:00:00Z'))
  // The comparison and the push both read and store the blob the tree listed, not what the branch shows later.
  expect(gateway.documentBlobs).toEqual(['1'.repeat(40), '2'.repeat(40)])
  expect(await body()).toBe('pushed MK-2')
})

test('keeps a document a later push stored over the older blob a comparison listed before it', async () => {
  const { store, gateway, dependencies } = await fixtures()
  const doc = (blobSha: string, text: string) => read({
    itemType: 'document', itemId: githubDocumentItemId('docs/a.md'), kind: 'document', title: 'A', text,
    path: 'docs/a.md', blobSha, url: 'https://github.com/acme/app/blob/main/docs/a.md',
  })
  gateway.blobDocuments.set('1'.repeat(40), doc('1'.repeat(40), 'old MK-1'))
  gateway.blobDocuments.set('2'.repeat(40), doc('2'.repeat(40), 'new MK-2'))
  let time = Date.parse('2026-11-28T05:00:00Z')
  const clock = () => new Date(time)
  // After the comparison lists the old blob, a push of the new one is stored before the comparison reads.
  const listFiles = gateway.listFiles.bind(gateway)
  let pushed = false
  gateway.listFiles = async () => {
    const listing = await listFiles()
    if (!pushed) {
      pushed = true
      time = Date.parse('2026-11-28T05:00:10Z')
      gateway.files = [{ path: 'docs/a.md', blobSha: '2'.repeat(40) }]
      await processGitHubActivityJob({ ...dependencies, clock }, WORKSPACE_ID, link, reference, {
        kind: 'activity-push', branch: 'main', defaultBranch: true, shas: [], paths: ['docs/a.md'],
      }, new Date(time))
      time = Date.parse('2026-11-28T05:00:20Z')
    }
    return listing
  }
  gateway.files = [{ path: 'docs/a.md', blobSha: '1'.repeat(40) }]
  await compareGitHubRepository({ ...dependencies, clock }, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  const stored = await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'document', itemId: githubDocumentItemId('docs/a.md') })
  // The comparison's copy is as of its tree read, older than the push's, so the push's copy stays.
  expect(stored?.kind === 'record' ? stored.record.body : undefined).toBe('new MK-2')
})

test('reads no pushed path that is not a regular file of the tree, and removes its copy', async () => {
  const { gateway, dependencies } = await fixtures()
  gateway.documents.set('docs/a.md', read({
    itemType: 'document', itemId: githubDocumentItemId('docs/a.md'), kind: 'document', title: 'A', text: 'MK-1',
    path: 'docs/a.md', blobSha: '1'.repeat(40), url: 'https://github.com/acme/app/blob/main/docs/a.md',
  }))
  gateway.files = [{ path: 'docs/a.md', blobSha: '1'.repeat(40) }]
  const push: GitHubActivityJobTarget = { kind: 'activity-push', branch: 'main', defaultBranch: true, shas: [], paths: ['docs/a.md'] }
  expect(await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, push, new Date('2026-11-28T01:00:00Z')))
    .toEqual({ written: 1, deleted: 0 })
  // The path became a symbolic link, which the tree leaves out: it is not read, and its copy goes.
  gateway.files = []
  gateway.documentReads.length = 0
  expect(await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, push, new Date('2026-11-28T02:00:00Z')))
    .toEqual({ written: 0, deleted: 1 })
  expect(gateway.documentReads).toEqual([])
  // A cut tree cannot tell a link from a file it does not list: such a path is neither read nor removed.
  gateway.filesTruncated = true
  expect(await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, push, new Date('2026-11-28T03:00:00Z')))
    .toEqual({ written: 0, deleted: 0 })
  expect(gateway.documentReads).toEqual([])
  // The pushed paths are looked up on their own, so a whole tree cut for its size still finds them.
  gateway.files = [{ path: 'docs/a.md', blobSha: '1'.repeat(40) }]
  expect(await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, push, new Date('2026-11-28T04:00:00Z')))
    .toEqual({ written: 1, deleted: 0 })
  expect(gateway.lookups.at(-1)).toEqual(['docs/a.md'])
})

test('tries one document and removes one copy even when listing the tree took the comparison\'s time', async () => {
  const { store, gateway, dependencies } = await fixtures()
  const doc = (path: string, blobSha: string, text: string) => read({
    itemType: 'document', itemId: githubDocumentItemId(path), kind: 'document', title: path, text,
    path, blobSha, url: `https://github.com/acme/app/blob/main/${path}`,
  })
  gateway.blobDocuments.set('1'.repeat(40), doc('docs/a.md', '1'.repeat(40), 'old MK-1'))
  gateway.blobDocuments.set('2'.repeat(40), doc('docs/b.md', '2'.repeat(40), 'MK-2'))
  gateway.blobDocuments.set('3'.repeat(40), doc('docs/a.md', '3'.repeat(40), 'new MK-3'))
  gateway.files = [{ path: 'docs/a.md', blobSha: '1'.repeat(40) }, { path: 'docs/b.md', blobSha: '2'.repeat(40) }]
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  // `docs/a.md` changed and `docs/b.md` is gone; listing the tree takes the whole run's time.
  gateway.files = [{ path: 'docs/a.md', blobSha: '3'.repeat(40) }]
  let time = Date.parse('2026-11-29T05:00:00Z')
  const listFiles = gateway.listFiles.bind(gateway)
  gateway.listFiles = async () => {
    time += 121_000
    return listFiles()
  }
  gateway.documentReads.length = 0
  await compareGitHubRepository({ ...dependencies, clock: () => new Date(time) }, WORKSPACE_ID, link, reference, new Date(time))
  expect(gateway.documentReads).toEqual(['docs/a.md'])
  const changed = await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'document', itemId: githubDocumentItemId('docs/a.md') })
  expect(changed?.kind === 'record' ? changed.record.body : undefined).toBe('new MK-3')
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'document', itemId: githubDocumentItemId('docs/b.md') }))?.kind).toBe('tombstone')
})

test('continues at the next hourly run when documents were left unread', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.files = ['a', 'b', 'c'].map((name, index) => ({ path: `docs/${name}.md`, blobSha: String(index + 1).repeat(40) }))
  // Each read takes a minute, so a run reads one document before half its time is gone.
  let time = Date.parse('2026-11-28T05:00:00Z')
  const readDocument = gateway.readDocument.bind(gateway)
  gateway.readDocument = async (target, branch, path, syncedAt) => {
    time += 61_000
    return readDocument(target, branch, path, syncedAt)
  }
  await compareGitHubRepository({ ...dependencies, clock: () => new Date(time) }, WORKSPACE_ID, link, reference, new Date(time))
  expect(gateway.documentReads).toEqual(['docs/a.md'])
  const cursor = (await store.listIngestCursors(WORKSPACE_ID))[0]
  expect(cursor?.unfinished).toBe(true)
  expect(isGitHubComparisonDue(cursor, link, new Date(time + 60 * 60 * 1000))).toBe(true)
})

test('removes the documents the patterns no longer match even when the tree listing is cut', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.files = [{ path: 'docs/legacy.md', blobSha: '1'.repeat(40) }]
  gateway.documents.set('docs/legacy.md', read({
    itemType: 'document', itemId: githubDocumentItemId('docs/legacy.md'), kind: 'document', title: 'Legacy', text: 'MK-5', path: 'docs/legacy.md', blobSha: '1'.repeat(40),
  }))
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  gateway.filesTruncated = true
  await compareGitHubRepository(dependencies, WORKSPACE_ID, { ...link, documentPaths: ['guides/**'] }, reference, new Date('2026-11-29T05:00:00Z'))
  expect((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'document', itemId: githubDocumentItemId('docs/legacy.md') }))?.kind).toBe('tombstone')
})

test('reads a document again once the default branch changes, even when its blob is the same', async () => {
  const { gateway, dependencies } = await fixtures()
  gateway.files = [{ path: 'docs/a.md', blobSha: '1'.repeat(40) }]
  gateway.documents.set('docs/a.md', read({
    itemType: 'document', itemId: githubDocumentItemId('docs/a.md'), kind: 'document', title: 'A', text: 'MK-5', path: 'docs/a.md', blobSha: '1'.repeat(40),
  }))
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  gateway.defaultBranch = 'trunk'
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-29T05:00:00Z'))
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-30T05:00:00Z'))
  expect(gateway.documentReads).toEqual(['docs/a.md', 'docs/a.md'])
})

test('writes no document read from a branch that stops being the default while it is read', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.files = [{ path: 'docs/a.md', blobSha: '1'.repeat(40) }]
  gateway.documents.set('docs/a.md', read({
    itemType: 'document', itemId: githubDocumentItemId('docs/a.md'), kind: 'document', title: 'A', text: 'MK-5', path: 'docs/a.md', blobSha: '1'.repeat(40),
  }))
  // The default branch moves to trunk once the comparison has read main's document.
  const readDocument = gateway.readDocument.bind(gateway)
  gateway.readDocument = async (target, branch, path, syncedAt) => {
    const result = await readDocument(target, branch, path, syncedAt)
    gateway.defaultBranch = 'trunk'
    return result
  }
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  expect(gateway.documentReads).toEqual(['docs/a.md'])
  expect(await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'document', itemId: githubDocumentItemId('docs/a.md') })).toBeNull()
  // A push to main read in the same way writes nothing either.
  gateway.defaultBranch = 'main'
  const result = await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, {
    kind: 'activity-push', branch: 'main', defaultBranch: true, shas: [], paths: ['docs/a.md'],
  }, new Date('2026-11-28T06:00:00Z'))
  expect(result.written).toBe(0)
})

test('stops removing documents once a comparison is out of time, and removes the rest in the next one', async () => {
  const { store, gateway, dependencies } = await fixtures()
  const paths = ['docs/a.md', 'docs/b.md', 'docs/c.md']
  gateway.files = paths.map((path) => ({ path, blobSha: '1'.repeat(40) }))
  for (const path of paths) {
    gateway.documents.set(path, read({ itemType: 'document', itemId: githubDocumentItemId(path), kind: 'document', title: path, text: 'MK-5', path, blobSha: '1'.repeat(40) }))
  }
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  // The patterns narrow, and each removal takes a minute.
  let time = Date.parse('2026-11-29T05:00:00Z')
  const remove = store.deleteActivity.bind(store)
  store.deleteActivity = async (...args) => {
    time += 61_000
    return remove(...args)
  }
  const narrowed = { ...link, documentPaths: ['guides/**'] }
  const tombstones = async () => {
    let count = 0
    for (const path of paths) {
      if ((await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'document', itemId: githubDocumentItemId(path) }))?.kind === 'tombstone') count += 1
    }
    return count
  }
  await compareGitHubRepository({ ...dependencies, clock: () => new Date(time) }, WORKSPACE_ID, narrowed, reference, new Date(time))
  expect(await tombstones()).toBe(2)
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.unfinished).toBe(true)
  await compareGitHubRepository({ ...dependencies, clock: () => new Date(time) }, WORKSPACE_ID, narrowed, reference, new Date(time))
  expect(await tombstones()).toBe(3)
})

test('compares the ingested copies even when the pull request reads of the repository fail', async () => {
  const { links, store, gateway } = await fixtures()
  const snapshots: GitHubAppGateway = {
    async listRepositories() { return { repositories: [], incomplete: false } },
    async readRepositoryName() { return 'acme/app' },
    async readPullRequests() { return { snapshots: [], missing: [] } },
    async readCommitPullRequests() { return [] },
    async readOpenPullRequests() { throw new Error('GitHub answered 502.') },
  }
  const errors: unknown[] = []
  const dependencies = {
    store: links, gateway: snapshots, queue: new InMemoryGitHubSyncQueue(), notifications: new InMemoryGitHubNotificationSink(), activity: { store, gateway },
  }
  const result = await reconcileGitHubPullRequests(dependencies, WORKSPACE_ID, new Date('2026-11-28T05:00:00Z'), (_link, error) => errors.push(error))
  expect(result.failedRepositories).toBe(1)
  expect(errors).toHaveLength(1)
  expect(gateway.since).toHaveLength(1)
})

test('compares first the repository passed over late in the last run, whatever the ones before it cost', async () => {
  const { links, store, gateway } = await fixtures()
  await links.saveRepositoryLink({ workspaceId: WORKSPACE_ID, record: { ...link, repositoryId: '43', repository: 'acme/web' } })
  let time = Date.parse('2026-11-28T05:00:00Z')
  const pullRequestReads: string[] = []
  const snapshots: GitHubAppGateway = {
    async listRepositories() { return { repositories: [], incomplete: false } },
    async readRepositoryName(target) { return target.repositoryId === '42' ? 'acme/app' : 'acme/web' },
    async readPullRequests() { return { snapshots: [], missing: [] } },
    async readCommitPullRequests() { return [] },
    // Reading acme/app's pull requests takes past the time comparisons may start in.
    async readOpenPullRequests(target) {
      pullRequestReads.push(target.repository)
      if (target.repository === 'acme/app') time += 121_000
      return { snapshots: [], incomplete: false }
    },
  }
  const compared: string[] = []
  const listUpdatedIssues = gateway.listUpdatedIssues.bind(gateway)
  gateway.listUpdatedIssues = async (target, ...rest) => {
    compared.push(typeof target === 'object' && target !== null && 'repository' in target && typeof target.repository === 'string' ? target.repository : '')
    return listUpdatedIssues(target, ...rest)
  }
  const dependencies = {
    store: links, gateway: snapshots, queue: new InMemoryGitHubSyncQueue(), notifications: new InMemoryGitHubNotificationSink(),
    activity: { store, gateway, clock: () => new Date(time) },
  }
  await reconcileGitHubPullRequests(dependencies, WORKSPACE_ID, new Date(time), () => undefined)
  expect(compared).toEqual(['acme/app'])
  time += 60 * 60 * 1000
  // acme/web, never compared, now goes first; acme/app is not due.
  await reconcileGitHubPullRequests(dependencies, WORKSPACE_ID, new Date(time), () => undefined)
  expect(compared).toEqual(['acme/app', 'acme/web'])
  expect(pullRequestReads).toEqual(['acme/app', 'acme/web', 'acme/web', 'acme/app'])
})

test('reads a pull request named by its delivery with the pull request hint', async () => {
  const { gateway, dependencies } = await fixtures()
  gateway.issues.set(5, read({ itemId: '5', number: 5, kind: 'pull-request', url: 'https://github.com/acme/app/pull/5' }))
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number: 5, pullRequest: true }, new Date('2026-11-28T01:00:00Z'))
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-issue', number: 5 }, new Date('2026-11-28T02:00:00Z'))
  expect(gateway.issueReadOptions).toEqual([{ pullRequest: true }, { pullRequest: false }])
})

test('does not follow an issue the reader cannot read to the readable items that refer to it', async () => {
  const { links, store, gateway, dependencies } = await fixtures()
  const web = { ...link, repositoryId: '43', repository: 'acme/web', teamId: 'web-team' }
  await links.saveRepositoryLink({ workspaceId: WORKSPACE_ID, record: web })
  gateway.names.set('43', 'acme/web')
  const webReference = { installationId: '7', repositoryId: '43', repository: 'acme/web' }
  gateway.issues.set(5, read({ repositoryId: '43', repository: 'acme/web', itemId: '5', number: 5, url: 'https://github.com/acme/web/issues/5' }))
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, web, webReference, { kind: 'activity-issue', number: 5 }, new Date('2026-11-28T01:00:00Z'))
  // A readable comment refers to the unreadable issue without naming the key.
  gateway.comments.set('8', read({
    itemType: 'comment', itemId: '8', kind: 'comment', title: '', text: 'See acme/web#5', url: 'https://github.com/acme/app/issues/1#issuecomment-8',
    syncedAt: '2026-11-28T02:00:00.000Z',
  }))
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, link, reference, { kind: 'activity-comment', commentType: 'comment', commentId: '8' }, new Date('2026-11-28T02:00:00Z'))
  const reader = { canReadLink: async (candidate: GitHubRepositoryLinkRecord) => candidate.repositoryId === '42' }
  expect((await listWorkItemGitHubActivity({ links, store }, WORKSPACE_ID, 'MK-7', reader)).items).toEqual([])
  // A reader of both repositories sees the issue and the comment.
  expect((await listWorkItemGitHubActivity({ links, store }, WORKSPACE_ID, 'MK-7', { canReadLink: async () => true })).items).toHaveLength(2)
})

test('saves a comparison cursor only while the tenant takes writes', async () => {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  const transactions: unknown[] = []
  Object.defineProperty(client, 'send', {
    configurable: true,
    value: async (command: unknown): Promise<unknown> => {
      transactions.push(command)
      throw Object.assign(new Error('Transaction cancelled'), {
        name: 'TransactionCanceledException',
        // Only the tenant check fails.
        CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
      })
    },
  })
  const tenantCheck = { ConditionCheck: { TableName: 'tenant-table', Key: { workspaceId: WORKSPACE_ID, recordKey: 'PROFILE' }, ConditionExpression: 'lifecycleStatus = :active' } }
  const store = new DynamoDbGitHubActivityStore('planning-table', client, () => tenantCheck)
  expect(await store.putIngestCursor(WORKSPACE_ID, { repositoryId: '42', reconciledAt: '2026-11-28T05:00:00.000Z', linkRevision: 1, listings: {} })).toBe('stale')
  expect(transactions).toHaveLength(1)
  const [transaction] = transactions
  // The link check comes before the tenant check.
  expect(transaction instanceof TransactWriteCommand && transaction.input.TransactItems?.[1]?.ConditionCheck?.ConditionExpression).toBe('entryType = :linkType AND #revision = :revision')
  expect(transaction instanceof TransactWriteCommand && transaction.input.TransactItems?.[2] === tenantCheck).toBe(true)
})

test('saves a comparison cursor only while no other comparison saved it since it was read', async () => {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  const transactions: TransactWriteCommand[] = []
  Object.defineProperty(client, 'send', {
    configurable: true,
    value: async (command: unknown): Promise<unknown> => {
      if (command instanceof TransactWriteCommand) transactions.push(command)
      throw Object.assign(new Error('Transaction cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
      })
    },
  })
  const store = new DynamoDbGitHubActivityStore('planning-table', client)
  const cursor = { repositoryId: '42', reconciledAt: '2026-11-28T05:00:00.000Z', linkRevision: 1, listings: {} }
  expect(await store.putIngestCursor(WORKSPACE_ID, cursor, { ...cursor, progress: 3, generation: 'g1' })).toBe('conflict')
  expect(await store.putIngestCursor(WORKSPACE_ID, cursor)).toBe('conflict')
  const [withProgress, withoutProgress] = transactions.map((transaction) => transaction.input.TransactItems?.[0]?.Update)
  expect(withProgress?.ConditionExpression).toBe('#progress = :progress AND generation = :expectedGeneration')
  expect(withProgress?.ExpressionAttributeValues).toMatchObject({ ':progress': 3, ':expectedGeneration': 'g1', ':nextProgress': 4 })
  expect(withoutProgress?.ConditionExpression).toBe('attribute_not_exists(#progress)')
  expect(withoutProgress?.ExpressionAttributeValues).toMatchObject({ ':nextProgress': 1 })
})

test('saves no cursor of a comparison whose link changed or whose cursor was made anew since it read it', async () => {
  let revision: number | null = 1
  const store = new InMemoryGitHubActivityStore(async () => revision)
  const cursor = { repositoryId: '42', reconciledAt: '2026-11-28T05:00:00.000Z', linkRevision: 1, listings: {} }
  expect(await store.putIngestCursor(WORKSPACE_ID, cursor)).toBe('written')
  const read = (await store.listIngestCursors(WORKSPACE_ID))[0]
  // The repository is unlinked, its cursor removed, and linked again; a new comparison saves first.
  store.cursors.clear()
  revision = 2
  expect(await store.putIngestCursor(WORKSPACE_ID, { ...cursor, linkRevision: 2, pullRequestRetries: [99] })).toBe('written')
  // The older comparison read the same progress, but its link and its cursor are gone.
  expect(await store.putIngestCursor(WORKSPACE_ID, cursor, read)).toBe('stale')
  revision = 1
  expect(await store.putIngestCursor(WORKSPACE_ID, cursor, read)).toBe('conflict')
  revision = 2
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]).toMatchObject({ linkRevision: 2, pullRequestRetries: [99], progress: 1 })
})

test('reads copies on while a batch read returns part of them, and gives up after answers that return none', async () => {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  const row = (itemId: string): Record<string, unknown> => ({
    workspaceId: WORKSPACE_ID, recordKey: `GITHUB_ITEM#42#issue#${itemId}`, entryType: 'github-activity', schemaVersion: 1,
    repositoryId: '42', itemType: 'issue', itemId, repository: 'acme/app', kind: 'issue', title: 'T', body: '', bodyTruncated: false,
    url: 'https://github.com/acme/app/issues/1', updatedAt: '2026-11-28T01:00:00.000Z', syncedAt: '2026-11-28T01:00:00.000Z',
    workItemKeys: [], references: [],
  })
  let answer: (keys: Record<string, unknown>[]) => unknown = () => ({})
  let calls = 0
  Object.defineProperty(client, 'send', {
    configurable: true,
    value: async (command: unknown): Promise<unknown> => {
      if (!(command instanceof BatchGetCommand)) throw new Error('unexpected command')
      calls += 1
      return answer(command.input.RequestItems?.['planning-table']?.Keys ?? [])
    },
  })
  const store = new DynamoDbGitHubActivityStore('planning-table', client)
  const identities = Array.from({ length: 8 }, (_, index) => ({ repositoryId: '42', itemType: 'issue' as const, itemId: String(index + 1) }))
  // Each answer reaches its size limit after one row and returns the rest as unprocessed.
  answer = (keys) => ({
    Responses: { 'planning-table': [row(String(keys[0]?.recordKey).split('#').at(-1) ?? '')] },
    UnprocessedKeys: keys.length > 1 ? { 'planning-table': { Keys: keys.slice(1) } } : {},
  })
  expect(await store.getActivities(WORKSPACE_ID, identities)).toHaveLength(8)
  expect(calls).toBe(8)
  // Answers that return nothing, as when throttled, end the read after five.
  calls = 0
  answer = (keys) => ({ Responses: { 'planning-table': [] }, UnprocessedKeys: { 'planning-table': { Keys: keys } } })
  await expect(store.getActivities(WORKSPACE_ID, identities)).rejects.toMatchObject({ code: 'GitHubIntegrationStorageFailure' })
  expect(calls).toBe(5)
})

test('fails closed on document and index rows of another schema version, and reads copies consistently', async () => {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  let rows: Record<string, unknown>[] = []
  const batches: BatchGetCommand[] = []
  Object.defineProperty(client, 'send', {
    configurable: true,
    value: async (command: unknown): Promise<unknown> => {
      if (command instanceof BatchGetCommand) {
        batches.push(command)
        return { Responses: { 'planning-table': [] } }
      }
      if (command instanceof QueryCommand) return { Items: rows }
      throw new Error('unexpected command')
    },
  })
  const store = new DynamoDbGitHubActivityStore('planning-table', client)
  const documentRow = { entryType: 'github-activity', schemaVersion: 1, itemId: githubDocumentItemId('docs/a.md'), path: 'docs/a.md', blobSha: '1'.repeat(40), branch: 'main' }
  rows = [documentRow]
  expect(await store.listRepositoryDocumentVersions(WORKSPACE_ID, '42')).toEqual([
    { itemId: githubDocumentItemId('docs/a.md'), tombstone: false, path: 'docs/a.md', blobSha: '1'.repeat(40), branch: 'main' },
  ])
  rows = [{ ...documentRow, schemaVersion: 2 }]
  await expect(store.listRepositoryDocumentVersions(WORKSPACE_ID, '42')).rejects.toThrow()
  // Document summaries leave out known tombstones but not one of another schema version.
  const tombstoneRow = { entryType: 'github-activity-tombstone', schemaVersion: 1, itemId: githubDocumentItemId('docs/a.md') }
  rows = [tombstoneRow]
  expect(await store.listRepositoryDocumentSummaries(WORKSPACE_ID, '42')).toEqual([])
  rows = [{ ...tombstoneRow, schemaVersion: 2 }]
  await expect(store.listRepositoryDocumentSummaries(WORKSPACE_ID, '42')).rejects.toThrow()
  const indexRow = { workspaceId: WORKSPACE_ID, recordKey: 'GITHUB_KEY#MK-7#x', entryType: 'github-activity-key', schemaVersion: 1, repositoryId: '42', itemType: 'issue', itemId: '12' }
  rows = [indexRow]
  expect((await store.listActivityByKey(WORKSPACE_ID, 'MK-7', 10)).items).toEqual([{ repositoryId: '42', itemType: 'issue', itemId: '12' }])
  rows = [{ ...indexRow, schemaVersion: 2 }]
  await expect(store.listActivityByKey(WORKSPACE_ID, 'MK-7', 10)).rejects.toThrow()
  await store.getActivities(WORKSPACE_ID, [{ repositoryId: '42', itemType: 'issue', itemId: '12' }])
  expect(batches[0]?.input.RequestItems?.['planning-table']?.ConsistentRead).toBe(true)
})

test('fails closed on a copy or tombstone whose read time is not a UTC time the store writes', async () => {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  const tombstone = { workspaceId: WORKSPACE_ID, recordKey: 'GITHUB_ITEM#42#issue#12', entryType: 'github-activity-tombstone', schemaVersion: 1, repositoryId: '42', itemType: 'issue', itemId: '12' }
  let row: Record<string, unknown> = { ...tombstone, syncedAt: '2026-11-28T02:00:00.000Z' }
  Object.defineProperty(client, 'send', {
    configurable: true,
    value: async (command: unknown): Promise<unknown> => {
      if (command instanceof GetCommand) return { Item: structuredClone(row) }
      throw new Error('unexpected command')
    },
  })
  const store = new DynamoDbGitHubActivityStore('planning-table', client)
  const target = { repositoryId: '42', itemType: 'issue' as const, itemId: '12' }
  expect((await store.getActivity(WORKSPACE_ID, target))?.kind).toBe('tombstone')
  // Writes compare read times as strings, so a time of another form would never be replaced.
  for (const syncedAt of ['invalid', '2026-11-28T02:00:00Z']) {
    row = { ...tombstone, syncedAt }
    await expect(store.getActivity(WORKSPACE_ID, target)).rejects.toMatchObject({ code: 'GitHubIntegrationCorrupt' })
  }
})

test('fails closed on a copy whose update time is not a UTC time the store writes', async () => {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  const copy = {
    workspaceId: WORKSPACE_ID, recordKey: 'GITHUB_ITEM#42#issue#12', entryType: 'github-activity', schemaVersion: 1,
    repositoryId: '42', itemType: 'issue', itemId: '12', repository: 'acme/app', kind: 'issue', title: 'T', body: '', bodyTruncated: false,
    url: 'https://github.com/acme/app/issues/12', syncedAt: '2026-11-28T02:00:00.000Z', workItemKeys: [], references: [],
  }
  let row: Record<string, unknown> = { ...copy, updatedAt: '2026-11-28T01:00:00.000Z' }
  Object.defineProperty(client, 'send', {
    configurable: true,
    value: async (command: unknown): Promise<unknown> => {
      if (command instanceof GetCommand) return { Item: structuredClone(row) }
      throw new Error('unexpected command')
    },
  })
  const store = new DynamoDbGitHubActivityStore('planning-table', client)
  const target = { repositoryId: '42', itemType: 'issue' as const, itemId: '12' }
  expect((await store.getActivity(WORKSPACE_ID, target))?.kind).toBe('record')
  // The update time is part of the index keys a later write removes.
  for (const updatedAt of ['invalid', '2026-11-28T01:00:00Z']) {
    row = { ...copy, updatedAt }
    await expect(store.getActivity(WORKSPACE_ID, target)).rejects.toMatchObject({ code: 'GitHubIntegrationCorrupt' })
  }
})

test('fails closed on a cursor whose times are not the UTC times the store writes', async () => {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  let row: Record<string, unknown> = {}
  Object.defineProperty(client, 'send', {
    configurable: true,
    value: async (command: unknown): Promise<unknown> => {
      if (command instanceof QueryCommand) return { Items: [row] }
      throw new Error('unexpected command')
    },
  })
  const store = new DynamoDbGitHubActivityStore('planning-table', client)
  const valid = {
    workspaceId: WORKSPACE_ID, recordKey: 'GITHUB_INGEST#42', entryType: 'github-ingest-cursor', schemaVersion: 1, repositoryId: '42',
    reconciledAt: '2026-11-28T05:00:00.000Z', linkRevision: 1, listings: { issue: { readAt: '2026-11-28T05:00:00.000Z', continueFrom: '2026-11-20T03:00:00.000Z' } },
  }
  row = valid
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.listings?.issue?.continueFrom).toBe('2026-11-20T03:00:00.000Z')
  // A recheck that stopped before a type keeps only the type.
  row = {
    ...valid,
    listings: { issue: { readAt: '2026-11-28T05:00:00.000Z', continueFrom: '2026-11-20T03:00:00.000Z', continuePage: 2, continueAfter: 'issue#5' } },
    recheckAfter: { itemType: 'check-suite' },
    pullRequestRetries: [12],
    pullRequestResume: [{ number: 12, from: 3, head: HEAD_SHA }],
    documentsAfter: 'docs/a.md',
    progress: 4,
  }
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]).toMatchObject({
    pullRequestRetries: [12],
    pullRequestResume: [{ number: 12, from: 3, head: HEAD_SHA }],
    documentsAfter: 'docs/a.md',
    progress: 4,
    listings: { issue: { continueAfter: 'issue#5', continuePage: 2 } },
    recheckAfter: { itemType: 'check-suite' },
  })
  // Git sets no length on a path, so a long one is read back.
  row = { ...valid, documentsAfter: `docs/${'a'.repeat(5_000)}.md` }
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]?.documentsAfter).toBe(`docs/${'a'.repeat(5_000)}.md`)
  for (const broken of [
    { ...valid, reconciledAt: 'invalid' },
    { ...valid, listings: { issue: { readAt: 'invalid' } } },
    { ...valid, listings: { issue: { readAt: '2026-11-28T05:00:00.000Z', continueFrom: '2026-11-20' } } },
    { ...valid, listings: { other: { readAt: '2026-11-28T05:00:00.000Z' } } },
    // An item to continue after must belong to its own listing, be a whole key, and come with the
    // second and the page it continues in.
    { ...valid, listings: { issue: { readAt: '2026-11-28T05:00:00.000Z', continueFrom: '2026-11-20T03:00:00.000Z', continuePage: 2, continueAfter: 'comment#5' } } },
    { ...valid, listings: { issue: { readAt: '2026-11-28T05:00:00.000Z', continueFrom: '2026-11-20T03:00:00.000Z', continuePage: 2, continueAfter: 'issue#05' } } },
    { ...valid, listings: { issue: { readAt: '2026-11-28T05:00:00.000Z', continueFrom: '2026-11-20T03:00:00.000Z', continueAfter: 'issue#5' } } },
    { ...valid, listings: { issue: { readAt: '2026-11-28T05:00:00.000Z', continuePage: 2, continueAfter: 'issue#5' } } },
    { ...valid, recheckAfter: { itemType: 'review' } },
    { ...valid, pullRequestRetries: [] },
    { ...valid, pullRequestRetries: [0] },
    { ...valid, pullRequestRetries: ['12'] },
    { ...valid, pullRequestResume: [] },
    { ...valid, pullRequestResume: { number: 12, from: 3, head: HEAD_SHA } },
    { ...valid, pullRequestResume: [{ number: 12, from: 0, head: HEAD_SHA }] },
    { ...valid, pullRequestResume: [{ number: 12, from: 600, head: HEAD_SHA }] },
    { ...valid, pullRequestResume: [{ number: '12', from: 3, head: HEAD_SHA }] },
    { ...valid, pullRequestResume: [{ number: 12, from: 3 }] },
    { ...valid, pullRequestResume: [{ number: 12, from: 3, head: 'main' }] },
    { ...valid, pullRequestResume: [{ number: 12, from: 3, head: HEAD_SHA }, { number: 12, from: 4, head: HEAD_SHA }] },
    { ...valid, documentsAfter: '' },
    { ...valid, documentsAfter: 12 },
    { ...valid, progress: 0 },
  ]) {
    row = broken
    await expect(store.listIngestCursors(WORKSPACE_ID)).rejects.toThrow()
  }
})
