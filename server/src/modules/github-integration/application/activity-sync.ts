import { GITHUB_DEFAULT_DOCUMENT_PATHS } from '@mukuroji/contracts'
import {
  githubActivityItemKey,
  githubDocumentItemId,
  isGitHubDocumentPath,
  qualifiedGitHubRepositoryNames,
  toGitHubActivityRecord,
  type GitHubActivityItemType,
  type GitHubActivityRead,
  type GitHubActivityRecord,
} from '../domain/activity'
import { GitHubIntegrationError } from '../domain/github-integration-error'
import type { GitHubActivityJobTarget } from '../domain/sync-jobs'
import type {
  GitHubActivityGateway,
  GitHubActivityItemIdentity,
  GitHubActivityListResult,
  GitHubActivityStore,
  GitHubComparisonListing,
  GitHubDocumentReadResult,
  GitHubIngestCursor,
  GitHubIntegrationStore,
  GitHubListingPosition,
  GitHubRecheckPosition,
  GitHubRepositoryFile,
  GitHubRepositoryLinkRecord,
  GitHubRepositoryReference,
} from './ports'

/** Days of changes the first comparison of a newly linked repository reads. */
const INITIAL_COMPARISON_DAYS = 90

/** Hours between two comparisons of one repository. */
const COMPARISON_INTERVAL_HOURS = 24

/** Overlap of a comparison with the previous one, which covers clock skew and late writes. */
const COMPARISON_OVERLAP_MILLISECONDS = 60 * 60 * 1000

/** Most stored issues and comments one comparison reads again to find items deleted without a webhook. */
const RECHECK_MAX = 50

/** Stored types a recheck reads again, in the order a pass goes through them. */
const RECHECK_TYPES = ['issue', 'comment', 'review-comment', 'check-suite'] as const

/** Check suite states GitHub can still change: a suite in one of them is read again by a recheck. */
const UNFINISHED_CHECK_SUITE_STATES: ReadonlySet<string> = new Set(['queued', 'in_progress', 'requested', 'waiting', 'pending'])

/** How far before the last update it reached a cut-off comparison resumes, so updates at the same second are kept. */
const CONTINUATION_TIE_MILLISECONDS = 1000

/** Most pull requests a cursor keeps to read their reviews and check suites again. */
const PULL_REQUEST_RETRIES_MAX = 50

/** Most repository name lookups one run makes to resolve references to other repositories. */
const REPOSITORY_NAME_LOOKUPS_MAX = 20

/** Most documents one job or comparison reads. */
const DOCUMENT_READS_MAX = 50

/**
 * Most document reads, failed ones included, one comparison makes, so documents that keep
 * failing do not take every read from the ones listed after them.
 */
const DOCUMENT_READ_ATTEMPTS_MAX = DOCUMENT_READS_MAX * 2

/** Most items of an unlinked repository one reconcile run removes. */
const PURGE_BATCH = 500

/**
 * Time one comparison works before it saves where it stands and stops. Two comparisons of a queue
 * batch, or one after the hourly reconcile's other work, still finish within the five-minute
 * Lambda timeout, and the next comparison continues from the saved positions.
 */
export const GITHUB_COMPARISON_BUDGET_MILLISECONDS = 120_000

/** Listings of a comparison, in the order they are read. */
const COMPARISON_LISTINGS: readonly GitHubComparisonListing[] = ['issue', 'comment', 'review-comment']

/** Dependencies of the ingest (ADR 0112). */
export type GitHubActivityDependencies = {
  /** Repository links. */
  links: GitHubIntegrationStore
  /** Copies and indexes. */
  store: GitHubActivityStore
  /** GitHub reads. */
  gateway: GitHubActivityGateway
  /**
   * Current time, read when each GitHub read starts and to keep a comparison within its budget.
   * Absent in tests, where read times step one millisecond from the run's time and no budget runs out.
   */
  clock?: () => Date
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
  if (job.kind === 'activity-repository') return compareGitHubRepository(dependencies, workspaceId, link, reference, now)
  const clock = createRunClock(now, dependencies.clock)
  const writer = await createWriter(dependencies, workspaceId, link, reference)
  const { gateway } = dependencies
  /**
   * Reads one item with the time the read starts and stores what it found.
   *
   * @param target - Item.
   * @param read - The read, given its start time.
   */
  const readAndApply = async (target: GitHubActivityItemIdentity, read: (syncedAt: string) => Promise<GitHubActivityRead | null>) => {
    const syncedAt = clock.readTime()
    await writer.apply(target, await read(syncedAt), syncedAt)
  }
  switch (job.kind) {
    case 'activity-issue':
      await readAndApply(identity(link, 'issue', String(job.number)),
        (syncedAt) => gateway.readIssue(reference, job.number, syncedAt, { pullRequest: job.pullRequest === true }))
      break
    case 'activity-comment':
      await readAndApply(identity(link, job.commentType, job.commentId),
        (syncedAt) => gateway.readComment(reference, job.commentType, job.commentId, syncedAt))
      break
    case 'activity-review':
      await readAndApply(identity(link, 'review', job.reviewId), (syncedAt) => gateway.readReview(reference, job.number, job.reviewId, syncedAt))
      break
    case 'activity-check-suite':
      await readAndApply(identity(link, 'check-suite', job.checkSuiteId), (syncedAt) => gateway.readCheckSuite(reference, job.checkSuiteId, syncedAt))
      break
    case 'activity-push': {
      if (job.shas.length > 0) {
        for (const commit of await gateway.readCommits(reference, job.branch, job.shas, clock.readTime())) {
          // A commit is kept only when it links to something; other commits add nothing to find.
          await writer.write(commit, { onlyWithReferences: true })
        }
      }
      const patterns = link.documentPaths ?? GITHUB_DEFAULT_DOCUMENT_PATHS
      const candidates = job.paths.filter((candidate) => isGitHubDocumentPath(candidate, patterns)).slice(0, DOCUMENT_READS_MAX)
      // The delivery named the default branch as it was then; a queued job for a branch that is no
      // longer the default would overwrite the copies of the current one, which share their paths.
      if (job.defaultBranch && candidates.length > 0 && await gateway.readDefaultBranch(reference) === job.branch) {
        // Only regular files of the branch's tree are read, each from the blob the tree lists: a
        // symbolic link is no document, and only the tree's mode tells it from a file. The paths
        // are looked up through the directories on their way rather than in the whole tree, which
        // GitHub cuts for a large repository; a path a cut directory cannot answer for is left as
        // it is, since it cannot tell whether it is a link or gone.
        const listedAt = clock.readTime()
        const lookup = await gateway.findFiles(reference, job.branch, candidates)
        const files = new Set(lookup.files.map((file) => file.path))
        const unconfirmed = new Set(lookup.unconfirmed)
        // A push names at most a bounded number of documents, so all of them are read whatever the time.
        const reads = await readDocuments(dependencies, link, reference, job.branch, lookup.files, listedAt, () => true, DOCUMENT_READS_MAX)
        for (const document of reads?.documents ?? []) await applyDocument(writer, document.target, document.result, document.syncedAt)
        // A path that is no regular file of the tree has no document: a copy stored under it goes,
        // with the time of the tree read. Nothing goes when the branch stopped being the default.
        if (reads !== null) {
          for (const candidate of candidates) {
            if (!files.has(candidate) && !unconfirmed.has(candidate)) await writer.apply(documentIdentity(link, candidate), null, listedAt)
          }
        }
        if (reads?.error !== undefined) throw reads.error
      }
      break
    }
  }
  return writer.result
}

/**
 * Compares the stored copies of a repository with GitHub: reads what changed since the last
 * comparison (or the last 90 days, the first time or after the link changed), and the documents of
 * the default branch whose blob changed, and removes documents no longer on the branch.
 *
 * Each listing keeps its own position. A listing GitHub refuses (for example, while the
 * installation has not approved the Issues permission) keeps the position it had and fails the run
 * once the rest is done and saved, so the documents and the other listings still move on. A
 * comparison that reaches its time budget saves where each listing stopped; the next one continues
 * there.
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
  const clock = createRunClock(now, dependencies.clock)
  const cursor = (await dependencies.store.listIngestCursors(workspaceId)).find((entry) => entry.repositoryId === link.repositoryId)
  const sameLink = cursor?.linkRevision === link.revision
  const writer = await createWriter(dependencies, workspaceId, link, reference)
  const failures: unknown[] = []
  // The documents go first, with up to half the run's time to read, so the listings, which keep
  // their own positions, cannot leave them unread run after run.
  let documentsLeft = false
  let documentsAfter = sameLink ? cursor?.documentsAfter : undefined
  try {
    const documents = await compareDocuments(dependencies, workspaceId, link, reference, writer, clock, failures, documentsAfter)
    documentsLeft = documents.left
    documentsAfter = documents.after
  } catch (error) {
    // Documents that could not be compared are compared again at the next hourly reconcile.
    documentsLeft = true
    failures.push(error)
  }
  // Pull requests whose reviews or check suites the last comparison could not read are read again
  // first: the listings may not show them again until they next change.
  const retries = new Set<number>()
  const positions: PullRequestPositions = {
    previous: new Map((sameLink ? cursor?.pullRequestResume ?? [] : []).map(({ number, from, head }) => [number, { from, head }])),
    next: new Map(),
  }
  for (const number of sameLink ? cursor?.pullRequestRetries ?? [] : []) {
    if (clock.spent()) {
      keepWithPosition(retries, positions, number, 0, undefined, positions.previous.get(number))
      continue
    }
    await readPullRequestActivity(dependencies, reference, writer, clock, number, retries, failures, positions, true)
  }
  const listings: Partial<Record<GitHubComparisonListing, GitHubListingPosition>> = {}
  for (const listing of COMPARISON_LISTINGS) {
    const previous = sameLink ? cursor?.listings?.[listing] : undefined
    if (clock.spent()) {
      // Out of time: the listing keeps where it stood, or the start of its first window.
      listings[listing] = previous ?? { readAt: clock.startedAt, startFrom: listingStart(undefined, now) }
      continue
    }
    try {
      const position = await compareListing(dependencies, reference, writer, clock, listing, previous, now, retries, failures, positions)
      if (position) listings[listing] = position
    } catch (error) {
      // The listing keeps where it stood, so its window is read again once GitHub answers. A first
      // read keeps the start of its window, so the next one does not count 90 days from a later run.
      failures.push(error)
      listings[listing] = previous ?? { readAt: clock.startedAt, startFrom: listingStart(undefined, now) }
    }
  }
  let recheckAfter = sameLink ? cursor?.recheckAfter : undefined
  try {
    const recheck = await recheckItems(dependencies, workspaceId, link, reference, writer, recheckAfter, clock)
    recheckAfter = recheck.next
    if (recheck.error !== undefined) failures.push(recheck.error)
  } catch (error) {
    failures.push(error)
  }
  const keptRetries = [...retries].slice(0, PULL_REQUEST_RETRIES_MAX)
  const keptPositions = keptRetries.flatMap((number) => {
    const position = positions.next.get(number)
    return position === undefined ? [] : [{ number, ...position }]
  })
  // Saved only while the link is unchanged and no other comparison saved or recreated the cursor
  // since this one read it, so an older comparison that ends later does not take back a newer
  // one's progress.
  const saved = await dependencies.store.putIngestCursor(workspaceId, {
    repositoryId: link.repositoryId,
    reconciledAt: clock.startedAt,
    linkRevision: link.revision,
    listings,
    ...(recheckAfter === undefined ? {} : { recheckAfter }),
    ...(keptRetries.length === 0 ? {} : { pullRequestRetries: keptRetries }),
    ...(keptPositions.length === 0 ? {} : { pullRequestResume: keptPositions }),
    ...(documentsLeft && documentsAfter !== undefined ? { documentsAfter } : {}),
    // A run that ran out of time, or left documents unread, continues at the next hourly reconcile
    // rather than a day later.
    ...(clock.spent() || documentsLeft ? { unfinished: true } : {}),
  }, cursor)
  // A closing tenant takes no more writes; the failures no longer matter to it.
  if (saved !== 'stale' && failures.length > 0) throw failures[0]
  return writer.result
}

/**
 * Reads one listing of a comparison from where it stood and writes its items, stopping early
 * when the comparison runs out of time.
 *
 * @param dependencies - Gateway.
 * @param reference - Repository.
 * @param writer - Writer of this run.
 * @param clock - Clock of this run.
 * @param listing - Which listing.
 * @param previous - Where the listing stood, if it was read before under the current link.
 * @param now - Run time, which the first read counts 90 days back from.
 * @param retries - Pull requests whose reviews or check suites could not be read, for the next comparison.
 * @param failures - Failures of this run, which a pull request's reviews or check suites that cannot
 *   be read are added to without stopping the listing.
 * @param positions - Where writing each pull request's reviews stopped.
 * @returns Where the listing stands now, or `undefined` when it has no position yet.
 */
async function compareListing(
  dependencies: GitHubActivityDependencies,
  reference: GitHubRepositoryReference,
  writer: Writer,
  clock: RunClock,
  listing: GitHubComparisonListing,
  previous: GitHubListingPosition | undefined,
  now: Date,
  retries: Set<number>,
  failures: unknown[],
  positions: PullRequestPositions,
): Promise<GitHubListingPosition | undefined> {
  const since = listingStart(previous, now)
  const continuing = previous?.continueFrom !== undefined
  // A read that stopped inside a second continues at the page holding the first item it did not
  // reach, reading the page before it again: removals in that second since the last read shift
  // later items to earlier pages, and one page of overlap keeps them in view. It passes over the
  // items up to the last one written, when that one is still in view.
  const after = continuing ? previous.continueAfter : undefined
  const firstPage = !continuing ? 1 : Math.max(1, (previous.continuePage ?? 1) - 1)
  const readAt = clock.readTime()
  // Reading pages stops once half the run's time is gone, so the pages read are left time to write.
  // A continuation reads at least the page after the overlap, and writes at least the first item it
  // did not reach even past the run's time, so a run that reads little still moves on.
  let pagesAsked = 0
  const options = {
    continueWhile: () => {
      pagesAsked += 1
      return (after !== undefined && pagesAsked === 1) || clock.canRead()
    },
  }
  const list = listing === 'issue'
    ? await dependencies.gateway.listUpdatedIssues(reference, since, readAt, firstPage, options)
    : await dependencies.gateway.listUpdatedComments(reference, listing, since, readAt, firstPage, options)
  // Items are passed over by the one last written, never by count: an item edited since then moves
  // out of the second and shifts the rest forward, so a count would pass over an unread item. The
  // item counts only while it is still in that second; edited, it is listed later and passes over
  // nothing. When it is not in the pages read, nothing is passed over and the pages are written again.
  // The listing was read by the repository's name, and listed issues carry no repository ID: the
  // name is read again through the ID before anything is written, so a rename that gave the name to
  // another repository during the read writes none of its items under this link.
  await confirmRepositoryName(dependencies, reference)
  const reachedIndex = after === undefined
    ? -1
    : list.items.findIndex((item) => listingItemKey(item) === after && updateSecond(item) === previous?.continueFrom)
  const skip = reachedIndex + 1
  const items = list.items.slice(skip)
  let written = 0
  for (const item of items) {
    // The forced page may use the run's time up; the one item past it keeps the next run from
    // reading the same pages again, so the overrun is bounded by one item.
    if (clock.spent() && (after === undefined || written > 0)) break
    await writer.write(item, { keepStoredBranch: true })
    // Reviews and check suites have no update listing; a pull request that changed is read for its
    // own, so those whose webhook was missed are stored too.
    // A pull request whose reviews cannot be kept for the next comparison, because the retries are
    // full or the time ran out without room to keep it, cuts the listing before it, so the next
    // comparison lists it again rather than leaving its reviews unread. A listed pull request was
    // updated since its position was saved, and a review added since sits before the check suites
    // the position counted, so it is read from its first item.
    if (item.kind === 'pull-request' && item.number !== undefined
      && !await readPullRequestActivity(dependencies, reference, writer, clock, item.number, retries, failures, positions, false)) break
    written += 1
  }
  const cut = written < items.length
  // A read whose pages hold nothing after the item it continues after has still reached that item.
  const reached = cut ? items[written - 1] : items.at(-1) ?? list.items[skip - 1]
  // Nothing was written: the listing stays where it stood, or, the first time, keeps the start of
  // its window so the next read does not count 90 days from a later run.
  if (cut && reached === undefined) return previous ?? { readAt, startFrom: since }
  const continueFrom = (list.incomplete || cut) && reached !== undefined ? updateSecond(reached) : undefined
  // A cut-off read that stopped in the same second as the last one cannot move forward by time, as
  // more updates share that second than one read returns: the next one reads the same window from
  // the item this read reached, whether the pages or the time ran out or a pull request could not be kept.
  const stalled = continuing && continueFrom !== undefined && continueFrom === previous.continueFrom
  const resume = !stalled || reached === undefined ? {} : itemReached(list, firstPage, skip, written, reached, previous)
  return {
    readAt,
    ...(continueFrom === undefined ? {} : { continueFrom }),
    ...(resume.continuePage === undefined ? {} : { continuePage: resume.continuePage }),
    ...(resume.continueAfter === undefined ? {} : { continueAfter: resume.continueAfter }),
  }
}

/**
 * Reads the update time of a listed item in the form a listing position keeps.
 *
 * @param item - Listed item.
 * @returns Its update time as a UTC ISO string.
 */
function updateSecond(item: GitHubActivityRead): string {
  return new Date(Date.parse(item.updatedAt)).toISOString()
}

/**
 * Names an item of a listing for `continueAfter`.
 *
 * @param item - Listed item.
 * @returns Its stored identity, `<type>#<id>`.
 */
function listingItemKey(item: GitHubActivityRead): string {
  return githubActivityItemKey(item.itemType, item.itemId)
}

/**
 * Confirms that the repository's name still names the linked repository, read through its ID.
 *
 * @param dependencies - Gateway.
 * @param reference - Repository, with the name the reads used.
 * @throws GitHubIntegrationError A retryable `GitHubRepositoryRenamed` when the name changed or the
 *   repository cannot be read, so the listing keeps its position and is read again.
 */
async function confirmRepositoryName(dependencies: GitHubActivityDependencies, reference: GitHubRepositoryReference): Promise<void> {
  const name = await dependencies.gateway.readRepositoryName(reference)
  if (name === null || name.toLowerCase() !== reference.repository.toLowerCase()) {
    throw new GitHubIntegrationError('unavailable', 'GitHubRepositoryRenamed', 'The GitHub repository was renamed during the comparison.', {
      retryable: true,
    })
  }
}

/**
 * Reads and writes the reviews and check suites of one pull request. One that cannot be read is
 * kept for the next comparison and reported, without holding a listing back, so a single pull
 * request cannot stall a listing run after run, and its reviews are still read once GitHub answers.
 * Writing stops when the comparison runs out of time; the pull request is then kept the same way,
 * with how many of its items were written, and the next comparison writes from there, so a pull
 * request with many reviews moves on run after run rather than writing the same first ones again.
 * Each pull request keeps its own position, so one that keeps failing does not hold back another.
 * Only the read of a waiting pull request continues from its position: a review added later is
 * listed before the check suites the position counted, and the listing that shows the pull
 * request updated reads it from its first item.
 *
 * @param dependencies - Gateway.
 * @param reference - Repository.
 * @param writer - Writer of this run.
 * @param clock - Clock of this run.
 * @param number - Pull request number.
 * @param retries - Pull requests to read again next time; this one is added on failure and removed on success.
 * @param failures - Failures of this run.
 * @param positions - Where earlier comparisons stopped writing, and where this one stops.
 * @param resume - Whether to continue from the saved position; `false` reads from the first item.
 * @returns Whether the pull request was read, or kept for the next comparison; `false` when it was
 *   neither, because the retries already hold {@link PULL_REQUEST_RETRIES_MAX} other pull requests.
 */
async function readPullRequestActivity(
  dependencies: GitHubActivityDependencies,
  reference: GitHubRepositoryReference,
  writer: Writer,
  clock: RunClock,
  number: number,
  retries: Set<number>,
  failures: unknown[],
  positions: PullRequestPositions,
  resume: boolean,
): Promise<boolean> {
  let written = 0
  let head: string | undefined
  const previous = resume ? positions.previous.get(number) : undefined
  try {
    const read = await dependencies.gateway.listPullRequestActivity(reference, number, clock.readTime())
    // The reviews and check suites were read by the repository's name after the pull request
    // confirmed its ID: the name is read again through the ID before any of them is written, so a
    // rename that gave the name to another repository during the read writes none of its items.
    await confirmRepositoryName(dependencies, reference)
    head = read.head
    // GitHub lists reviews and check suites oldest first, so new ones of each come after those
    // written. A position counts only for the head it was written on: a new head lists other check
    // suites.
    written = previous !== undefined && previous.head === head ? previous.from : 0
    // The reviews are stored even when the check suites could not be read after them.
    for (; written < read.items.length; written += 1) {
      if (clock.spent()) return keepWithPosition(retries, positions, number, written, head, previous)
      await writer.write(read.items[written])
    }
    if (read.failure !== undefined) throw read.failure
    retries.delete(number)
    positions.next.delete(number)
    return true
  } catch (error) {
    failures.push(error)
    return keepWithPosition(retries, positions, number, written, head, previous)
  }
}

/**
 * Keeps a pull request to read again, with where writing its items continues: how many were
 * written on the head that was read, or, when nothing was read, the position it had.
 *
 * @param retries - Pull requests to read again next time.
 * @param positions - Where writing each pull request's items continues.
 * @param number - Pull request number.
 * @param written - How many of its listed items were written.
 * @param head - Head commit that was read; absent when the read failed before listing.
 * @param previous - Position the read continued from, kept when nothing was read; absent when the
 *   read started from the first item.
 * @returns Whether it is kept.
 */
function keepWithPosition(
  retries: Set<number>,
  positions: PullRequestPositions,
  number: number,
  written: number,
  head: string | undefined,
  previous: PullRequestPosition | undefined,
): boolean {
  if (!keepForRetry(retries, number)) return false
  if (head !== undefined && written > 0) positions.next.set(number, { from: written, head })
  else if (head === undefined && previous !== undefined) positions.next.set(number, previous)
  else positions.next.delete(number)
  return true
}

/** Where writing a pull request's reviews and check suites continues. */
type PullRequestPosition = {
  /** How many of its listed items were written. */
  from: number
  /** Head commit they were listed for. */
  head: string
}

/** Where writing pull requests' items stopped, by pull request number. */
type PullRequestPositions = {
  /** Positions the last comparison saved. */
  previous: ReadonlyMap<number, PullRequestPosition>
  /** Positions this comparison saves. */
  next: Map<number, PullRequestPosition>
}

/**
 * Keeps a pull request to read again at the next comparison, while the retries have room.
 *
 * @param retries - Pull requests to read again next time.
 * @param number - Pull request number.
 * @returns Whether it is kept.
 */
function keepForRetry(retries: Set<number>, number: number): boolean {
  if (!retries.has(number) && retries.size >= PULL_REQUEST_RETRIES_MAX) return false
  retries.add(number)
  return true
}

/**
 * Finds where the next read of the same second starts: the page holding the first item after the
 * last one reached, which the next read starts one page before, and that last item, which it
 * passes over the items up to. A listing without a known page size continues by page.
 *
 * @param list - The read, with its page size and the page after it, if known.
 * @param firstPage - Page the read started at.
 * @param skip - Items of the read it passed over.
 * @param written - Items written.
 * @param reached - Last item reached.
 * @param previous - Where the listing stood.
 * @returns The page and the item to continue after next time.
 */
function itemReached(
  list: GitHubActivityListResult,
  firstPage: number,
  skip: number,
  written: number,
  reached: GitHubActivityRead,
  previous: GitHubListingPosition,
): Pick<GitHubListingPosition, 'continuePage' | 'continueAfter'> {
  // Without a page size, the read cannot place the item: it continues at the page after the ones
  // read, or where it stood when time ran out first.
  if (list.pageSize === undefined) {
    const page = written < list.items.length - skip ? previous.continuePage : list.nextPage
    return page === undefined ? {} : { continuePage: page }
  }
  const next = (firstPage - 1) * list.pageSize + skip + written
  return { continuePage: Math.floor(next / list.pageSize) + 1, continueAfter: listingItemKey(reached) }
}

/**
 * Reads a bounded batch of stored issues, comments and unfinished check suites again, continuing
 * where the last comparison stopped, so an item deleted while its webhook was missed gets a
 * tombstone (the update listings never show a deleted item), and a check suite whose completion
 * was missed gets its result. Only an item GitHub answers as gone is replaced; one still there is
 * refreshed. Pull requests are passed over, as GitHub does not delete them, and so are check suites
 * that have finished. An item GitHub fails to answer is left as it is and the recheck moves on;
 * the next pass reads it again, and the failure is reported once the comparison is saved.
 *
 * @param dependencies - Store and gateway.
 * @param workspaceId - Workspace.
 * @param link - Current link.
 * @param reference - Repository.
 * @param writer - Writer of this run.
 * @param start - Where the last recheck stopped, if it did not finish a pass.
 * @param clock - Clock of this run, which times each read and ends the recheck when the run is out of time.
 * @returns Where the next recheck continues (`undefined` after a full pass), and the first read
 *   that failed, if any.
 */
async function recheckItems(
  dependencies: GitHubActivityDependencies,
  workspaceId: string,
  link: GitHubRepositoryLinkRecord,
  reference: GitHubRepositoryReference,
  writer: Writer,
  start: GitHubRecheckPosition | undefined,
  clock: RunClock,
): Promise<{ next: GitHubRecheckPosition | undefined, error?: unknown }> {
  let budget = RECHECK_MAX
  let error: unknown
  /**
   * Builds the result of a recheck that stops here.
   *
   * @param next - Where the next recheck continues.
   * @returns The result.
   */
  const stop = (next: GitHubRecheckPosition | undefined) => error === undefined ? { next } : { next, error }
  const types = RECHECK_TYPES.slice(start === undefined ? 0 : RECHECK_TYPES.indexOf(start.itemType))
  for (const itemType of types) {
    const from = start?.itemType === itemType ? start.itemId : undefined
    // Out of time before this type: the next recheck starts it, after what this one finished.
    if (clock.spent()) return stop(from === undefined ? { itemType } : { itemType, itemId: from })
    const page = await dependencies.store.listRepositoryActivity(workspaceId, link.repositoryId, {
      itemType,
      ...(from === undefined ? {} : { afterItemId: from }),
      limit: budget,
    })
    let checked = 0
    for (const stored of page.items) {
      if (clock.spent()) break
      checked += 1
      if (stored.kind !== 'record' || !needsRecheck(stored.record)) continue
      // Each read is timed when it starts, so a deletion it finds replaces a copy this same run
      // wrote from an earlier listing read.
      const syncedAt = clock.readTime()
      const record = stored.record
      try {
        const read = itemType === 'issue'
          ? await dependencies.gateway.readIssue(reference, Number(record.itemId), syncedAt)
          : itemType === 'check-suite'
            ? await dependencies.gateway.readCheckSuite(reference, record.itemId, syncedAt)
            : await dependencies.gateway.readComment(reference, itemType, record.itemId, syncedAt)
        await writer.apply(record, read, syncedAt)
      } catch (failure) {
        error ??= failure
      }
    }
    budget -= checked
    const last = page.items[checked - 1]
    const lastId = last === undefined ? from : last.kind === 'record' ? last.record.itemId : last.identity.itemId
    if (checked < page.items.length) {
      // Out of time: the next recheck continues after the last item read, or at the start of the
      // type when none of it was read.
      return stop(lastId === undefined ? { itemType } : { itemType, itemId: lastId })
    }
    // A run that used its budget continues after the last item it read, even at the end of a
    // type: the next run then finds nothing more of it and moves on.
    if ((page.truncated || budget <= 0) && lastId !== undefined) return stop({ itemType, itemId: lastId })
  }
  return stop(undefined)
}

/**
 * Reports whether a recheck reads a stored item again: an issue or comment, which can be deleted,
 * or a check suite GitHub can still change. A pull request is never deleted, and a finished check
 * suite changes only when it is rerequested, which its webhooks report.
 *
 * @param record - Stored copy.
 * @returns Whether to read it again.
 */
function needsRecheck(record: GitHubActivityRecord): boolean {
  if (record.kind === 'pull-request') return false
  if (record.itemType === 'check-suite') return record.state === undefined || UNFINISHED_CHECK_SUITE_STATES.has(record.state)
  return true
}

/**
 * Decides where a listing starts reading: a second before where a cut-off read stopped, where a
 * first read that wrote nothing would have started, an hour before the last complete read, or 90
 * days back the first time or after the link changed.
 *
 * @param position - Where the listing stood, if it was read before under the current link.
 * @param now - Run time.
 * @returns The `since` time of the listing.
 */
function listingStart(position: GitHubListingPosition | undefined, now: Date): string {
  if (position === undefined) return new Date(now.getTime() - INITIAL_COMPARISON_DAYS * 24 * 60 * 60 * 1000).toISOString()
  // `since` returns updates strictly after it, at whole seconds, so a cut-off read resumes one
  // second early: the items left at the last second it reached are read again rather than skipped.
  if (position.continueFrom !== undefined) return new Date(Date.parse(position.continueFrom) - CONTINUATION_TIE_MILLISECONDS).toISOString()
  if (position.startFrom !== undefined) return position.startFrom
  return new Date(Date.parse(position.readAt) - COMPARISON_OVERLAP_MILLISECONDS).toISOString()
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
  // A comparison that was cut off continues at the next hourly run; a listing GitHub refused waits
  // for the next daily comparison, as asking every hour would not make GitHub answer sooner.
  if (cursor.unfinished === true || COMPARISON_LISTINGS.some((listing) => cursor.listings?.[listing]?.continueFrom !== undefined)) return true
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
      if (await dependencies.store.purgeActivity(workspaceId, stored) === 'purged') removed += 1
    }
    // The cursor goes only while it is as listed: a copy written after the listing counts on it, so
    // the next reconcile lists the repository again.
    if (!page.truncated) await dependencies.store.deleteIngestCursor(workspaceId, cursor)
  }
  return removed
}

/**
 * Reads the documents of the default branch whose blob or branch changed, and removes the copies
 * of documents no longer matched by the link's patterns or no longer on the branch.
 *
 * @param dependencies - Store and gateway.
 * @param workspaceId - Workspace.
 * @param link - Current link.
 * @param reference - Repository.
 * @param writer - Writer of this run.
 * @param clock - Clock of this run.
 * @param failures - Failures of this run; the first document read that failed is added after the
 *   others and the removals are written, so the cursor still records the documents left.
 * @param after - Path of the last document the last comparison tried, whose successors are tried first.
 * @returns Whether documents were left unread or copies left to remove for lack of time, and the
 *   path of the last document tried, where the next comparison continues.
 */
async function compareDocuments(
  dependencies: GitHubActivityDependencies,
  workspaceId: string,
  link: GitHubRepositoryLinkRecord,
  reference: GitHubRepositoryReference,
  writer: Writer,
  clock: RunClock,
  failures: unknown[],
  after: string | undefined,
): Promise<DocumentComparison> {
  const kept = after === undefined ? { left: true } : { left: true, after }
  const branch = await dependencies.gateway.readDefaultBranch(reference)
  if (branch === null) return { left: false }
  const patterns = link.documentPaths ?? GITHUB_DEFAULT_DOCUMENT_PATHS
  const listedAt = clock.readTime()
  const listing = await dependencies.gateway.listFiles(reference, branch)
  const files = listing.files.filter((file) => isGitHubDocumentPath(file.path, patterns))
  const stored = new Map((await dependencies.store.listRepositoryDocumentVersions(workspaceId, link.repositoryId))
    .map((version) => [version.itemId, version]))
  // A copy whose path the patterns no longer match goes whatever the tree shows: the patterns
  // alone decide it.
  // Each removal stops once the run is out of time; the copies left are found again by the next
  // comparison, which the unfinished run makes due at the next hourly reconcile.
  // At least one copy goes whatever the time, so a comparison whose tree read took its time still
  // moves on.
  let unmatchedRemoved = 0
  for (const version of stored.values()) {
    if (version.tombstone || version.path === undefined || isGitHubDocumentPath(version.path, patterns)) continue
    if (unmatchedRemoved > 0 && clock.spent()) return kept
    await writer.apply(documentIdentity(link, version.path), null, clock.readTime())
    unmatchedRemoved += 1
  }
  // A copy of the same blob from the same branch, or a rejected blob's tombstone (whose content is
  // what made it rejected on any branch), need not be read again. A copy from a branch that is no
  // longer the default is read again, so its link names the current branch.
  const outdated = files.filter((file) => {
    const version = stored.get(documentIdentity(link, file.path).itemId)
    return !(version?.blobSha === file.blobSha && (version.tombstone || version.branch === branch))
  })
  // Reads go on after the last document the last comparison tried, and come round to the start
  // after the last path, so documents that keep failing, or keep timing out until the reads stop,
  // do not keep the ones after them unread. Failed reads do not count toward the read cap either.
  const sorted = [...outdated].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  const start = after === undefined ? 0 : Math.max(0, sorted.findIndex((file) => file.path > after))
  const changed = [...sorted.slice(start), ...sorted.slice(0, start)].slice(0, DOCUMENT_READ_ATTEMPTS_MAX)
  const reads = await readDocuments(dependencies, link, reference, branch, changed, listedAt, () => clock.canRead(), DOCUMENT_READS_MAX)
  // The default branch changed while the documents were read: what was read belongs to a branch
  // that is no longer the default, so none of it is written, and neither is any removal. The
  // next comparison, at the next hourly reconcile, reads them from the new branch.
  if (reads === null) return kept
  for (const document of reads.documents) await applyDocument(writer, document.target, document.result, document.syncedAt)
  // Documents past the read cap are left too, so the next hourly reconcile goes on with them.
  let left = reads.documents.length < outdated.length
  // A cut listing cannot prove that a file is gone. A failed read of another document does not
  // keep the copies of files the full tree shows gone: they are removed before it is reported.
  if (!listing.truncated) {
    const present = new Set(files.map((file) => file.path))
    // At least one copy goes whatever the time, as above.
    let goneRemoved = 0
    for (const version of stored.values()) {
      if (version.tombstone || version.path === undefined || present.has(version.path) || !isGitHubDocumentPath(version.path, patterns)) continue
      if (goneRemoved > 0 && clock.spent()) {
        left = true
        break
      }
      goneRemoved += 1
      // The tombstone carries the time of the tree read, so a push read after it still wins.
      await writer.apply(documentIdentity(link, version.path), null, listedAt)
    }
  }
  if (reads.error !== undefined) failures.push(reads.error)
  if (!left) return { left: false }
  const tried = changed[reads.tried - 1]
  return tried === undefined ? kept : { left: true, after: tried.path }
}

/** What a comparison of documents left for the next one. */
type DocumentComparison = {
  /** Whether documents were left unread or copies left to remove for lack of time. */
  left: boolean
  /** Path of the last document tried, after which the next comparison continues; absent to start at the first. */
  after?: string
}

/** Documents read from one branch, held until it is confirmed as the default. */
type DocumentReads = {
  /** The reads that succeeded. */
  documents: DocumentRead[]
  /** The first read that failed, reported once the others are written. */
  error?: unknown
  /** How many of the paths were tried, read or failed, from the first. */
  tried: number
}

/** A document read, held until the branch it was read from is confirmed as the default. */
type DocumentRead = {
  /** Document. */
  target: GitHubActivityItemIdentity
  /** Outcome of the read. */
  result: GitHubDocumentReadResult
  /** When the tree that listed the blob was read, which orders the copy against other jobs' copies. */
  syncedAt: string
}

/**
 * Reads documents of a branch, then reads the default branch again before any of them is written.
 * A read of a branch that stopped being the default in between would otherwise overwrite, with a
 * later read time, the copies another job read from the new default branch, which share their
 * paths.
 *
 * @param dependencies - Gateway.
 * @param link - Current link.
 * @param reference - Repository.
 * @param branch - Branch read as the default.
 * @param files - Files of the branch's tree to read, each from the blob the tree lists.
 * @param listedAt - When the tree was read. Each document is read from the blob the tree listed, so
 *   its copy is as of the tree read, not the blob read: a copy another job stored from a later tree
 *   read wins over it.
 * @param continueWhile - Whether to read the next document; a comparison stops once half its time
 * is gone, so what was read is left time to write.
 * @param readsMax - Most documents to read; failed reads do not count.
 * @returns The reads that succeeded, the first that failed, and how many paths were tried; or
 *   `null` when the branch is no longer the default.
 * @throws GitHubIntegrationError A retryable `GitHubRepositoryRenamed` when the repository's name
 *   no longer names the linked repository.
 */
async function readDocuments(
  dependencies: GitHubActivityDependencies,
  link: GitHubRepositoryLinkRecord,
  reference: GitHubRepositoryReference,
  branch: string,
  files: readonly GitHubRepositoryFile[],
  listedAt: string,
  continueWhile: () => boolean,
  readsMax: number,
): Promise<DocumentReads | null> {
  const documents: DocumentRead[] = []
  let error: unknown
  let tried = 0
  for (const file of files) {
    // The first file is tried whatever the time, so a comparison whose tree read took its reading
    // time still moves on by one document, and the next one continues after it.
    if (documents.length >= readsMax || (tried > 0 && !continueWhile())) break
    tried += 1
    const syncedAt = listedAt
    try {
      const result = await dependencies.gateway.readDocument(reference, branch, file.path, syncedAt, file.blobSha)
      documents.push({ target: documentIdentity(link, file.path), result, syncedAt })
    } catch (failure) {
      // The other documents are still read, so one that keeps failing does not hold back the ones
      // after it; the first failure is reported once they are written.
      if (error === undefined) error = failure
    }
  }
  if (await dependencies.gateway.readDefaultBranch(reference) !== branch) return null
  // The documents and the branch were read by the repository's name: the name is read again
  // through the ID before any of them is written, so a rename that gave the name to another
  // repository, with a branch of the same name, during the reads writes none of its documents.
  await confirmRepositoryName(dependencies, reference)
  return error === undefined ? { documents, tried } : { documents, error, tried }
}

/**
 * Stores a document read: its copy, or a tombstone that remembers a rejected blob so the same
 * blob is not read again. A file gone between the tree listing and the read remembers no blob,
 * so it is read again once it comes back.
 *
 * @param writer - Writer of this run.
 * @param target - Document that was read.
 * @param result - Outcome of the read.
 * @param syncedAt - When the read started.
 */
async function applyDocument(writer: Writer, target: GitHubActivityItemIdentity, result: GitHubDocumentReadResult, syncedAt: string): Promise<void> {
  if (result.kind === 'document') await writer.apply(target, result.read, syncedAt)
  else await writer.apply(target, null, syncedAt, result.kind === 'rejected' && result.blobSha !== undefined ? { blobSha: result.blobSha } : {})
}

/** Clock of one run: read times that only move forward, and the run's time budget. */
type RunClock = {
  /** When the run started. */
  startedAt: string
  /**
   * Returns the time a GitHub read starts, later than any this run returned before, so a later
   * read of the same item in the run wins over an earlier one.
   */
  readTime(): string
  /** Tells whether the run used its time budget and should save where it stands. */
  spent(): boolean
  /** Tells whether a listing may read another page: true until half the budget is used. */
  canRead(): boolean
}

/**
 * Creates the clock of one run. Without a clock (tests), read times step one millisecond from the
 * run's time and the budget never runs out.
 *
 * @param now - Run time.
 * @param clock - Current time, when the run has one.
 * @returns The run clock.
 */
function createRunClock(now: Date, clock: (() => Date) | undefined): RunClock {
  const startedAt = clock ? clock().getTime() : now.getTime()
  let last = startedAt - 1
  return {
    startedAt: new Date(startedAt).toISOString(),
    /**
     * Gives the time a read starts, later than every time given before in this run.
     *
     * @returns The read time as a UTC ISO string.
     */
    readTime() {
      last = Math.max(clock ? clock().getTime() : last + 1, last + 1)
      return new Date(last).toISOString()
    },
    /**
     * Reports whether the run's time budget is used up.
     *
     * @returns Whether the run should stop writing.
     */
    spent() {
      return clock !== undefined && clock().getTime() - startedAt >= GITHUB_COMPARISON_BUDGET_MILLISECONDS
    },
    /**
     * Reports whether less than half the run's time budget is used, so a new read leaves time to write.
     *
     * @returns Whether the run may start another read.
     */
    canRead() {
      return clock === undefined || clock().getTime() - startedAt < GITHUB_COMPARISON_BUDGET_MILLISECONDS / 2
    },
  }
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
   * @param syncedAt - When the read started, which a tombstone keeps.
   * @param options - Tombstone details.
   * @param options.blobSha - Blob of a document on the branch, kept on its tombstone when it cannot be ingested.
   */
  apply(target: GitHubActivityItemIdentity, read: GitHubActivityRead | null, syncedAt: string, options?: { blobSha?: string }): Promise<void>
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
 * Creates the writer of one run, which resolves `owner/repo#123` references against the current
 * names of the linked repositories: the run's own is known, and each other name a reference uses
 * is looked up once, through the installations of the links, and counts only when the repository
 * GitHub calls by that name now is a linked one.
 *
 * @param dependencies - Store, links and gateway.
 * @param workspaceId - Workspace.
 * @param link - Link the run was checked against.
 * @param reference - The run's repository with its current name.
 * @returns The writer.
 */
async function createWriter(
  dependencies: GitHubActivityDependencies,
  workspaceId: string,
  link: GitHubRepositoryLinkRecord,
  reference: GitHubRepositoryReference,
): Promise<Writer> {
  // Names are resolved only by what GitHub calls each repository now: a saved name may since belong
  // to another repository, so it never decides where a reference points.
  const repositoryIdsByName = new Map([[reference.repository.toLowerCase(), reference.repositoryId]])
  // Names looked up, found or not, and the linked repository IDs by installation, read once.
  const looked = new Set<string>()
  let linked: Map<string, Set<string>> | undefined
  let lookups = 0
  /**
   * Looks up the names a text uses for repositories other than the run's own, each once. Only the
   * names referenced are read, so the time spent does not grow with the Workspace's links.
   *
   * @param texts - Texts of the item about to be written.
   */
  const learnCurrentNames = async (texts: readonly string[]): Promise<void> => {
    const unknown = qualifiedGitHubRepositoryNames(texts).filter((name) => !repositoryIdsByName.has(name) && !looked.has(name))
    if (unknown.length === 0) return
    if (linked === undefined) {
      const byInstallation = new Map<string, Set<string>>()
      for (const entry of await dependencies.links.listRepositoryLinks(workspaceId)) {
        if (entry.repositoryId === reference.repositoryId) continue
        const ids = byInstallation.get(entry.installationId) ?? new Set<string>()
        ids.add(entry.repositoryId)
        byInstallation.set(entry.installationId, ids)
      }
      linked = byInstallation
    }
    for (const name of unknown) {
      // A run looks up a bounded number of names; a reference past them is kept unlinked.
      if (lookups >= REPOSITORY_NAME_LOOKUPS_MAX) return
      for (const [installationId, ids] of linked) {
        // The bound counts each request, so many installations cannot take a run past it.
        if (lookups >= REPOSITORY_NAME_LOOKUPS_MAX) return
        lookups += 1
        // A failed read fails the write so the job is retried, and the name is looked up again.
        const repositoryId = await dependencies.gateway.readRepositoryIdByName(installationId, name)
        if (repositoryId !== null && ids.has(repositoryId)) {
          repositoryIdsByName.set(name, repositoryId)
          break
        }
      }
      looked.add(name)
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
    /**
     * Stores a read item, or a tombstone when the read found nothing.
     *
     * @param target - Item that was read.
     * @param read - What GitHub returned, or `null` when it no longer shows the item.
     * @param syncedAt - When the read started, which a tombstone keeps.
     * @param options - Tombstone details.
     */
    async apply(target, read, syncedAt, options = {}) {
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
