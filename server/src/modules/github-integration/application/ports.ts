import type { GitHubActivityItemType, GitHubActivityRead, GitHubActivityRecord } from '../domain/activity'
import type { GitHubPullRequestSnapshot } from '../domain/pull-request-snapshot'
import type { GitHubPullRequestNotification } from '../domain/pull-request-notifications'
import type { GitHubSyncJob } from '../domain/sync-jobs'

/** GitHub App credentials of this deployment (ADR 0079). */
export type GitHubAppCredentials = {
  /** Numeric App ID, as a decimal string; the `iss` of the App JWT. */
  appId: string
  /** PEM private key that signs the App JWT. */
  privateKey: string
  /** Current webhook secret, then the previous one while a rotation is in progress. */
  webhookSecrets: string[]
}

/** Reads the App credentials. */
export interface GitHubAppCredentialSource {
  /**
   * Reads the current credentials.
   *
   * @returns The credentials, or `null` when this deployment has no GitHub App configured.
   * @throws GitHubIntegrationError `unavailable` when the credentials exist but cannot be read.
   */
  read(): Promise<GitHubAppCredentials | null>
}

/** Repository a GitHub read targets. */
export type GitHubRepositoryReference = {
  /** Installation whose token reads the repository. */
  installationId: string
  /** GitHub's numeric repository ID, as a decimal string. */
  repositoryId: string
  /** `owner/repo`. */
  repository: string
}

/** One repository an App installation can read. */
export type GitHubInstallationRepository = GitHubRepositoryReference & {
  /** Whether the repository is private. */
  private: boolean
}

/** Pull requests read by number. */
export type GitHubPullRequestReadResult = {
  /** Snapshots of the pull requests GitHub returned. */
  snapshots: GitHubPullRequestSnapshot[]
  /** Numbers GitHub does not show to the installation any more. */
  missing: number[]
}

/** Open pull requests of a repository. */
export type GitHubOpenPullRequestReadResult = {
  /** Snapshots, most recently updated first. */
  snapshots: GitHubPullRequestSnapshot[]
  /** Whether more open pull requests exist than one read returns. */
  incomplete: boolean
}

/** Reads GitHub through the App's installation tokens. */
export interface GitHubAppGateway {
  /**
   * Lists the repositories of every installation of the App.
   *
   * @returns The repositories, and whether the listing stopped at its bound.
   * @throws GitHubIntegrationError `not-configured` without an App, or `unavailable`.
   */
  listRepositories(): Promise<{ repositories: GitHubInstallationRepository[], incomplete: boolean }>
  /**
   * Reads the current name of a repository.
   *
   * @param reference - Installation and repository ID; the name is ignored.
   * @returns `owner/repo`, or `null` when the installation cannot read the repository any more.
   */
  readRepositoryName(reference: GitHubRepositoryReference): Promise<string | null>
  /**
   * Reads pull requests by number with one GraphQL request.
   *
   * @param reference - Repository.
   * @param numbers - At most 20 numbers.
   * @param syncedAt - Read time recorded on the snapshots.
   * @returns The snapshots and the numbers GitHub no longer shows.
   */
  readPullRequests(reference: GitHubRepositoryReference, numbers: readonly number[], syncedAt: string): Promise<GitHubPullRequestReadResult>
  /**
   * Reads the open pull requests whose head is a commit.
   *
   * @param reference - Repository.
   * @param sha - Commit SHA.
   * @param syncedAt - Read time recorded on the snapshots.
   * @returns The snapshots.
   */
  readCommitPullRequests(reference: GitHubRepositoryReference, sha: string, syncedAt: string): Promise<GitHubPullRequestSnapshot[]>
  /**
   * Reads the open pull requests of a repository, optionally only those targeting one branch.
   *
   * @param reference - Repository.
   * @param options - Base branch filter.
   * @param syncedAt - Read time recorded on the snapshots.
   * @returns The snapshots, and whether more exist.
   */
  readOpenPullRequests(
    reference: GitHubRepositoryReference,
    options: { baseRef?: string },
    syncedAt: string,
  ): Promise<GitHubOpenPullRequestReadResult>
}

/** Limits on sending one `repository_dispatch` event. */
export type GitHubRepositoryDispatchOptions = {
  /**
   * Latest time the POST may start, so the caller keeps time to record whether GitHub took the
   * event. Past it nothing is sent and a retryable `GitHubDispatchNotSent` error is thrown.
   */
  sendBefore?: Date
}

/** Sends `repository_dispatch` events through the App's installation tokens (ADR 0147). */
export interface GitHubRepositoryDispatcher {
  /**
   * Sends one `repository_dispatch` event, which starts the default branch workflows that listen
   * for its event type. The App needs the Contents write permission on the repository.
   *
   * @param reference - Repository, and the installation whose token sends the event. The event
   *   goes to the name read for this ID just before sending, never to the stored name; a rename
   *   between that read and the POST can make the POST fail.
   * @param eventType - `event_type` the workflow filters on.
   * @param clientPayload - At most 10 string properties. Anyone who can read the repository's
   *   Actions runs sees them, so they never carry a secret.
   * @param options - Latest time the POST may start.
   * @returns `owner/repo` the event went to: the name read for the repository ID.
   * @throws GitHubIntegrationError `not-configured` without an App; `unavailable` with code
   *   `GitHubDispatchRejected` and no retry when GitHub refuses the event (a missing permission or
   *   a repository ID the installation no longer reads), or retryable for a transient failure.
   */
  dispatchRepositoryEvent(
    reference: GitHubRepositoryReference,
    eventType: string,
    clientPayload: Readonly<Record<string, string>>,
    options?: GitHubRepositoryDispatchOptions,
  ): Promise<string>
  /**
   * Reads the current name of a repository by its ID, without sending anything.
   *
   * @param reference - Installation and repository ID.
   * @returns `owner/repo`, or `null` when the installation cannot read the repository.
   */
  readRepositoryName(reference: GitHubRepositoryReference): Promise<string | null>
}

/** Claims of a GitHub Actions OIDC token whose signature and validity were verified. */
export type GitHubActionsTokenClaims = {
  /** GitHub's numeric ID of the repository the workflow runs in (`repository_id`). */
  repositoryId: string
  /** `owner/repo` the workflow runs in (`repository`). */
  repository: string
  /** Event that started the workflow run (`event_name`). */
  eventName: string
  /** Workflow run ID (`run_id`). */
  runId: string
  /** GitHub login that started the workflow run (`actor`). */
  actor: string
}

/**
 * Result of verifying a GitHub Actions OIDC token: the claims, or why it was refused. The reason is
 * for the server log only.
 */
export type GitHubActionsTokenVerification =
  | {
      /** The token is valid. */
      valid: true
      /** Verified claims. */
      claims: GitHubActionsTokenClaims
    }
  | {
      /** The token is not valid. */
      valid: false
      /** Which check refused it. */
      reason: 'malformed' | 'algorithm' | 'unknown-key' | 'signature' | 'issuer' | 'audience' | 'expired' | 'not-yet-valid' | 'claims'
    }

/** Verifies the OIDC tokens GitHub Actions issues to workflow runs (ADR 0147). */
export interface GitHubActionsTokenVerifier {
  /**
   * Verifies a token's RS256 signature with GitHub's published keys, its issuer, audience, and
   * validity period, and reads the claims that identify the workflow run.
   *
   * @param token - Compact JWT from the workflow.
   * @param audience - Audience the workflow must have requested: this deployment's origin.
   * @returns The claims, or why the token is refused.
   * @throws GitHubIntegrationError `unavailable` when GitHub's signing keys cannot be read.
   */
  verify(token: string, audience: string): Promise<GitHubActionsTokenVerification>
}

/** Link of a repository to the Team its pull requests belong to. */
export type GitHubRepositoryLinkRecord = GitHubInstallationRepository & {
  /** Linked Team. */
  teamId: string
  /** Project of the Team whose viewers read the ingested activity; absent for every Team viewer. */
  projectId?: string
  /** Document path patterns ingested from the default branch; absent for the defaults. */
  documentPaths?: string[]
  /** Revision, starting at 1. */
  revision: number
  /** When the link last changed. */
  linkedAt: string
}

/** Input of {@link GitHubIntegrationStore.saveRepositoryLink}. */
export type SaveRepositoryLinkInput<AuditContext> = {
  /** Workspace partition. */
  workspaceId: string
  /** Link to store. */
  record: GitHubRepositoryLinkRecord
  /** Revision of the link being replaced; absent for a new link. */
  expectedRevision?: number
  /** Audit context written in the same transaction. */
  auditContext?: AuditContext
}

/** Input of {@link GitHubIntegrationStore.deleteRepositoryLink}. */
export type DeleteRepositoryLinkInput<AuditContext> = {
  /** Workspace partition. */
  workspaceId: string
  /** Link to delete. */
  record: GitHubRepositoryLinkRecord
  /** Audit context written in the same transaction. */
  auditContext?: AuditContext
  /** Request time. */
  now: string
}

/** Input of {@link GitHubIntegrationStore.saveMemberLogin}. */
export type SaveMemberLoginInput<AuditContext> = {
  /** Workspace partition. */
  workspaceId: string
  /** Member key. */
  memberKey: string
  /** New login. */
  login: string
  /** Login being replaced, if any. */
  previousLogin?: string
  /** Audit context written in the same transaction. */
  auditContext?: AuditContext
  /** Request time. */
  now: string
}

/** Input of {@link GitHubIntegrationStore.deleteMemberLogin}. */
export type DeleteMemberLoginInput<AuditContext> = {
  /** Workspace partition. */
  workspaceId: string
  /** Member key. */
  memberKey: string
  /** Login to delete. */
  login: string
  /** Audit context written in the same transaction. */
  auditContext?: AuditContext
  /** Request time. */
  now: string
}

/** Stored snapshots of a Workspace. */
export type GitHubPullRequestSnapshotPage = {
  /** Snapshots. */
  snapshots: GitHubPullRequestSnapshot[]
  /** Whether more exist than one read returns. */
  incomplete: boolean
}


/** Which stored pull request snapshot a delete may remove. */
export type GitHubPullRequestSnapshotDeleteFence =
  /** Only the snapshot read at this time; a cleanup of a snapshot it observed. */
  | { syncedAt: string }
  /** Only a snapshot read before this time; GitHub reported the pull request gone at it. */
  | { readAt: string }
/** Persistence of repository links, member logins, and pull request snapshots. */
export interface GitHubIntegrationStore<AuditContext = unknown> {
  /**
   * Lists the repository links of a Workspace.
   *
   * @param workspaceId - Workspace.
   * @returns The links.
   */
  listRepositoryLinks(workspaceId: string): Promise<GitHubRepositoryLinkRecord[]>
  /**
   * Reads one repository link.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository ID.
   * @returns The link, or `null`.
   */
  getRepositoryLink(workspaceId: string, repositoryId: string): Promise<GitHubRepositoryLinkRecord | null>
  /**
   * Reads the last revision a repository's link reached, kept after the link is removed, so a link
   * made again continues the revisions and a stale request from the old link cannot change it.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository ID.
   * @returns The last revision, or `0` when the repository was never linked.
   */
  getLastRepositoryLinkRevision(workspaceId: string, repositoryId: string): Promise<number>
  /**
   * Creates or replaces a link when the expected revision is still current.
   *
   * @param input - Link, expected revision, and audit context.
   * @throws GitHubIntegrationError `conflict` when another change came first.
   */
  saveRepositoryLink(input: SaveRepositoryLinkInput<AuditContext>): Promise<void>
  /**
   * Deletes a link when its revision is still current.
   *
   * @param input - Link and audit context.
   * @throws GitHubIntegrationError `conflict` when another change came first.
   */
  deleteRepositoryLink(input: DeleteRepositoryLinkInput<AuditContext>): Promise<void>
  /**
   * Reads a member's GitHub login.
   *
   * @param workspaceId - Workspace.
   * @param memberKey - Member key.
   * @returns The login, or `null`.
   */
  getMemberLogin(workspaceId: string, memberKey: string): Promise<string | null>
  /**
   * Finds the member who registered a login.
   *
   * @param workspaceId - Workspace.
   * @param login - GitHub login, in any case.
   * @returns The member key, or `null`.
   */
  findMemberByLogin(workspaceId: string, login: string): Promise<string | null>
  /**
   * Registers a member's login, which no other member may hold.
   *
   * @param input - Member, login, previous login, and audit context.
   * @throws GitHubIntegrationError `conflict` when another member holds the login or a concurrent
   * change came first.
   */
  saveMemberLogin(input: SaveMemberLoginInput<AuditContext>): Promise<void>
  /**
   * Removes a member's login.
   *
   * @param input - Member, login, and audit context.
   * @throws GitHubIntegrationError `conflict` when the login changed first.
   */
  deleteMemberLogin(input: DeleteMemberLoginInput<AuditContext>): Promise<void>
  /**
   * Lists the snapshots of a Workspace.
   *
   * @param workspaceId - Workspace.
   * @param options - Whether to read past the usual bound, for maintenance.
   * @param options.exhaustive - Whether every snapshot is read; the result is then never incomplete.
   * @returns The snapshots, and whether the read stopped at its bound.
   */
  listPullRequestSnapshots(workspaceId: string, options?: { exhaustive?: boolean }): Promise<GitHubPullRequestSnapshotPage>
  /**
   * Reads one snapshot with a consistent read.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository ID.
   * @param number - Pull request number.
   * @returns The snapshot, or `null` when none is stored or the stored row cannot be read.
   */
  getPullRequestSnapshot(workspaceId: string, repositoryId: string, number: number): Promise<GitHubPullRequestSnapshot | null>
  /**
   * Writes a snapshot unless a snapshot read later is already stored.
   *
   * @param workspaceId - Workspace.
   * @param snapshot - Snapshot.
   * @returns `written`, or `stale` when a later read is already stored.
   */
  putPullRequestSnapshot(workspaceId: string, snapshot: GitHubPullRequestSnapshot): Promise<'written' | 'stale'>
  /**
   * Deletes a snapshot.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository ID.
   * @param number - Pull request number.
   * @param fence - Which stored snapshot may be deleted, so a newer snapshot a concurrent sync
   *   wrote is kept: `syncedAt` deletes only the snapshot read at that time, and `readAt` deletes
   *   only a snapshot read before the GitHub read that found the pull request gone.
   * @returns `deleted`, or `stale` when a newer snapshot was kept.
   */
  deletePullRequestSnapshot(
    workspaceId: string,
    repositoryId: string,
    number: number,
    fence: GitHubPullRequestSnapshotDeleteFence,
  ): Promise<'deleted' | 'stale'>
}

/** Queue of sync jobs. */
export interface GitHubSyncQueue {
  /**
   * Sends a job.
   *
   * @param job - Job.
   * @param delaySeconds - Seconds before the worker may receive it, at most 900.
   */
  send(job: GitHubSyncJob, delaySeconds?: number): Promise<void>
}

/** One Inbox notification to deliver, resolved to a member. */
export type GitHubPullRequestNotificationDelivery = GitHubPullRequestNotification & {
  /** Workspace. */
  workspaceId: string
  /** Member key of the recipient. */
  memberKey: string
  /** Team the repository is linked to; the recipient must still read it when it is delivered. */
  teamId: string
  /** Pull request the notification is about. */
  pullRequest: GitHubPullRequestSnapshot
}

/** Writes Inbox notifications of pull request changes (#775). */
export interface GitHubPullRequestNotificationSink {
  /**
   * Writes one notification; writing the same key again does nothing.
   *
   * @param delivery - Notification and its recipient.
   */
  publish(delivery: GitHubPullRequestNotificationDelivery): Promise<void>
}

/** Kind of comment read by ID. */
export type GitHubCommentType = 'comment' | 'review-comment'

/** Items listed by update time. */
export type GitHubActivityListResult = {
  /** Items, least recently updated first. */
  items: GitHubActivityRead[]
  /** Whether more were updated than one listing returns; the ones left out are the most recent. */
  incomplete: boolean
  /** Page a listing that continues this one starts at, when it was cut off. */
  nextPage?: number
  /**
   * Entries per page of the listing, every page before the last one being full, so the item at
   * index `i` came from page `firstPage + floor(i / pageSize)`. Absent when the pages are unknown.
   */
  pageSize?: number
}

/** File of the default branch that may be a document. */
export type GitHubRepositoryFile = {
  /** Path relative to the repository root. */
  path: string
  /** Git blob SHA. */
  blobSha: string
}

/** What a lookup of paths in a branch's tree found. */
export type GitHubFileLookup = {
  /** The paths that are regular files, with their blobs. */
  files: GitHubRepositoryFile[]
  /** The paths the tree could not answer for; whether they are files is unknown. */
  unconfirmed: string[]
}

/** What a comparison read of one pull request's reviews and check suites. */
export type GitHubPullRequestActivityRead = {
  /** The reviews, then the check suites read. */
  items: GitHubActivityRead[]
  /** Why the check suites could not be read after the reviews, if they could not. */
  failure?: unknown
  /** Head commit the check suites were listed for; absent when the pull request was not found. */
  head?: string
}

/** Reads the GitHub items ingested as read-only copies (ADR 0112). */
export interface GitHubActivityGateway {
  /**
   * Reads the current name of a repository.
   *
   * @param reference - Installation and repository ID; the name is ignored.
   * @returns `owner/repo`, or `null` when the installation cannot read the repository any more.
   */
  readRepositoryName(reference: GitHubRepositoryReference): Promise<string | null>
  /**
   * Reads which repository is called `owner/repo` now, through one installation.
   *
   * @param installationId - Installation to read through.
   * @param repository - `owner/repo`, in any case.
   * @returns The repository ID, or `null` when no repository the installation can read has that
   *   name now (a renamed repository's old name included).
   */
  readRepositoryIdByName(installationId: string, repository: string): Promise<string | null>
  /**
   * Reads the default branch of a repository.
   *
   * @param reference - Repository.
   * @returns The branch, or `null` when the installation cannot read the repository.
   */
  readDefaultBranch(reference: GitHubRepositoryReference): Promise<string | null>
  /**
   * Reads an issue or pull request by number.
   *
   * @param reference - Repository.
   * @param number - Number.
   * @param syncedAt - Read time.
   * @param options - What the delivery said the number is.
   * @param options.pullRequest - Whether the number is known to be a pull request, which is then
   *   read with the Pull requests permission alone.
   * @returns The item, or `null` when GitHub no longer shows it here.
   */
  readIssue(
    reference: GitHubRepositoryReference,
    number: number,
    syncedAt: string,
    options?: { pullRequest?: boolean },
  ): Promise<GitHubActivityRead | null>
  /**
   * Reads an issue comment or a pull request review comment by ID.
   *
   * @param reference - Repository.
   * @param commentType - Which kind of comment.
   * @param commentId - Comment ID.
   * @param syncedAt - Read time.
   * @returns The item, or `null` when GitHub no longer shows it.
   */
  readComment(reference: GitHubRepositoryReference, commentType: GitHubCommentType, commentId: string, syncedAt: string): Promise<GitHubActivityRead | null>
  /**
   * Reads a pull request review by ID.
   *
   * @param reference - Repository.
   * @param number - Pull request number.
   * @param reviewId - Review ID.
   * @param syncedAt - Read time.
   * @returns The item, or `null` when GitHub no longer shows it.
   */
  readReview(reference: GitHubRepositoryReference, number: number, reviewId: string, syncedAt: string): Promise<GitHubActivityRead | null>
  /**
   * Reads a check suite by ID.
   *
   * @param reference - Repository.
   * @param checkSuiteId - Check suite ID.
   * @param syncedAt - Read time.
   * @returns The item, or `null` when GitHub no longer shows it.
   */
  readCheckSuite(reference: GitHubRepositoryReference, checkSuiteId: string, syncedAt: string): Promise<GitHubActivityRead | null>
  /**
   * Reads the reviews of a pull request and the check suites of its head commit, which no update
   * listing shows, so a comparison can store the ones whose webhook was missed.
   *
   * @param reference - Repository.
   * @param number - Pull request number.
   * @param syncedAt - Read time.
   * @returns The reviews and check suites read, none when GitHub no longer shows the pull request,
   *   and the failure of the check suite read, which leaves the reviews to be stored.
   */
  listPullRequestActivity(reference: GitHubRepositoryReference, number: number, syncedAt: string): Promise<GitHubPullRequestActivityRead>
  /**
   * Reads commits by SHA with one request.
   *
   * @param reference - Repository.
   * @param branch - Branch the commits were pushed to.
   * @param shas - At most 20 SHAs.
   * @param syncedAt - Read time.
   * @returns The commits GitHub returned.
   */
  readCommits(reference: GitHubRepositoryReference, branch: string, shas: readonly string[], syncedAt: string): Promise<GitHubActivityRead[]>
  /**
   * Reads a document file of a branch.
   *
   * @param reference - Repository.
   * @param branch - Branch the tree was read from, which the document's link names.
   * @param path - File path.
   * @param syncedAt - Read time.
   * @param blobSha - Blob SHA the branch's tree lists at the path; the blob is read, not the path,
   *   so the content is the one the tree showed.
   * @returns The document, or whether the blob is gone or was read and rejected.
   */
  readDocument(reference: GitHubRepositoryReference, branch: string, path: string, syncedAt: string, blobSha: string): Promise<GitHubDocumentReadResult>
  /**
   * Lists the files of a branch.
   *
   * @param reference - Repository.
   * @param branch - Branch.
   * @returns Blob files, and whether GitHub cut the listing.
   */
  listFiles(reference: GitHubRepositoryReference, branch: string): Promise<{ files: GitHubRepositoryFile[], truncated: boolean }>
  /**
   * Looks up paths in one tree of a branch, reading only the directories on their way, so a
   * repository whose whole tree GitHub cuts still answers for them.
   *
   * @param reference - Repository.
   * @param branch - Branch.
   * @param paths - Paths to look up.
   * @returns The paths that are regular files, with their blobs; and the paths the tree could not
   *   answer for (a cut or too large directory, or a branch gone). The other paths are known to be
   *   no regular file of the tree.
   */
  findFiles(reference: GitHubRepositoryReference, branch: string, paths: readonly string[]): Promise<GitHubFileLookup>
  /**
   * Lists the issues and pull requests updated since a time.
   *
   * @param reference - Repository.
   * @param since - Lower bound of the update time.
   * @param syncedAt - Read time.
   * @param firstPage - Page to start at; a later page continues a listing that was cut off.
   * @param options - Listing limits.
   * @param options.continueWhile - Asked before each page after the first; `false` ends the listing
   *   there as cut off, so a caller short of time is not handed more pages than it can write.
   * @returns The items.
   */
  listUpdatedIssues(
    reference: GitHubRepositoryReference,
    since: string,
    syncedAt: string,
    firstPage?: number,
    options?: GitHubListingOptions,
  ): Promise<GitHubActivityListResult>
  /**
   * Lists the comments of one kind updated since a time.
   *
   * @param reference - Repository.
   * @param commentType - Which kind of comment.
   * @param since - Lower bound of the update time.
   * @param syncedAt - Read time.
   * @param firstPage - Page to start at; a later page continues a listing that was cut off.
   * @param options - Listing limits, as for {@link GitHubActivityGateway.listUpdatedIssues}.
   * @returns The items.
   */
  listUpdatedComments(
    reference: GitHubRepositoryReference,
    commentType: GitHubCommentType,
    since: string,
    syncedAt: string,
    firstPage?: number,
    options?: GitHubListingOptions,
  ): Promise<GitHubActivityListResult>
}

/** Limits of one update listing. */
export type GitHubListingOptions = {
  /**
   * Asked before each page after the first; `false` ends the listing there as cut off, with the
   * page it stopped at as the one that continues it.
   */
  continueWhile?: () => boolean
}

/** Identity of one stored item. */
export type GitHubActivityItemIdentity = {
  /** Repository ID. */
  repositoryId: string
  /** Stored type. */
  itemType: GitHubActivityItemType
  /** ID within the type. */
  itemId: string
}

/** Stored state of one item: its copy, or the tombstone of a deleted one. */
export type GitHubStoredActivity =
  | {
    /** The item is stored as a copy. */
    kind: 'record'
    /** The copy, whose `syncedAt` orders it against other reads of the item. */
    record: GitHubActivityRecord
  }
  | {
    /** The item was found gone, or is a document that could not be ingested. */
    kind: 'tombstone'
    /** Which item the tombstone stands for. */
    identity: GitHubActivityItemIdentity
    /**
     * When the read that found the item gone or rejected started; a later write replaces the
     * tombstone only with a read that started after it.
     */
    syncedAt: string
    /** Blob of a repository document that could not be ingested, so an unchanged file is not read again. */
    blobSha?: string
  }

/** Outcome of reading one repository document. */
export type GitHubDocumentReadResult =
  | {
    /** A text file within the size bound. */
    kind: 'document'
    /** The document as read. */
    read: GitHubActivityRead
  }
  | {
    /** GitHub no longer has the blob the tree listed. */
    kind: 'gone'
  }
  | {
    /** The blob was read, or found too large to read, and is too large or not text. */
    kind: 'rejected'
    /**
     * Blob that was read, kept on the tombstone so the same blob is not read again. Absent when
     * GitHub's answer named no blob (a directory or a submodule at the path), which is then read
     * again by the next comparison.
     */
    blobSha?: string
  }

/** Version of one stored repository document, as the daily comparison needs it. */
export type GitHubStoredDocumentVersion = {
  /** Item ID of the document. */
  itemId: string
  /** Path of a stored copy; absent for a tombstone. */
  path?: string
  /** Blob SHA the copy or the tombstone was made from. */
  blobSha?: string
  /** Branch a copy was read from; a copy of another branch is read again even when the blob matches. */
  branch?: string
  /** Whether the row is a tombstone rather than a copy. */
  tombstone: boolean
}

/** A stored document copy without its text. */
export type GitHubStoredDocumentSummary = {
  /** Item ID of the document. */
  itemId: string
  /** `owner/repo` when the document was read. */
  repository: string
  /** File path. */
  path: string
  /** Title: the first heading or the file name. */
  title: string
  /** Link to the file. */
  url: string
  /** Author login, when known. */
  authorLogin?: string
  /** When GitHub last changed the file. */
  updatedAt: string
}

/** Names of the listings a comparison reads. */
export type GitHubComparisonListing = 'issue' | 'comment' | 'review-comment'

/** Where one listing of the daily comparison stands. */
export type GitHubListingPosition = {
  /**
   * When the last read of the listing started; the next one reads changes from an hour before it,
   * unless `continueFrom` or `startFrom` says where to start.
   */
  readAt: string
  /**
   * Update time a cut-off read of the listing reached. The next read starts one second before it,
   * without the hour of overlap, so it moves past a page that fits in that hour and still reads the
   * items updated in the same second. Absent when the last read was complete.
   */
  continueFrom?: string
  /**
   * Page the next read starts at, when a cut-off read could not move past the second it stopped
   * in (more updates in that second than one read returns). Absent otherwise, which is page 1.
   */
  continuePage?: number
  /**
   * Stored identity (`<type>#<id>`) of the last item written by a read that could not move past
   * its second. The next read starts at `continuePage` itself and passes over the items up to this
   * one; when the item is no longer there (it was edited or removed), it passes over nothing.
   * Absent with a bare `continuePage`, which the next read starts one page before.
   */
  continueAfter?: string
  /**
   * Start of the window of a listing whose first read failed or ran out of time before writing
   * anything. The next read starts here rather than 90 days before its own run, so no day of the
   * first window is dropped. Absent once a read of the listing completes or moves on.
   */
  startFrom?: string
}

/** Where the recheck of stored issues, comments and unfinished check suites continues. */
export type GitHubRecheckPosition = {
  /** Stored type the recheck continues in. */
  itemType: 'issue' | 'comment' | 'review-comment' | 'check-suite'
  /** Last item ID of that type it checked; absent when it continues at the start of the type. */
  itemId?: string
}

/**
 * Most reviews, and most check suites, a comparison reads for one pull request: the gateway reads
 * up to this many of each, so a saved position past both together cannot have been written.
 */
export const GITHUB_PULL_REQUEST_ACTIVITY_KIND_MAX = 300

/** Where writing the reviews and check suites of one pull request continues. */
export type GitHubPullRequestResume = {
  /** Pull request number. */
  number: number
  /** How many of its listed reviews and check suites, in the order GitHub lists them, were written. */
  from: number
  /** Head commit the check suites were listed for; a new head lists other suites, read from the start. */
  head: string
}

/** Where the daily comparison of one repository stands. */
export type GitHubIngestCursor = {
  /** Repository ID. */
  repositoryId: string
  /** When the last comparison started; the next one is due a day later. Absent before the first. */
  reconciledAt?: string
  /** Link revision the last comparison read; a changed link is compared from the start again. */
  linkRevision?: number
  /**
   * Where each listing stands. Each keeps its own position, so a listing that was cut off resumes
   * without the others skipping pages, and one that failed is read again from where it stood.
   * A listing without a position reads the last 90 days.
   */
  listings?: Partial<Record<GitHubComparisonListing, GitHubListingPosition>>
  /** Where the recheck of stored items continues. Absent before the first recheck and after a full pass. */
  recheckAfter?: GitHubRecheckPosition
  /**
   * Pull requests whose reviews or check suites a comparison could not read, which the next
   * comparison reads again first. At most 50; absent when none failed.
   */
  pullRequestRetries?: number[]
  /**
   * Where the reviews and check suites of pull requests in `pullRequestRetries` continue, when a
   * comparison stopped partway through writing them, so the next one does not write the same
   * first items again. At most one per pull request; absent when none stopped partway.
   */
  pullRequestResume?: GitHubPullRequestResume[]
  /**
   * Path of the last document the last comparison tried to read, when documents were left unread.
   * The next comparison tries the documents after it first, so documents that keep failing at
   * the head of the tree do not keep the ones after them unread. Absent when none were left.
   */
  documentsAfter?: string
  /**
   * Count of the comparisons that saved this cursor. A comparison saves only while the count is
   * what it read, so an older comparison that ends later does not overwrite a newer one's progress.
   * Set by the store; ignored when saved.
   */
  progress?: number
  /**
   * Whether the last comparison ran out of time before it finished, so the next hourly reconcile
   * continues it rather than waiting a day. Absent after a comparison that finished.
   */
  unfinished?: boolean
  /**
   * Count of the writes that touched the cursor or its repository's copies. A purge removes the
   * cursor only while the count is what it listed, so copies written in between are found again.
   */
  marks?: number
  /**
   * Generation of the cursor row, new each time the row is made, so a purge that listed an earlier
   * row never removes one made after it even when their counts match.
   */
  generation?: string
}

/** Persistence of the ingested copies and their indexes (ADR 0112). */
export interface GitHubActivityStore {
  /**
   * Reads one item with a consistent read.
   *
   * @param workspaceId - Workspace.
   * @param identity - Item.
   * @returns The copy or tombstone, or `null`.
   */
  getActivity(workspaceId: string, identity: GitHubActivityItemIdentity): Promise<GitHubStoredActivity | null>
  /**
   * Writes a copy and its index rows unless a later read is stored, while the repository is still
   * linked at the given revision.
   *
   * @param workspaceId - Workspace.
   * @param record - Copy.
   * @param linkRevision - Revision of the link the job read.
   * @returns `written`, or `stale` when a later read is stored or the link changed.
   */
  putActivity(workspaceId: string, record: GitHubActivityRecord, linkRevision: number): Promise<'written' | 'stale'>
  /**
   * Replaces an item with a tombstone, removing its index rows, unless a later read is stored or
   * the repository's link no longer has the revision the job read.
   *
   * @param workspaceId - Workspace.
   * @param identity - Item.
   * @param syncedAt - Read time that found the item gone.
   * @param linkRevision - Revision of the link the job read.
   * @param options - Tombstone details.
   * @param options.blobSha - Blob of a document present on the branch that could not be ingested.
   * @returns `deleted`, or `stale` when a later read or a tombstone of the same time is stored, or
   *   the link changed. A copy read in the same millisecond gives way, as GitHub never shows a
   *   deleted item again.
   */
  deleteActivity(
    workspaceId: string,
    identity: GitHubActivityItemIdentity,
    syncedAt: string,
    linkRevision: number,
    options?: { blobSha?: string },
  ): Promise<'deleted' | 'stale'>
  /**
   * Lists every stored document of a repository, copies and tombstones, with only what the
   * comparison needs.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository.
   * @returns The versions.
   */
  listRepositoryDocumentVersions(workspaceId: string, repositoryId: string): Promise<GitHubStoredDocumentVersion[]>
  /**
   * Lists the stored document copies of a repository without their text, for the decision
   * candidates of its Project (ADR 0133). Tombstones are left out.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository.
   * @returns The summaries.
   */
  listRepositoryDocumentSummaries(workspaceId: string, repositoryId: string): Promise<GitHubStoredDocumentSummary[]>
  /**
   * Lists the items that mention a Work Item key, most recently updated first.
   *
   * @param workspaceId - Workspace.
   * @param workItemKey - Canonical key.
   * @param limit - Most index rows read.
   * @returns Item identities, and whether more exist.
   */
  listActivityByKey(workspaceId: string, workItemKey: string, limit: number): Promise<{ items: GitHubActivityItemIdentity[], truncated: boolean }>
  /**
   * Lists the items that refer to an issue or pull request, most recently updated first.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository of the issue.
   * @param number - Issue or pull request number.
   * @param limit - Most index rows read.
   * @returns Item identities, and whether more exist.
   */
  listActivityByReference(workspaceId: string, repositoryId: string, number: number, limit: number): Promise<{ items: GitHubActivityItemIdentity[], truncated: boolean }>
  /**
   * Reads stored copies; tombstones and missing items are left out.
   *
   * @param workspaceId - Workspace.
   * @param identities - Items, at most 100.
   * @returns The copies.
   */
  getActivities(workspaceId: string, identities: readonly GitHubActivityItemIdentity[]): Promise<GitHubActivityRecord[]>
  /**
   * Lists stored items of a repository, optionally of one type.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository.
   * @param options - Type filter, where to start, and the most items read.
   * @param options.itemType - Only this type.
   * @param options.afterItemId - With `itemType`, start after this item ID, as a previous page ended.
   * @param options.limit - Most items read.
   * @returns The copies and tombstones in item order, and whether more exist.
   */
  listRepositoryActivity(
    workspaceId: string,
    repositoryId: string,
    options: { itemType?: GitHubActivityItemType, afterItemId?: string, limit: number },
  ): Promise<{ items: GitHubStoredActivity[], truncated: boolean }>
  /**
   * Removes an item and its index rows without leaving a tombstone, for a repository that is no
   * longer linked; does nothing once the repository is linked again.
   *
   * @param workspaceId - Workspace.
   * @param stored - Item as listed.
   * @returns `purged`, or `skipped` when the item changed or the repository was linked again.
   */
  purgeActivity(workspaceId: string, stored: GitHubStoredActivity): Promise<'purged' | 'skipped'>
  /**
   * Lists the comparison cursors of a Workspace: one per repository with ingested items.
   *
   * @param workspaceId - Workspace.
   * @returns The cursors.
   */
  listIngestCursors(workspaceId: string): Promise<GitHubIngestCursor[]>
  /**
   * Saves a comparison cursor while the tenant still takes writes, the repository's link still
   * has the cursor's `linkRevision`, and no other comparison saved or recreated the cursor since
   * this one read it.
   *
   * @param workspaceId - Workspace.
   * @param cursor - Cursor.
   * @param expected - Cursor the comparison started from, whose `progress` and `generation` must
   *   still hold; absent when it started without one.
   * @returns `written`; `stale` when the tenant began closing or the link changed; or `conflict`
   *   when another comparison saved or recreated the cursor first. Nothing is saved unless
   *   `written`.
   */
  putIngestCursor(workspaceId: string, cursor: GitHubIngestCursor, expected?: GitHubIngestCursor): Promise<'written' | 'stale' | 'conflict'>
  /**
   * Removes the comparison cursor of a repository that is still not linked; does nothing once
   * the repository is linked again or anything touched the cursor since it was listed.
   *
   * @param workspaceId - Workspace.
   * @param cursor - Cursor as listed.
   */
  deleteIngestCursor(workspaceId: string, cursor: GitHubIngestCursor): Promise<void>
}
