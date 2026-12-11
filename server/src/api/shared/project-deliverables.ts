import {
  PROJECT_DELIVERABLE_DOCUMENT_LIMIT,
  PROJECT_DELIVERABLE_DOCUMENT_PAGE_LIMIT,
  PROJECT_DELIVERABLE_PAGE_DEFAULT_LIMIT,
  PROJECT_DELIVERABLE_PAGE_MAX_LIMIT,
  PROJECT_DELIVERABLE_PINNED_VERSION_LIMIT,
  PROJECT_DELIVERABLE_PULL_REQUEST_LIMIT,
  type AgentRunArtifactStatus,
  type ApprovalRequest,
  type DocumentNode,
  type DocumentVersion,
  type ProjectDeliverable,
  type ProjectDeliverableApprovalFilter,
  type ProjectDeliverableApprovalState,
  type ProjectDeliverableKind,
  type ProjectDeliverableKindFilter,
  type ProjectDeliverableOwner,
  type ProjectDeliverablePage,
  type ProjectDocumentVersionDeliverable,
  type ProjectFileDeliverable,
  type ProjectPullRequestDeliverable,
} from '@mukuroji/contracts'
import {
  createUnverifiedArtifactStatus,
  isArtifactRepositoryAllowed,
  readPullRequestArtifactReference,
  type PullRequestArtifactReference,
} from '../../modules/agent-runs'
import {
  DocumentError,
  type DocumentAccessContext,
  type PinnedDocumentVersionsResponse,
} from '../../modules/documents'
import { toDocumentAccessContext } from '../../modules/documents/adapter-in/http/document-api'
import {
  FileProofingError,
  type FileDeliverableSummary,
  type FileProofingActor,
} from '../../modules/files/file-proofing'
import { isTeamIssueNotFoundError, type TeamIssueResponseItem } from '../../modules/work-items'
import { mapInOrderWithConcurrency } from './agent-run-access'
import { readAuthorizedAnalyticsPlanningGroups } from './analytics-milestones'
import { workItemDependencies } from './app-dependencies'
import {
  canManageTeamIssueCollaboration,
  loadProjectFileProofingContext,
} from './collaboration-access'
import { resolveEnterpriseDocumentScopeAccess } from './document-access'
import { toDocumentApiPrincipal } from './document-principal'
import {
  canAccessAssignedProject,
  hasEnterprisePermissionAtResource,
  type WorkspacePrincipal,
} from './project-access'
import { readScopedWorkItemPage } from './scoped-work-item-page'
import { createProjectReadCheck } from './team-project-read'
import { canWriteTeamIssue } from './work-item-access'
import type { TeamPermissionContext } from './workspace-access'

/** Largest number of Work Item or Document partitions read at once for one deliverables page. */
const DELIVERABLE_SCOPE_READ_CONCURRENCY = 8

/** Newest Agent Run reports of one Work Item read to find its reported pull requests. */
const DELIVERABLE_PULL_REQUEST_REPORT_PAGE_SIZE = 100

/**
 * Work Items read to authorize the approvals of pinned Document versions on one page. Approvals
 * beyond it are left out, so a Project with unusually many approved versions stays bounded.
 */
const DELIVERABLE_DOCUMENT_APPROVAL_WORK_ITEM_LIMIT = 20

/**
 * Newest approvals of a Document's pinned versions read for one page. A version whose state these
 * do not decide stays unconfirmed instead of being decided by an older approval.
 */
const DELIVERABLE_DOCUMENT_APPROVAL_READ_LIMIT = 20

/** Validated query of one Project deliverables page. */
export type ProjectDeliverableQuery = {
  /** Work Items read for the page. */
  limit: number
  /** Opaque cursor of the Work Item page to continue from. */
  cursor?: string
  /** Approval state filter. */
  approval: ProjectDeliverableApprovalFilter
  /** Deliverable kind filter. */
  kind: ProjectDeliverableKindFilter
  /** Whether only files with unresolved annotations on the current version are returned. */
  unresolvedOnly: boolean
}

/**
 * Parses the untrusted query of the Project deliverables list.
 *
 * @param readQuery - Reads one query value by name.
 * @returns The validated query.
 * @throws FileProofingError `400` for a malformed limit, filter, or flag.
 */
export function readProjectDeliverableQuery(
  readQuery: (name: string) => string | undefined,
): ProjectDeliverableQuery {
  const rawLimit = readQuery('limit')
  const limit = rawLimit === undefined ? PROJECT_DELIVERABLE_PAGE_DEFAULT_LIMIT : Number(rawLimit)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PROJECT_DELIVERABLE_PAGE_MAX_LIMIT) {
    throw new FileProofingError(
      400,
      'InvalidDeliverableQuery',
      `limit must be an integer from 1 to ${PROJECT_DELIVERABLE_PAGE_MAX_LIMIT}.`,
    )
  }
  const approval = readQuery('approval') ?? 'all'
  if (!isProjectDeliverableApprovalFilter(approval)) {
    throw new FileProofingError(400, 'InvalidDeliverableQuery', 'approval filter is not supported.')
  }
  const kind = readQuery('kind') ?? 'all'
  if (!isProjectDeliverableKindFilter(kind)) {
    throw new FileProofingError(400, 'InvalidDeliverableQuery', 'kind filter is not supported.')
  }
  const unresolved = readQuery('unresolvedOnly')
  if (unresolved !== undefined && unresolved !== 'true' && unresolved !== 'false') {
    throw new FileProofingError(400, 'InvalidDeliverableQuery', 'unresolvedOnly must be true or false.')
  }
  const cursor = readQuery('cursor') || undefined
  return {
    limit,
    approval,
    kind,
    unresolvedOnly: unresolved === 'true',
    ...(cursor ? { cursor } : {}),
  }
}

/**
 * Lists one page of a Project's deliverables: the files of the Project and of its readable Work
 * Items, the pinned versions of the Project's readable Documents, and the pull requests the Work
 * Items' Agent Runs reported.
 *
 * A page reads up to `limit` Work Items of the Project in list order and returns their files and
 * pull requests; the first page also returns the Project's own files and pinned Document versions.
 * The Project list index is eventually consistent, so each candidate Work Item is read again with
 * a strongly consistent read, and its deliverables are read only while the canonical Work Item is
 * in the Team, assigned to the Project, not archived, and readable by the principal. Work Item
 * deliverables are read only when the principal holds `work-items.read` at the Project; Project
 * files need only the route's file access, and pinned Document versions the Document ACL together
 * with the Documents permissions re-evaluated at the Document's own scope, because this route is
 * authorized with `files.read`.
 *
 * The pinned versions a bounded read leaves out are reported as `pinnedVersionsTruncated`, pinned
 * version approvals the bounded Work Item read left unread as `pinnedVersionApprovalsTruncated`, and a
 * Work Item whose bounded report read stops before it found every pull request is reported as
 * `pullRequestsTruncated`, instead of being presented as the whole list.
 *
 * Reads of the provider are never made here: a pull request carries the verification stored by the
 * Work Item's own artifact status read, or an unverified status when none is stored yet.
 *
 * @param principal - Authenticated Workspace principal.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project whose deliverables are listed.
 * @param query - Validated page query.
 * @returns Matching deliverables, newest first, and the cursor of the next page.
 */
export async function listProjectDeliverables(
  principal: WorkspacePrincipal,
  teamId: string,
  projectId: string,
  query: ProjectDeliverableQuery,
): Promise<ProjectDeliverablePage> {
  const { scope, actor, context } = await loadProjectFileProofingContext(principal, teamId, projectId)
  const canReadWorkItems = createProjectReadCheck(principal, context)(projectId)
  const projectOwner: ProjectDeliverableOwner = { kind: 'project', teamId, projectId }
  const isReadable = (issue: TeamIssueResponseItem) => issue.teamId === teamId &&
    issue.assignedProjectId === projectId &&
    issue.archivedAt === undefined &&
    canAccessAssignedProject(principal, context, issue.assignedProjectId, 'viewer')
  const readsWorkItems = canReadWorkItems && (includesDeliverableKind(query.kind, 'file') || canListPullRequests(query))
  const projectFiles = query.cursor || !includesDeliverableKind(query.kind, 'file')
    ? []
    : (await workItemDependencies.fileProofing.listDeliverables(scope, actor))
        .map((summary) => toFileDeliverable(summary, projectOwner))
  const page = readsWorkItems
    ? await readScopedWorkItemPage(
        principal.directoryId,
        { kind: 'project', id: projectId, includeArchived: false },
        { limit: query.limit, ...(query.cursor ? { cursor: query.cursor } : {}) },
        isReadable,
      )
    : { issues: [] }
  const canonical = await mapInOrderWithConcurrency(
    page.issues,
    DELIVERABLE_SCOPE_READ_CONCURRENCY,
    async (candidate) => {
      const issue = await readCanonicalWorkItem(principal.directoryId, teamId, candidate.id)
      return issue && isReadable(issue) ? issue : undefined
    },
  )
  const issues = canonical.filter((issue) => issue !== undefined)
  // A pinned version never has unresolved annotations, so an unresolved-only page reads none.
  const readsPinnedVersions = !query.cursor &&
    !query.unresolvedOnly &&
    includesDeliverableKind(query.kind, 'document-version') &&
    canReadProjectDocuments(principal, teamId, projectId)
  const approvalWorkItems = readsPinnedVersions && canReadWorkItems
    ? createDocumentApprovalWorkItemReader(principal.directoryId, teamId, isReadable)
    : undefined
  const pinnedVersions = readsPinnedVersions
    ? await readPinnedDocumentVersionDeliverables(
        principal,
        context,
        projectOwner,
        actor,
        approvalWorkItems?.read,
      )
    : { candidates: [], truncated: false }
  const documentVersions = pinnedVersions.candidates
  const milestones = await readDeliverableMilestoneIds(principal, [
    ...issues,
    ...documentVersions.map((candidate) => candidate.approvalWorkItem).filter((issue) => issue !== undefined),
  ])
  const workItemDeliverables = await mapInOrderWithConcurrency(
    issues,
    DELIVERABLE_SCOPE_READ_CONCURRENCY,
    async (issue) => await readWorkItemDeliverables(principal, context, issue, projectId, query, milestones),
  )
  return {
    deliverables: filterAndSortDeliverables([
      ...projectFiles,
      ...documentVersions.map((candidate) => withMilestoneId(candidate.row, candidate.approvalWorkItem, milestones)),
      ...workItemDeliverables.flatMap((deliverables) => deliverables.rows),
    ], query),
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    ...(pinnedVersions.truncated ? { pinnedVersionsTruncated: true as const } : {}),
    ...(approvalWorkItems?.isExhausted() || documentVersions.some((candidate) => candidate.approvalUnconfirmed)
      ? { pinnedVersionApprovalsTruncated: true as const }
      : {}),
    ...(workItemDeliverables.some((deliverables) => deliverables.pullRequestsTruncated)
      ? { pullRequestsTruncated: true as const }
      : {}),
  }
}

/**
 * Reads the files and reported pull requests of one readable Work Item of the Project.
 *
 * @param principal - Authenticated Workspace principal.
 * @param context - Team permission context the Project access was resolved from.
 * @param issue - Canonical Work Item that passed the page's authorization.
 * @param projectId - Project whose deliverables are listed.
 * @param query - Validated page query.
 * @param milestones - Milestone ID of each readable Work Item.
 * @returns The Work Item's deliverable rows, and whether the bounded pull request read left some out.
 */
async function readWorkItemDeliverables(
  principal: WorkspacePrincipal,
  context: TeamPermissionContext,
  issue: TeamIssueResponseItem,
  projectId: string,
  query: ProjectDeliverableQuery,
  milestones: ReadonlyMap<string, string>,
): Promise<WorkItemDeliverables> {
  const owner = toWorkItemOwner(issue)
  const files = includesDeliverableKind(query.kind, 'file')
    ? (await workItemDependencies.fileProofing.listDeliverables(
        {
          workspaceId: principal.directoryId,
          teamId: issue.teamId,
          kind: 'work-item',
          issueId: issue.id,
          projectId,
        },
        {
          memberKey: principal.userKey,
          guest: principal.workspaceRole === 'guest',
          canWrite: canWriteTeamIssue(principal, context, issue.assignedProjectId),
          canManage: principal.workspaceRole !== 'guest' &&
            canManageTeamIssueCollaboration(principal, context, issue.assignedProjectId),
        },
      )).map((summary) => toFileDeliverable(summary, owner))
    : []
  const pullRequests = canListPullRequests(query)
    ? await readWorkItemPullRequestDeliverables(principal.directoryId, issue, owner)
    : { rows: [], truncated: false }
  return {
    rows: [...files, ...pullRequests.rows].map((row) => withMilestoneId(row, issue, milestones)),
    pullRequestsTruncated: pullRequests.truncated,
  }
}

/** Deliverables read for one Work Item of the Project. */
interface WorkItemDeliverables {
  /** Files and pull requests of the Work Item. */
  rows: ProjectDeliverable[]
  /** Whether unread run reports remained when fewer than the pull request limit were found. */
  pullRequestsTruncated: boolean
}

/** Pull requests read for one Work Item, with whether the bounded report read stopped early. */
interface WorkItemPullRequestDeliverables {
  /** Pull request rows, newest report first. */
  rows: ProjectPullRequestDeliverable[]
  /**
   * Whether older run reports were left unread while fewer than
   * {@link PROJECT_DELIVERABLE_PULL_REQUEST_LIMIT} pull requests were found, so some may be missing.
   */
  truncated: boolean
}

/**
 * Reads the pull requests the newest Agent Run reports of one Work Item name, with the
 * verification stored for each of them.
 *
 * The read is bounded: at most {@link DELIVERABLE_PULL_REQUEST_REPORT_PAGE_SIZE} newest reports are
 * scanned and at most {@link PROJECT_DELIVERABLE_PULL_REQUEST_LIMIT} distinct pull requests are
 * returned, so a Work Item with a long run history costs one Query and a few reads. The provider
 * is never called; an artifact whose status is not stored yet is reported as unverified. When
 * the reports read name more distinct pull requests than the limit, or older reports remain
 * unread, the result is marked truncated so the list does not present the bounded read as
 * complete.
 *
 * @param workspaceId - Workspace that owns the Work Item.
 * @param issue - Canonical Work Item that passed the page's authorization.
 * @param owner - Work Item owner shown in the list.
 * @returns The pull request rows, newest report first, and whether the read stopped early.
 */
async function readWorkItemPullRequestDeliverables(
  workspaceId: string,
  issue: TeamIssueResponseItem,
  owner: ProjectDeliverableOwner,
): Promise<WorkItemPullRequestDeliverables> {
  const page = await workItemDependencies.agentRuns.listWorkItemReports(
    workspaceId,
    issue.teamId,
    issue.id,
    undefined,
    DELIVERABLE_PULL_REQUEST_REPORT_PAGE_SIZE,
    { singleQuery: true },
  )
  const reported = new Map<string, {
    /** Pull request the reported URL points at. */
    reference: PullRequestArtifactReference
    /** Display label the report carried. */
    label?: string
    /** Time the newest report that names the pull request was saved. */
    reportedAt: string
  }>()
  // A distinct pull request past the limit in the reports already read means some are left out.
  let overflowed = false
  for (const report of page.reports) {
    for (const artifact of report.artifacts) {
      if (artifact.type !== 'pull-request' || reported.has(artifact.url)) continue
      const reference = readPullRequestArtifactReference(artifact.url)
      if (reference === undefined) continue
      if (reported.size >= PROJECT_DELIVERABLE_PULL_REQUEST_LIMIT) {
        overflowed = true
        break
      }
      reported.set(artifact.url, {
        reference,
        reportedAt: report.createdAt,
        ...(artifact.label ? { label: artifact.label } : {}),
      })
    }
    if (overflowed) break
  }
  // Unread older reports may name more pull requests, so the bounded read is not complete either.
  const truncated = overflowed || page.nextCursor !== undefined
  if (reported.size === 0) return { rows: [], truncated }
  const { artifactRepositories } = await workItemDependencies.agentRuns.getSettings(workspaceId, issue.teamId)
  const stored = new Map((await workItemDependencies.agentRunArtifactStatuses.getStatuses(
    workspaceId,
    issue.teamId,
    issue.id,
    [...reported.keys()],
  )).map((status) => [status.url, status]))
  const checkedAt = new Date()
  const rows = [...reported.values()].map(({ label, reference, reportedAt }): ProjectPullRequestDeliverable => {
    const status = isArtifactRepositoryAllowed(artifactRepositories, reference.repository)
      ? stored.get(reference.url) ?? createUnverifiedArtifactStatus(reference, 'unavailable', checkedAt)
      : createUnverifiedArtifactStatus(reference, 'repository-not-allowed', checkedAt)
    return {
      kind: 'pull-request',
      owner,
      updatedAt: resolvePullRequestUpdatedAt(status, reportedAt),
      status,
      reportedAt,
      ...(label ? { title: label } : {}),
    }
  })
  return { rows, truncated }
}

/**
 * Picks the time a pull request row is ordered by: when it was merged, else when it was opened,
 * else when an agent reported it.
 *
 * @param status - Stored or unverified artifact status.
 * @param reportedAt - Time the report that names the pull request was saved.
 * @returns The row's update time.
 */
function resolvePullRequestUpdatedAt(status: AgentRunArtifactStatus, reportedAt: string): string {
  return status.pullRequest?.mergedAt ?? status.pullRequest?.createdAt ?? reportedAt
}

/** One pinned Document version row and the Work Item its approval belongs to. */
type PinnedDocumentVersionCandidate = {
  /** The deliverable row, without its Milestone. */
  row: ProjectDocumentVersionDeliverable
  /** Work Item of the approval that decided the state, when the principal may read it. */
  approvalWorkItem?: TeamIssueResponseItem
  /** Whether a read bound left the approval that decides the state unconfirmed. */
  approvalUnconfirmed?: true
}

/** The Project's pinned version rows and whether a read bound left some of them out. */
type PinnedDocumentVersionDeliverables = {
  /** The rows that were read. */
  candidates: PinnedDocumentVersionCandidate[]
  /** Whether a Document or a pinned version was left unread by a bound. */
  truncated: boolean
}

/**
 * Reads the pinned versions of the Project's Documents that the principal may read, with the
 * approval of each version.
 *
 * The read is bounded: at most {@link PROJECT_DELIVERABLE_DOCUMENT_LIMIT} Documents of the Project
 * and at most {@link PROJECT_DELIVERABLE_PINNED_VERSION_LIMIT} pinned versions of each of them are
 * read. Approvals are read only for Documents that have a pinned version. A bound that left a
 * Document or a pinned version unread is reported, so the caller does not show a short list as the
 * whole one.
 *
 * @param principal - Authenticated Workspace principal.
 * @param context - Team permission context the Project access was resolved from.
 * @param owner - Project the Documents are scoped to.
 * @param actor - Actor whose guest access filters the approval rows.
 * @param readApprovalWorkItem - Authorizes the Work Item of one approval, or `undefined` when the
 *   principal cannot read the Project's Work Items and no approval is shown.
 * @returns The pinned version rows with their approval Work Item, and the truncation.
 */
async function readPinnedDocumentVersionDeliverables(
  principal: WorkspacePrincipal,
  context: TeamPermissionContext,
  owner: ProjectDeliverableOwner & { kind: 'project' },
  actor: FileProofingActor,
  readApprovalWorkItem: ((approval: ApprovalRequest) => Promise<ApprovalWorkItemRead>) | undefined,
): Promise<PinnedDocumentVersionDeliverables> {
  const access = await readDeliverableDocumentAccess(principal, context)
  const documents = await readProjectDocuments(principal.directoryId, owner.projectId, access)
  const candidates = await mapInOrderWithConcurrency(
    documents.nodes,
    DELIVERABLE_SCOPE_READ_CONCURRENCY,
    async (document) => {
      const pinned = await readPinnedVersions(principal.directoryId, owner.projectId, document.id, access)
      if (pinned.versions.length === 0) return { rows: [], truncated: pinned.truncated === true }
      // Without Work Item access no approval is shown, so the approval store is not read at all.
      const { approvals, complete } = readApprovalWorkItem === undefined
        ? { approvals: [], complete: true }
        : await workItemDependencies.fileProofing.listNewestDocumentApprovals(
            principal.directoryId,
            document.id,
            actor,
            {
              versionIds: pinned.versions.map((version) => version.id),
              limit: DELIVERABLE_DOCUMENT_APPROVAL_READ_LIMIT,
            },
          )
      return {
        rows: await mapInOrderWithConcurrency(
          pinned.versions,
          DELIVERABLE_SCOPE_READ_CONCURRENCY,
          async (version) => toPinnedDocumentVersionCandidate(
            owner,
            document.title,
            version,
            { approvals, truncated: !complete },
            readApprovalWorkItem,
          ),
        ),
        truncated: pinned.truncated === true,
      }
    },
  )
  return {
    candidates: candidates.flatMap((read) => read.rows),
    truncated: documents.truncated || candidates.some((read) => read.truncated),
  }
}

/**
 * Checks `documents.read` at the Project for an Enterprise principal, as ADR 0139 requires for a
 * pinned version. The Document ACL ranks a write-only role as a reader, so the read permission is
 * checked on its own before any Document is read.
 *
 * @param principal - Authenticated Workspace principal.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project whose Documents would be read.
 * @returns Whether the Project's pinned versions may be listed.
 */
function canReadProjectDocuments(principal: WorkspacePrincipal, teamId: string, projectId: string) {
  if (principal.enterpriseAuthorizationEvaluation === undefined || principal.isSystemAdmin) return true
  return hasEnterprisePermissionAtResource(principal, 'documents.read', {
    workspaceId: principal.directoryId,
    kind: 'project',
    targetId: projectId,
    parentTeamId: teamId,
  })
}

/**
 * Builds the Documents access context of the deliverables page.
 *
 * The route is authorized with `files.read`, so an Enterprise principal's Project access entries
 * describe its file access, not its Document access. The Documents permissions are re-evaluated at
 * each scope the same way Workspace search and the notification list do, so a pinned version needs
 * `documents.read` at its Project. A principal without Enterprise permissions keeps the Project
 * roles of its Documents principal.
 *
 * @param principal - Authenticated Workspace principal.
 * @param context - Team permission context the Project access was resolved from.
 * @returns The access context the Documents reads are made with.
 */
async function readDeliverableDocumentAccess(
  principal: WorkspacePrincipal,
  context: TeamPermissionContext,
): Promise<DocumentAccessContext> {
  const principalAccess = toDocumentAccessContext(await toDocumentApiPrincipal(principal))
  const scopeAccess = resolveEnterpriseDocumentScopeAccess(principal, context.directory)
  if (scopeAccess === undefined) return principalAccess
  // Every scope field comes from the Documents evaluation, so no file-route role is left behind.
  return {
    memberKey: principalAccess.memberKey,
    workspaceRole: principalAccess.workspaceRole,
    ...(principalAccess.isSystemAdmin === undefined
      ? {}
      : { isSystemAdmin: principalAccess.isSystemAdmin }),
    ...(principalAccess.authorizationSnapshots === undefined
      ? {}
      : { authorizationSnapshots: principalAccess.authorizationSnapshots }),
    ...scopeAccess,
  }
}

/** The Project's readable Documents and whether a read bound left some of them out. */
type ProjectDocumentPages = {
  /** Documents of the Project that hold content, newest page order kept. */
  nodes: DocumentNode[]
  /** Whether the Document budget or the page budget stopped the read early. */
  truncated: boolean
}

/**
 * Reads the Project's readable Documents, following the Document tree cursor.
 *
 * The tree reads the Workspace-wide Document partition and filters by scope and ACL afterwards, so
 * one page can hold no Document of the Project at all. The cursor is followed until
 * {@link PROJECT_DELIVERABLE_DOCUMENT_LIMIT} Documents of the Project are collected, the tree ends,
 * or {@link PROJECT_DELIVERABLE_DOCUMENT_PAGE_LIMIT} pages are read; the last two bounds are
 * reported instead of being presented as the whole list. Folders and archived Documents are left
 * out, because they carry no pinned version of their own.
 *
 * @param workspaceId - Workspace that owns the Documents.
 * @param projectId - Project the Documents are scoped to.
 * @param access - Documents access context of the principal.
 * @returns The Documents to read pinned versions of, and the truncation.
 */
async function readProjectDocuments(
  workspaceId: string,
  projectId: string,
  access: DocumentAccessContext,
): Promise<ProjectDocumentPages> {
  const nodes: DocumentNode[] = []
  let cursor: string | undefined
  for (let page = 0; page < PROJECT_DELIVERABLE_DOCUMENT_PAGE_LIMIT; page += 1) {
    const tree = await workItemDependencies.documents.list({
      workspaceId,
      access,
      scope: { type: 'project', projectId },
      // A folder carries no pinned version, and leaving it out skips its child count reads.
      documentsOnly: true,
      limit: PROJECT_DELIVERABLE_DOCUMENT_LIMIT,
      ...(cursor ? { cursor } : {}),
    }).catch((error: unknown) => {
      throw toDeliverableDocumentsError(error)
    })
    for (const node of tree.nodes) {
      if (node.kind === 'folder' || node.archivedAt !== undefined) continue
      nodes.push(node)
      // One Document past the budget proves the budget, not the tree, ended the list.
      if (nodes.length > PROJECT_DELIVERABLE_DOCUMENT_LIMIT) {
        return { nodes: nodes.slice(0, PROJECT_DELIVERABLE_DOCUMENT_LIMIT), truncated: true }
      }
    }
    cursor = tree.nextCursor
    if (cursor === undefined) return { nodes, truncated: false }
  }
  return { nodes, truncated: true }
}

/**
 * Reads one Document's pinned versions, treating a Document that the principal can no longer read
 * as having none, because the tree page it came from may be a moment old.
 *
 * A Document moved to another Project or archived since the tree page was read has none either,
 * so another Project's versions never join this Project's list.
 *
 * @param workspaceId - Workspace that owns the Document.
 * @param projectId - Project whose deliverables are listed.
 * @param documentId - Document whose pinned versions are read.
 * @param access - Documents access context of the principal.
 * @returns The pinned versions, newest revision first, and whether older ones stayed unread.
 */
async function readPinnedVersions(
  workspaceId: string,
  projectId: string,
  documentId: string,
  access: DocumentAccessContext,
): Promise<PinnedDocumentVersionsResponse> {
  try {
    return await workItemDependencies.documents.listPinnedVersions({
      workspaceId,
      projectId,
      documentId,
      access,
      limit: PROJECT_DELIVERABLE_PINNED_VERSION_LIMIT,
    })
  } catch (error) {
    if (error instanceof DocumentError && (error.status === 403 || error.status === 404)) {
      return { versions: [] }
    }
    throw toDeliverableDocumentsError(error)
  }
}

/**
 * Turns a Documents store failure into the error the files route reports, so a throttled or broken
 * Document read answers with a stable code instead of a generic failure.
 *
 * @param error - Error thrown by a Documents read.
 * @returns A {@link FileProofingError} for a Documents failure, or the error unchanged.
 */
function toDeliverableDocumentsError(error: unknown): unknown {
  if (!(error instanceof DocumentError)) return error
  return new FileProofingError(
    error.status === 503 ? 503 : 502,
    'DeliverableDocumentsUnavailable',
    'The Project Documents could not be read. Try again.',
    { cause: error },
  )
}

/**
 * Builds one pinned version row with the approval that decided its state.
 *
 * @param owner - Project the Document is scoped to.
 * @param title - Document title.
 * @param version - Pinned version.
 * @param approvals - Newest approvals of the Document's pinned versions, newest first, and whether
 *   older ones stayed unread.
 * @param readApprovalWorkItem - Authorizes the Work Item of one approval, if approvals are shown.
 * @returns The row and the approval's Work Item.
 */
async function toPinnedDocumentVersionCandidate(
  owner: ProjectDeliverableOwner & { kind: 'project' },
  title: string,
  version: DocumentVersion,
  approvals: {
    /** Approvals read, newest first. */
    approvals: readonly ApprovalRequest[]
    /** Whether older approvals stayed unread. */
    truncated: boolean
  },
  readApprovalWorkItem: ((approval: ApprovalRequest) => Promise<ApprovalWorkItemRead>) | undefined,
): Promise<PinnedDocumentVersionCandidate> {
  const pinnedAt = version.pinnedAt ?? version.createdAt
  const row = {
    kind: 'document-version',
    owner,
    updatedAt: pinnedAt,
    documentId: version.documentId,
    title,
    versionId: version.id,
    revision: version.revision,
    name: version.name ?? '',
    pinnedAt,
    approvalState: 'none',
  } satisfies ProjectDocumentVersionDeliverable
  if (readApprovalWorkItem === undefined) return { row }
  for (const approval of approvals.approvals) {
    if (approval.subjectType !== 'document-version' || approval.versionId !== version.id) continue
    const issue = await readApprovalWorkItem(approval)
    if (issue === 'hidden') continue
    // The budget left this approval unread, so an older approval cannot stand in for it: the state
    // stays unconfirmed and the page reports that the approval states are incomplete.
    if (issue === 'unread') return { row, approvalUnconfirmed: true }
    const approvalState = toDeliverableApprovalState(approval.status)
    return {
      row: {
        ...row,
        approvalState,
        ...(approvalState === 'none' ? {} : { approvalId: approval.id }),
      },
      approvalWorkItem: issue,
    }
  }
  // Older approvals stayed unread, so the version may still carry one: its state is unconfirmed.
  return approvals.truncated ? { row, approvalUnconfirmed: true } : { row }
}

/**
 * Creates the reader that authorizes the Work Item of a Document version approval with the same
 * rule as the page's Work Item attachments: the Work Item is still in the Team, still assigned to
 * the Project, not archived, and readable by the principal.
 *
 * Each Work Item is read at most once per page, and at most
 * {@link DELIVERABLE_DOCUMENT_APPROVAL_WORK_ITEM_LIMIT} Work Items are read, so a Project whose
 * Documents carry many approvals stays bounded. An approval left unread by that bound is not the
 * same as one the principal may not see, so the reader remembers it and the page reports that the
 * approval states are incomplete.
 *
 * @param workspaceId - Workspace that owns the Work Items.
 * @param teamId - Team that owns the Project.
 * @param isReadable - The page's readability rule.
 * @returns The reader, which returns `hidden` when the approval must not be shown and `unread`
 *   when the budget left it unchecked, and whether the Work Item budget left an approval unread.
 */
function createDocumentApprovalWorkItemReader(
  workspaceId: string,
  teamId: string,
  isReadable: (issue: TeamIssueResponseItem) => boolean,
): DocumentApprovalWorkItemReader {
  const read = new Map<string, Promise<TeamIssueResponseItem | 'hidden'>>()
  let exhausted = false
  return {
    read: async (approval) => {
      const { issueId } = approval
      if (!issueId || approval.teamId !== teamId) return 'hidden'
      let pending = read.get(issueId)
      if (pending === undefined) {
        if (read.size >= DELIVERABLE_DOCUMENT_APPROVAL_WORK_ITEM_LIMIT) {
          exhausted = true
          return 'unread'
        }
        pending = readCanonicalWorkItem(workspaceId, teamId, issueId)
          .then((issue) => issue && isReadable(issue) ? issue : 'hidden')
        read.set(issueId, pending)
      }
      return await pending
    },
    isExhausted: () => exhausted,
  }
}

/**
 * Result of authorizing one approval's Work Item: the readable Work Item, `hidden` when the
 * approval must not be shown, or `unread` when the read budget ran out before the Work Item was
 * checked.
 */
type ApprovalWorkItemRead = TeamIssueResponseItem | 'hidden' | 'unread'

/** Bounded reader of the Work Items that Document version approvals belong to. */
type DocumentApprovalWorkItemReader = {
  /** Authorizes the Work Item of one approval, telling a hidden approval from an unread one. */
  read: (approval: ApprovalRequest) => Promise<ApprovalWorkItemRead>
  /** Whether the Work Item budget left an approval unread. */
  isExhausted: () => boolean
}

/**
 * Reads the Milestone each readable Work Item of the page contributes to, keeping only the
 * Milestones the principal may read now.
 *
 * @param principal - Authenticated Workspace principal.
 * @param issues - Work Items the principal is authorized to read.
 * @returns Milestone ID by Team-qualified Work Item key.
 */
async function readDeliverableMilestoneIds(
  principal: WorkspacePrincipal,
  issues: readonly TeamIssueResponseItem[],
): Promise<ReadonlyMap<string, string>> {
  if (issues.length === 0) return new Map()
  const { links } = await readAuthorizedAnalyticsPlanningGroups(principal, issues)
  const milestones = new Map<string, string>()
  for (const [key, link] of links) {
    if (link.milestone !== undefined) milestones.set(key, link.milestone.id)
  }
  return milestones
}

/**
 * Adds the Milestone of the Work Item a deliverable belongs to, when it has one.
 *
 * @param row - Deliverable row without its Milestone.
 * @param issue - Work Item the deliverable belongs to, if any.
 * @param milestones - Milestone ID by Team-qualified Work Item key.
 * @returns The row the page returns.
 */
function withMilestoneId<Row extends ProjectDeliverable>(
  row: Row,
  issue: TeamIssueResponseItem | undefined,
  milestones: ReadonlyMap<string, string>,
): Row {
  const milestoneId = issue === undefined ? undefined : milestones.get(`${issue.teamId}\0${issue.id}`)
  return milestoneId === undefined ? row : { ...row, milestoneId }
}

/**
 * Reads the canonical Work Item with a strongly consistent read, for an authorization decision.
 *
 * @param directoryId - Workspace directory ID.
 * @param teamId - Team that owns the Work Item.
 * @param issueId - Work Item ID taken from the list index.
 * @returns The canonical Work Item, or `undefined` when it no longer exists.
 */
async function readCanonicalWorkItem(directoryId: string, teamId: string, issueId: string) {
  try {
    const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
      directoryId,
      teamId,
      issueId,
      { consistentIssueRead: true, includeEvents: false },
    )
    return detail.issue
  } catch (error) {
    if (isTeamIssueNotFoundError(error)) {
      return undefined
    }
    throw error
  }
}

/**
 * Applies the page filters and orders the rows newest first.
 *
 * @param deliverables - Rows read for the page.
 * @param query - Page query with the filters.
 * @returns The rows to return.
 */
function filterAndSortDeliverables(deliverables: readonly ProjectDeliverable[], query: ProjectDeliverableQuery) {
  return deliverables
    .filter((deliverable) => matchesProjectDeliverableQuery(deliverable, query))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
}

/**
 * Checks whether a pull request row can pass the page's filters, so the run reports are read only
 * when a pull request can be returned.
 *
 * @param query - Page query with the filters.
 * @returns Whether pull requests are read for the page.
 */
function canListPullRequests(query: Pick<ProjectDeliverableQuery, 'approval' | 'kind' | 'unresolvedOnly'>) {
  return includesDeliverableKind(query.kind, 'pull-request') &&
    !query.unresolvedOnly &&
    (query.approval === 'all' || query.approval === 'unapproved')
}

/**
 * Checks whether a deliverable passes the kind, approval, and unresolved-annotation filters.
 *
 * Only a file carries unresolved annotations and only a file or a pinned version carries an
 * approval, so `unresolvedOnly` keeps files alone, and a pull request matches `all` and
 * `unapproved` — it is not approved here, because merging stays on the provider.
 *
 * @param deliverable - Deliverable row.
 * @param query - Page query with the filters.
 * @returns Whether the row is returned.
 */
function matchesProjectDeliverableQuery(
  deliverable: ProjectDeliverable,
  query: Pick<ProjectDeliverableQuery, 'approval' | 'kind' | 'unresolvedOnly'>,
) {
  if (!includesDeliverableKind(query.kind, deliverable.kind)) return false
  if (query.unresolvedOnly && (deliverable.kind !== 'file' || deliverable.unresolvedAnnotationCount === 0)) {
    return false
  }
  const approvalState = deliverable.kind === 'pull-request' ? undefined : deliverable.approvalState
  switch (query.approval) {
    case 'all':
      return true
    case 'unapproved':
      return approvalState !== 'approved'
    case 'pending':
      return approvalState === 'pending'
    case 'approved':
      return approvalState === 'approved'
  }
}

/**
 * Checks whether the kind filter keeps one deliverable kind.
 *
 * @param filter - Kind filter of the page.
 * @param kind - Deliverable kind.
 * @returns Whether rows of the kind are returned.
 */
function includesDeliverableKind(filter: ProjectDeliverableKindFilter, kind: ProjectDeliverableKind) {
  return filter === 'all' || filter === kind
}

/**
 * Maps an approval status to the state the list shows; a cancelled approval leaves no state.
 *
 * @param status - Approval request status.
 * @returns The deliverable approval state.
 */
function toDeliverableApprovalState(status: ApprovalRequest['status']): ProjectDeliverableApprovalState {
  return status === 'cancelled' ? 'none' : status
}

/**
 * Builds the owner of a Work Item deliverable.
 *
 * @param issue - Readable Work Item of the Project.
 * @returns The Work Item owner shown in the list.
 */
function toWorkItemOwner(issue: TeamIssueResponseItem): ProjectDeliverableOwner {
  return {
    kind: 'work-item',
    teamId: issue.teamId,
    issueId: issue.id,
    title: issue.title,
    ...(issue.key ? { key: issue.key } : {}),
  }
}

/**
 * Builds one file row from a scope's file summary.
 *
 * @param summary - File with its current-version review state.
 * @param owner - Project or Work Item that holds the file.
 * @returns The file deliverable row.
 */
function toFileDeliverable(
  summary: FileDeliverableSummary,
  owner: ProjectDeliverableOwner,
): ProjectFileDeliverable {
  return {
    kind: 'file',
    owner,
    updatedAt: summary.file.updatedAt,
    file: summary.file,
    approvalState: summary.approvalState,
    ...(summary.approvalId ? { approvalId: summary.approvalId } : {}),
    unresolvedAnnotationCount: summary.unresolvedAnnotationCount,
  }
}

/**
 * Narrows an untrusted query value to a supported approval filter.
 *
 * @param value - Query value.
 * @returns Whether the value is a supported filter.
 */
function isProjectDeliverableApprovalFilter(value: string): value is ProjectDeliverableApprovalFilter {
  return value === 'all' || value === 'unapproved' || value === 'pending' || value === 'approved'
}

/**
 * Narrows an untrusted query value to a supported kind filter.
 *
 * @param value - Query value.
 * @returns Whether the value is a supported filter.
 */
function isProjectDeliverableKindFilter(value: string): value is ProjectDeliverableKindFilter {
  return value === 'all' || value === 'file' || value === 'document-version' || value === 'pull-request'
}
