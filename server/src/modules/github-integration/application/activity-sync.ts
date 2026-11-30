import { GITHUB_DEFAULT_DOCUMENT_PATHS } from '@mukuroji/contracts'
import {
  githubDocumentItemId,
  isGitHubDocumentPath,
  qualifiedGitHubRepositoryNames,
  toGitHubActivityRecord,
  type GitHubActivityItemType,
  type GitHubActivityRead,
} from '../domain/activity'
import type { GitHubActivityJobTarget } from '../domain/sync-jobs'
import type {
  GitHubActivityGateway,
  GitHubActivityItemIdentity,
  GitHubActivityListResult,
  GitHubActivityStore,
  GitHubDocumentReadResult,
  GitHubIngestCursor,
  GitHubIntegrationStore,
  GitHubRepositoryLinkRecord,
  GitHubRepositoryReference,
} from './ports'

/** Days of changes the first comparison of a newly linked repository reads. */
const INITIAL_COMPARISON_DAYS = 90

/** Hours between two comparisons of one repository. */
const COMPARISON_INTERVAL_HOURS = 24

/** Overlap of a comparison with the previous one, which covers clock skew and late writes. */
const COMPARISON_OVERLAP_MILLISECONDS = 60 * 60 * 1000

/** How far before the last update it reached a cut-off comparison resumes, so updates at the same second are kept. */
const CONTINUATION_TIE_MILLISECONDS = 1000

/** Most documents one job or comparison reads. */
const DOCUMENT_READS_MAX = 50

/** Most items of an unlinked repository one reconcile run removes. */
const PURGE_BATCH = 500

/** Dependencies of the ingest (ADR 0112). */
export type GitHubActivityDependencies = {
  /** Repository links. */
  links: GitHubIntegrationStore
  /** Copies and indexes. */
  store: GitHubActivityStore
  /** GitHub reads. */
  gateway: GitHubActivityGateway
}

/** Counts of one ingest run. */
export type GitHubActivityResult = {
  /** Copies written. */
  written: number
  /** Copies replaced by tombstones or removed. */
  deleted: number
}

/**
 * Runs one ingest job against a linked repository: reads the named item from GitHub and stores
 * its copy, or a tombstone when GitHub no longer shows it.
 *
 * @param dependencies - Store and gateway.
 * @param workspaceId - Workspace.
 * @param link - Link the job was checked against.
 * @param reference - Repository, named as the delivery named it.
 * @param job - What to read.
 * @param now - Read time.
 * @returns Counts.
 */
export async function processGitHubActivityJob(
  dependencies: GitHubActivityDependencies,
  workspaceId: string,
  link: GitHubRepositoryLinkRecord,
  reference: GitHubRepositoryReference,
  job: GitHubActivityJobTarget,
  now: Date,
): Promise<GitHubActivityResult> {
  const syncedAt = now.toISOString()
  const writer = await createWriter(dependencies, workspaceId, link, reference, syncedAt)
  switch (job.kind) {
    case 'activity-issue':
      await writer.apply(identity(link, 'issue', String(job.number)), await dependencies.gateway.readIssue(reference, job.number, syncedAt))
      break
    case 'activity-comment':
      await writer.apply(
        identity(link, job.commentType, job.commentId),
        await dependencies.gateway.readComment(reference, job.commentType, job.commentId, syncedAt),
      )
      break
    case 'activity-review':
      await writer.apply(
        identity(link, 'review', job.reviewId),
        await dependencies.gateway.readReview(reference, job.number, job.reviewId, syncedAt),
      )
      break
    case 'activity-check-suite':
      await writer.apply(
        identity(link, 'check-suite', job.checkSuiteId),
        await dependencies.gateway.readCheckSuite(reference, job.checkSuiteId, syncedAt),
      )
      break
    case 'activity-push': {
      if (job.shas.length > 0) {
        for (const commit of await dependencies.gateway.readCommits(reference, job.branch, job.shas, syncedAt)) {
          // A commit is kept only when it links to something; other commits add nothing to find.
          await writer.write(commit, { onlyWithReferences: true })
        }
      }
      // The delivery named the default branch as it was then; a queued job for a branch that is no
      // longer the default would overwrite the copies of the current one, which share their paths.
      if (job.defaultBranch && await dependencies.gateway.readDefaultBranch(reference) === job.branch) {
        const patterns = link.documentPaths ?? GITHUB_DEFAULT_DOCUMENT_PATHS
        for (const path of job.paths.filter((candidate) => isGitHubDocumentPath(candidate, patterns)).slice(0, DOCUMENT_READS_MAX)) {
          await applyDocument(writer, documentIdentity(link, path), await dependencies.gateway.readDocument(reference, job.branch, path, syncedAt))
        }
      }
      break
    }
    case 'activity-repository':
      await compareGitHubRepository(dependencies, workspaceId, link, reference, now)
      break
  }
  return writer.result
}

/**
 * Compares the stored copies of a repository with GitHub: reads what changed since the last
 * comparison (or the last 90 days, the first time or after the link changed), and the documents of
 * the default branch whose blob changed, and removes documents no longer on the branch.
 *
 * @param dependencies - Store and gateway.
 * @param workspaceId - Workspace.
 * @param link - Current link.
 * @param reference - Repository with its current name.
 * @param now - Run time.
 * @returns Counts.
 */
export async function compareGitHubRepository(
  dependencies: GitHubActivityDependencies,
  workspaceId: string,
  link: GitHubRepositoryLinkRecord,
  reference: GitHubRepositoryReference,
  now: Date,
): Promise<GitHubActivityResult> {
  const syncedAt = now.toISOString()
  const cursor = (await dependencies.store.listIngestCursors(workspaceId)).find((entry) => entry.repositoryId === link.repositoryId)
  const since = comparisonStart(cursor, link, now)
  const writer = await createWriter(dependencies, workspaceId, link, reference, syncedAt)
  const lists = [
    await dependencies.gateway.listUpdatedIssues(reference, since, syncedAt),
    await dependencies.gateway.listUpdatedComments(reference, 'comment', since, syncedAt),
    await dependencies.gateway.listUpdatedComments(reference, 'review-comment', since, syncedAt),
  ]
  for (const list of lists) {
    for (const item of list.items) await writer.write(item, { keepStoredBranch: true })
  }
  await compareDocuments(dependencies, workspaceId, link, reference, writer, syncedAt)
  const continueFrom = continuationPoint(lists)
  await dependencies.store.putIngestCursor(workspaceId, {
    repositoryId: link.repositoryId,
    reconciledAt: continueFrom ?? syncedAt,
    linkRevision: link.revision,
    ...(continueFrom === undefined ? {} : { continueFrom }),
  })
  return writer.result
}

/**
 * Decides where a comparison starts reading: a second before where a cut-off comparison stopped, an hour
 * before the last complete comparison, or 90 days back the first time or after the link changed.
 *
 * @param cursor - Saved cursor, if any.
 * @param link - Current link.
 * @param now - Run time.
 * @returns The `since` time of the listings.
 */
function comparisonStart(cursor: GitHubIngestCursor | undefined, link: GitHubRepositoryLinkRecord, now: Date): string {
  if (cursor?.reconciledAt === undefined || cursor.linkRevision !== link.revision) {
    return new Date(now.getTime() - INITIAL_COMPARISON_DAYS * 24 * 60 * 60 * 1000).toISOString()
  }
  // `since` returns updates strictly after it, at whole seconds, so a cut-off comparison resumes one
  // second early: the items left at the last second it reached are read again rather than skipped.
  if (cursor.continueFrom !== undefined) return new Date(Date.parse(cursor.continueFrom) - CONTINUATION_TIE_MILLISECONDS).toISOString()
  return new Date(Date.parse(cursor.reconciledAt) - COMPARISON_OVERLAP_MILLISECONDS).toISOString()
}

/**
 * Finds how far a cut-off comparison got: the earliest last update time among the listings that
 * were cut off, so the next comparison starts from there and reads the more recent items they left
 * out.
 *
 * @param lists - Listings of the comparison, least recently updated first.
 * @returns The time to continue from, or `undefined` when every listing was complete.
 */
function continuationPoint(lists: readonly GitHubActivityListResult[]): string | undefined {
  let point: number | undefined
  for (const list of lists) {
    const last = list.items.at(-1)
    if (!list.incomplete || last === undefined) continue
    const reached = Date.parse(last.updatedAt)
    if (point === undefined || reached < point) point = reached
  }
  return point === undefined ? undefined : new Date(point).toISOString()
}

/**
 * Decides whether a repository's daily comparison is due.
 *
 * @param cursor - Its cursor, if any.
 * @param link - Current link.
 * @param now - Run time.
 * @returns Whether to compare now.
 */
export function isGitHubComparisonDue(cursor: GitHubIngestCursor | undefined, link: GitHubRepositoryLinkRecord, now: Date): boolean {
  if (cursor?.reconciledAt === undefined || cursor.linkRevision !== link.revision) return true
  return now.getTime() - Date.parse(cursor.reconciledAt) >= COMPARISON_INTERVAL_HOURS * 60 * 60 * 1000
}

/**
 * Removes a bounded batch of the copies of repositories that are no longer linked, and their
 * cursors once nothing is left.
 *
 * @param dependencies - Store.
 * @param workspaceId - Workspace.
 * @param linkedRepositoryIds - Repositories linked now.
 * @returns Copies removed.
 */
export async function purgeUnlinkedGitHubActivity(
  dependencies: Pick<GitHubActivityDependencies, 'store'>,
  workspaceId: string,
  linkedRepositoryIds: ReadonlySet<string>,
): Promise<number> {
  let removed = 0
  for (const cursor of await dependencies.store.listIngestCursors(workspaceId)) {
    if (linkedRepositoryIds.has(cursor.repositoryId) || removed >= PURGE_BATCH) continue
    const page = await dependencies.store.listRepositoryActivity(workspaceId, cursor.repositoryId, { limit: PURGE_BATCH - removed })
    for (const stored of page.items) {
      await dependencies.store.purgeActivity(workspaceId, stored)
      removed += 1
    }
    if (!page.truncated) await dependencies.store.deleteIngestCursor(workspaceId, cursor.repositoryId)
  }
  return removed
}

/**
 * Reads the documents of the default branch whose blob changed, and removes the copies of
 * documents no longer on the branch or no longer matched by the link's patterns.
 *
 * @param dependencies - Store and gateway.
 * @param workspaceId - Workspace.
 * @param link - Current link.
 * @param reference - Repository.
 * @param writer - Writer of this run.
 * @param syncedAt - Read time.
 */
async function compareDocuments(
  dependencies: GitHubActivityDependencies,
  workspaceId: string,
  link: GitHubRepositoryLinkRecord,
  reference: GitHubRepositoryReference,
  writer: Writer,
  syncedAt: string,
): Promise<void> {
  const branch = await dependencies.gateway.readDefaultBranch(reference)
  if (branch === null) return
  const patterns = link.documentPaths ?? GITHUB_DEFAULT_DOCUMENT_PATHS
  const listing = await dependencies.gateway.listFiles(reference, branch)
  const files = listing.files.filter((file) => isGitHubDocumentPath(file.path, patterns))
  const stored = new Map((await dependencies.store.listRepositoryDocumentVersions(workspaceId, link.repositoryId))
    .map((version) => [version.itemId, version]))
  let reads = 0
  for (const file of files) {
    const target = documentIdentity(link, file.path)
    // A copy or a rejected file's tombstone of the same blob need not be read again.
    if (stored.get(target.itemId)?.blobSha === file.blobSha || reads >= DOCUMENT_READS_MAX) continue
    reads += 1
    await applyDocument(writer, target, await dependencies.gateway.readDocument(reference, branch, file.path, syncedAt))
  }
  // A cut listing cannot prove that a file is gone.
  if (listing.truncated) return
  const present = new Set(files.map((file) => file.path))
  for (const version of stored.values()) {
    if (!version.tombstone && version.path !== undefined && !present.has(version.path)) await writer.apply(documentIdentity(link, version.path), null)
  }
}

/**
 * Stores a document read: its copy, or a tombstone that remembers a rejected blob so the same
 * blob is not read again. A file gone between the tree listing and the read remembers no blob,
 * so it is read again once it comes back.
 *
 * @param writer - Writer of this run.
 * @param target - Document that was read.
 * @param result - Outcome of the read.
 */
async function applyDocument(writer: Writer, target: GitHubActivityItemIdentity, result: GitHubDocumentReadResult): Promise<void> {
  if (result.kind === 'document') await writer.apply(target, result.read)
  else await writer.apply(target, null, result.kind === 'rejected' && result.blobSha !== undefined ? { blobSha: result.blobSha } : {})
}

/** Writes the copies of one run and counts them. */
type Writer = {
  /** Counts so far. */
  result: GitHubActivityResult
  /**
   * Stores a read item, or a tombstone when the read found nothing.
   *
   * @param target - Item that was read.
   * @param read - What GitHub returned, or `null` when it no longer shows the item.
   * @param options - Tombstone details.
   * @param options.blobSha - Blob of a document on the branch, kept on its tombstone when it cannot be ingested.
   */
  apply(target: GitHubActivityItemIdentity, read: GitHubActivityRead | null, options?: { blobSha?: string }): Promise<void>
  /**
   * Stores a read item.
   *
   * @param read - Item as read.
   * @param options - Write options.
   * @param options.onlyWithReferences - Skip the item unless it mentions a key or an issue.
   * @param options.keepStoredBranch - Keep the stored branch when the read has none, as a listing
   *   of issues does not name a pull request's branch.
   */
  write(read: GitHubActivityRead, options?: { onlyWithReferences?: boolean, keepStoredBranch?: boolean }): Promise<void>
}

/**
 * Creates the writer of one run, which resolves `owner/repo#123` references against the linked
 * repositories. Links keep the name they were saved with, so the run's repository is also known by
 * its current name, and the current names of the other linked repositories are read once, the first
 * time a reference names a repository the links do not.
 *
 * @param dependencies - Store, links and gateway.
 * @param workspaceId - Workspace.
 * @param link - Link the run was checked against.
 * @param reference - The run's repository with its current name.
 * @param syncedAt - Read time.
 * @returns The writer.
 */
async function createWriter(
  dependencies: GitHubActivityDependencies,
  workspaceId: string,
  link: GitHubRepositoryLinkRecord,
  reference: GitHubRepositoryReference,
  syncedAt: string,
): Promise<Writer> {
  const links = await dependencies.links.listRepositoryLinks(workspaceId)
  const repositoryIdsByName = new Map(links.map((entry) => [entry.repository.toLowerCase(), entry.repositoryId]))
  repositoryIdsByName.set(reference.repository.toLowerCase(), reference.repositoryId)
  let currentNamesRead = false
  /**
   * Adds the current names of the other linked repositories when a text names one the map lacks.
   *
   * @param texts - Texts of the item about to be written.
   */
  const learnCurrentNames = async (texts: readonly string[]): Promise<void> => {
    if (currentNamesRead || qualifiedGitHubRepositoryNames(texts).every((name) => repositoryIdsByName.has(name))) return
    currentNamesRead = true
    for (const entry of links) {
      if (entry.repositoryId === reference.repositoryId) continue
      // A failed read fails the run so the job is retried; only an unreadable repository is skipped.
      const name = await dependencies.gateway.readRepositoryName(entry)
      if (name !== null) repositoryIdsByName.set(name.toLowerCase(), entry.repositoryId)
    }
  }
  const result: GitHubActivityResult = { written: 0, deleted: 0 }
  const write: Writer['write'] = async (read, options = {}) => {
    let source = read
    if (options.keepStoredBranch && read.branch === undefined && read.kind === 'pull-request') {
      const stored = await dependencies.store.getActivity(workspaceId, read)
      if (stored?.kind === 'record' && stored.record.branch !== undefined) source = { ...read, branch: stored.record.branch }
    }
    await learnCurrentNames([source.title, source.text])
    const record = toGitHubActivityRecord(source, repositoryIdsByName)
    if (options.onlyWithReferences && record.workItemKeys.length === 0 && record.references.length === 0) return
    if (await dependencies.store.putActivity(workspaceId, record, link.revision) === 'written') result.written += 1
  }
  return {
    result,
    write,
    async apply(target, read, options = {}) {
      if (read) {
        await write(read)
        return
      }
      if (await dependencies.store.deleteActivity(workspaceId, target, syncedAt, link.revision, options) === 'deleted') result.deleted += 1
    },
  }
}

/**
 * Builds the identity of an item of a linked repository.
 *
 * @param link - Link.
 * @param itemType - Stored type.
 * @param itemId - ID.
 * @returns The identity.
 */
function identity(link: GitHubRepositoryLinkRecord, itemType: GitHubActivityItemType, itemId: string): GitHubActivityItemIdentity {
  return { repositoryId: link.repositoryId, itemType, itemId }
}

/**
 * Builds the identity of a repository document.
 *
 * @param link - Link.
 * @param path - File path.
 * @returns The identity.
 */
function documentIdentity(link: GitHubRepositoryLinkRecord, path: string): GitHubActivityItemIdentity {
  return { repositoryId: link.repositoryId, itemType: 'document', itemId: githubDocumentItemId(path) }
}
