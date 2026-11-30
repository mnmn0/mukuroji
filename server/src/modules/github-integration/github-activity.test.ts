import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb'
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
import { listWorkItemGitHubActivity } from './application/activity-read'
import { processGitHubSyncJob, reconcileGitHubPullRequests } from './application/pull-request-sync'
import type {
  GitHubActivityGateway,
  GitHubActivityListResult,
  GitHubAppGateway,
  GitHubCommentType,
  GitHubDocumentReadResult,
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
  parseGitHubDocument,
  parseGitHubIssue,
  parseGitHubPullRequest,
  parseGitHubReview,
} from './adapter-out/github/github-activity-parsers'

/** Workspace of the tests. */
const WORKSPACE_ID = 'workspace-1'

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
  /** Files of the default branch. */
  files: GitHubRepositoryFile[] = []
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
  /** Repository names the issue reads used. */
  readonly repositories: string[] = []
  /** Current repository names by repository ID; a missing ID keeps the name it was asked with. */
  names = new Map<string, string | null>()
  /** Repository IDs whose names were read. */
  readonly nameReads: string[] = []
  /** Whether name reads fail as GitHub being unavailable would. */
  nameReadsFail = false
  /** Current default branch. */
  defaultBranch = 'main'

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
   * @returns The set answer.
   */
  async readIssue(reference: GitHubRepositoryReference, number: number): Promise<GitHubActivityRead | null> {
    this.repositories.push(reference.repository)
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
   * @returns Nothing.
   */
  async readCheckSuite(): Promise<GitHubActivityRead | null> {
    return null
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
   * @param _branch - Branch.
   * @param path - Path.
   * @returns The set answer.
   */
  async readDocument(_reference: unknown, _branch: string, path: string): Promise<GitHubDocumentReadResult> {
    this.documentReads.push(path)
    const document = this.documents.get(path)
    if (document) return { kind: 'document', read: document }
    const rejected = this.rejectedBlobs.get(path)
    return rejected === undefined ? { kind: 'gone' } : { kind: 'rejected', blobSha: rejected }
  }

  /**
   * Lists files.
   *
   * @returns The set files.
   */
  async listFiles(): Promise<{ files: GitHubRepositoryFile[], truncated: boolean }> {
    return { files: this.files, truncated: false }
  }

  /**
   * Lists updated issues.
   *
   * @param _reference - Repository.
   * @param since - Lower bound.
   * @param _syncedAt - Read time.
   * @param firstPage - Page to start at.
   * @returns The set issues, with the page that continues them when cut off.
   */
  async listUpdatedIssues(_reference: unknown, since: string, _syncedAt: string, firstPage = 1): Promise<GitHubActivityListResult> {
    this.since.push(since)
    this.firstPages.push(firstPage)
    return {
      items: this.updatedIssues,
      incomplete: this.updatedIssuesIncomplete,
      ...(this.updatedIssuesIncomplete ? { nextPage: firstPage + 10 } : {}),
    }
  }

  /**
   * Lists updated comments.
   *
   * @returns Nothing.
   */
  async listUpdatedComments(): Promise<{ items: GitHubActivityRead[], incomplete: boolean }> {
    return { items: [], incomplete: false }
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
  expect(cursor?.continueFrom).toBeUndefined()
  expect(isGitHubComparisonDue(cursor, link, new Date('2026-11-29T04:00:00Z'))).toBe(false)
  expect(isGitHubComparisonDue(cursor, link, new Date('2026-11-29T05:00:00Z'))).toBe(true)
  expect(isGitHubComparisonDue(cursor, { ...link, revision: 2 }, now)).toBe(true)
  // An unchanged blob is not read again, and a file gone from the branch loses its copy.
  gateway.documentReads.length = 0
  gateway.files = []
  const later = new Date('2026-11-29T05:00:00Z')
  expect(await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, later)).toMatchObject({ deleted: 1 })
  expect(gateway.since[1]).toBe('2026-11-28T04:00:00.000Z')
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
  expect(cursor).toMatchObject({ reconciledAt: '2026-11-20T03:00:00.000Z', continueFrom: '2026-11-20T03:00:00.000Z' })
  // The cursor is more than a day old, so the next hourly run continues the comparison.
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
  expect(completed?.continueFrom).toBeUndefined()
  // A complete comparison is read again from an hour before it.
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-29T07:00:00Z'))
  expect(gateway.since[3]).toBe('2026-11-28T06:00:00.000Z')
})

test('reads on by page when a cut-off comparison cannot move past the second it stopped in', async () => {
  const { store, gateway, dependencies } = await fixtures()
  gateway.updatedIssues = [read({ updatedAt: '2026-11-20T03:00:00.000Z' })]
  gateway.updatedIssuesIncomplete = true
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T05:00:00Z'))
  // The next comparison stops in the same second again, so the one after it reads on from page 11,
  // starting one page early so items that removals moved back to page 10 are still read.
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T06:00:00Z'))
  expect((await store.listIngestCursors(WORKSPACE_ID))[0]).toMatchObject({ continueFrom: '2026-11-20T03:00:00.000Z', continuePage: 11 })
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T07:00:00Z'))
  expect(gateway.firstPages).toEqual([1, 1, 10])
  expect(gateway.since.slice(1)).toEqual(['2026-11-20T02:59:59.000Z', '2026-11-20T02:59:59.000Z'])
  // Once it moves past that second, it reads from page 1 again.
  gateway.updatedIssues = [read({ updatedAt: '2026-11-20T04:00:00.000Z' })]
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T08:00:00Z'))
  const moved = (await store.listIngestCursors(WORKSPACE_ID))[0]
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
  expect(gateway.nameReads).toEqual(['43'])
  const stored = await store.getActivity(WORKSPACE_ID, { repositoryId: '42', itemType: 'commit', itemId: sha })
  expect(stored?.kind === 'record' ? stored.record.references : []).toEqual([
    { repositoryId: '43', number: 5 },
    { repositoryId: '42', number: 7 },
  ])
  // Names the links already know need no reads.
  gateway.nameReads.length = 0
  const plain = 'd'.repeat(40)
  gateway.commits.set(plain, read({ itemType: 'commit', itemId: plain, kind: 'commit', title: 'See acme/app#7', text: '', branch: 'main' }))
  await processGitHubActivityJob(dependencies, WORKSPACE_ID, renamed, reference, {
    kind: 'activity-push', branch: 'main', defaultBranch: true, shas: [plain], paths: [],
  }, new Date('2026-11-28T01:00:00Z'))
  expect(gateway.nameReads).toEqual([])
  // A saved name GitHub no longer uses for the repository links nothing.
  const stale = 'f'.repeat(40)
  gateway.commits.set(stale, read({ itemType: 'commit', itemId: stale, kind: 'commit', title: 'See acme/old-lib#9', text: '', branch: 'main' }))
  expect((await processGitHubActivityJob(dependencies, WORKSPACE_ID, renamed, reference, {
    kind: 'activity-push', branch: 'main', defaultBranch: true, shas: [stale], paths: [],
  }, new Date('2026-11-28T01:00:00Z'))).written).toBe(0)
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
  gateway.updatedIssues = [read({ kind: 'pull-request', title: 'Login', syncedAt: '2026-11-28T06:00:00.000Z' })]
  await compareGitHubRepository(dependencies, WORKSPACE_ID, link, reference, new Date('2026-11-28T06:00:00Z'))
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
  expect(parseGitHubDocument({ type: 'file', encoding: 'base64', content, size: 11, sha: 'c'.repeat(40), html_url: 'https://github.com/acme/app/blob/main/docs/a.md' }, 'docs/a.md', reference, syncedAt))
    .toMatchObject({ title: 'Spec', text: '# Spec\nMK-1', blobSha: 'c'.repeat(40), itemId: githubDocumentItemId('docs/a.md') })
  expect(parseGitHubDocument({ type: 'file', encoding: 'base64', content: Buffer.from([0xff, 0xfe]).toString('base64'), size: 2, sha: 'c'.repeat(40), html_url: 'https://github.com/x' }, 'docs/a.md', reference, syncedAt))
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
