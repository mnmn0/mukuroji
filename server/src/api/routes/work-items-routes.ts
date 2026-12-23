import { createHash } from 'node:crypto'
import {
  isWorkItemHierarchyRank,
  readSearchWorkItemTypeKey,
  type WorkItemRelationActivityEndpoint,
  type WorkItemRelationActivityEndpoints,
  type AcceptCreateTriageAction,
  type ApprovalSummary,
  type ConfirmedWorkItemSchedule,
  type ConfirmWorkItemScheduleChangeResponse,
  type CreateCuratedContextItemRequest,
  type CuratedContextActorSnapshot,
  type CuratedContextCapabilities,
  type CuratedContextItem,
  type WorkItemScheduleCalendarPolicy,
  type CuratedContextQuote,
  type CuratedContextSource,
  type RequestSubmission,
  type RequestSubmissionActionInput,
  type TriageActionInput,
  type TriageEntry,
  type CustomFieldValue,
  PROJECT_QUICK_ACCESS_MAX_REVISION,
  type ProjectQuickAccessPreferences,
  type UpdateProjectQuickAccessPreferencesInput,
  type UpdateCuratedContextItemRequest,
  type WorkItemRelation,
  type WorkItemRelationType,
  type WorkItemDependencyEndpoint,
  type WorkItemScheduleEvaluationRevision,
  type WorkItemScheduleImpact,
  type WorkItemScheduleOperation,
  type EnterprisePermissionId,
  type ProjectWorkItemListPage,
  type TeamWorkItemListPage,
  type DocumentWorkItemSource,
  type ExternalWorkItemOrigin,
  type WorkItemDuplicateSource,
  type WorkItemKeyLookupResponse,
  type WorkItemKeyPrefixesResponse,
  type WorkspaceWorkItemListItem,
  type WorkspaceWorkItemPage,
  type WorkItemOpenChildCountResponse,
  deriveTriageWorkItemOrigin,
} from '@mukuroji/contracts'
import type { Hono } from 'hono'
import type { Context } from 'hono'
import {
  clampCognitoPageLimit,
  CognitoServiceError,
  isCognitoUserNotFoundError,
  type CognitoUserProfile,
  type CognitoUsersResponse,
  type ListCognitoUsersInput,
} from '../../modules/authentication'
import {
  createProjectQuickAccessIdentity,
  isProjectQuickAccessItems,
  ProjectDataError,
  type CreateProjectRequestBody,
  type CreateTeamRequestBody,
  type ProjectAccessEntry,
  type ProjectArchiveWorkItemRevisionGuard,
  type ProjectMemberResponseItem,
  type ProjectMembersResponse,
  type ProjectRole,
  type UpdateProjectMemberRequestBody,
  type UpdateProjectMemberResponse,
} from '../../modules/directory'
import {
  getConfiguredAuditTableName,
  getConfiguredAuditRetentionDays,
  getConfiguredDynamoDbEndpoint,
  toAuditEventView,
  type AuditEventPage,
} from '../../modules/audit/audit'
import {
  createTeamIssueAuditEntityId,
  createTeamIssueDeepLink,
  confirmWorkItemScheduleChange,
  collectWorkItemScheduleEvaluationEndpoints,
  createWorkItemDependencyKey,
  createWorkItemRelationGraphRevisionConditionCheck,
  deriveWorkItemScheduleDueDate,
  isTeamIssueNotFoundError,
  normalizeWorkItemSchedule,
  normalizeWorkItemScheduleOperation,
  previewWorkItemDependencyScheduleChange,
  readAssignedProjectId,
  readRequiredString,
  readTeamIssueAssigneeUserId,
  readWorkItemExpectedRevision,
  WorkItemScheduleError,
  WORK_ITEM_SCHEDULE_CASCADE_LIMIT,
  type CreateTeamIssueResponse,
  type ConfirmWorkItemScheduleChangeCommand,
  type ProjectIssuesResponse,
  type TeamIssueDetailResponse,
  type TeamIssueResponseItem,
  type TeamIssuesResponse,
  type TriageDuplicateContextTransactionContribution,
  type UpdateTeamIssueResponse,
  type WorkItemIdempotencyTransaction,
  type WorkItemAuthorizationSnapshot,
  type WorkItemDependencyScheduleState,
  type WorkItemRelationNotificationEndpoint,
  deriveWebWorkItemCreateIdentity,
  replayIdempotentWorkItemCreate,
} from '../../modules/work-items'
import { isWorkspaceMemberRowActive, type WorkspaceMemberStatus } from '../../modules/workspace-access'
import { WorkspaceAccessError } from '../../modules/workspace-access/workspace-access'
import {
  CollaborationError,
  COLLABORATION_CONTEXT_BODY_MAX_LENGTH,
  COLLABORATION_CONTEXT_TITLE_MAX_LENGTH,
  createProjectCollaborationEntityKey,
  createWorkItemCollaborationEntityKey,
  type CuratedContextActivitySourceAuthorizationSnapshot,
  type CuratedContextDocumentSourceAuthorizationSnapshot,
} from '../../modules/collaboration/collaboration'
import {
  FILE_APPROVAL_MAX_REVIEWERS,
  FileProofingError,
  createFileProofingScopeKey,
  type CancelFileApprovalInput,
  type CreateFileApprovalDecisionInput,
  type CreateFileApprovalInput,
  type FileApprovalCompletionTransition,
  type FileApprovalCompletionTransitionResolver,
} from '../../modules/files/file-proofing'
import {
  createCuratedContextItemWorkspaceSearchDocument,
  createDocumentWorkspaceSearchBody,
} from '../../modules/workspace-search/workspace-search'
import {
  createFormTriageEntryId,
  RequestIntakeError,
  createRequestWorkItemInput,
} from '../../modules/request-intake/request-intake'
import { resolveRequestFormTitle } from '../../modules/request-intake/my-requests'
import { CustomerError, projectCustomerImpactSignal } from '../../modules/customers'
import {
  createTriageAcceptanceTransactionItems,
  createTriageActionAuditIdempotencyKey,
  createTriageActionTransactionItems,
  createTriageInputFingerprint,
  TriageError,
  type TriageIdempotency,
  type TriageTransactionContribution,
} from '../../modules/triage'
import {
  evaluateEnterpriseAccess,
  type EnterpriseAuthorizationResource,
} from '../../modules/enterprise-identity'
import {
  WorkItemConfigurationError,
  assertWorkItemChildTypeAllowed,
  createWorkItemConfigurationGuardConditionChecks,
  createWorkItemRelationIds,
  WORK_ITEM_PROJECTED_RELATION_TYPES,
  previewWorkItemTypeChange,
} from '../../modules/work-items/work-item-configuration'
import { PlanningError } from '../../modules/planning'
import type {
  IdempotencyMutationToken,
  ReserveIdempotencyRequest,
} from '../../modules/developer-platform/application/ports'
import { DeveloperPlatformError } from '../../modules/developer-platform'
import {
  DocumentError,
  readDocumentWorkItemSource,
  type DocumentAccessContext,
  type DocumentWorkItemConversion,
} from '../../modules/documents'
import {
  authenticationDependencies,
  developerPlatformDependencies,
  workItemDependencies,
  workspaceDependencies,
} from '../shared/app-dependencies'
import {
  canManageTeamIssueCollaboration,
  createTeamIssueAutomaticWatcherCandidates,
  loadFileProofingRequestContext,
  readCommentMentionMemberKeys,
  readOptionalCommentId,
  requireValidCommentMentions,
  toCollaborationCommentResponse,
  toCollaborationErrorResponse,
  toWorkItemConfigurationErrorResponse,
} from '../shared/collaboration-access'
import { mapInOrderWithConcurrency } from '../shared/agent-run-access'
import { PROJECT_ARCHIVE_DEPENDENCY_ENDPOINT_LIMIT } from '../shared/directory-archive-impact'
import {
  ASSIGNEE_PROFILE_READ_CONCURRENCY,
  WORK_ITEM_RELATION_TARGET_READ_CONCURRENCY,
  WORK_ITEMS_RESPONSE_LIMIT,
} from '../shared/constants'
import { hasCustomerManagementAccess, hasCustomerReadAccess } from '../shared/customer-access'
import { createWorkItemSearchDocument, workItemSearchWriteOptions } from '../shared/document-access'
import {
  requireDocumentWorkItemTargetLinkable,
  toDocumentApiPrincipal,
  validateDocumentRelationTargets,
} from '../shared/document-principal'
import {
  type EnterpriseTeamAccess,
  toCognitoDirectoryErrorResponse,
} from '../shared/enterprise-access'
import {
  hasApprovalSummaryContent,
  hasWorkItemApprovalCompletionTransitionConflict,
  listAuthorizedReviewerApprovals,
  prepareConfiguredUpdateWorkItem,
  createWorkItemFileApprovalReviewerScope,
  listApprovalReviewerCandidates,
  readFileProofingJson,
  requireApprovalReviewers,
  requireCanonicalFileProofingWorkItem,
  resolveFileApprovalCompletionTransition,
  validateFileApprovalCompletionTransition,
  toFileProofingErrorResponse,
} from '../shared/file-approval-access'
import {
  invalidCuratedContextInput,
  readBearerAccessToken,
  readCuratedContextIdentifier,
  readCuratedContextRevision,
  readCuratedContextText,
  readJson,
  toAuthErrorResponse,
} from '../shared/http'
import { createProjectReadCheck } from '../shared/team-project-read'
import { readAuditEventQuery, readLocale, readRequiredRouteId } from '../shared/input-parsing'
import {
  createPlanningCallerAuthorizationConditionChecks,
  createPlanningFencedWorkItemAuthorizationSnapshot,
  filterPlanningSnapshotForPrincipal,
  withPlanningLegacyReadScope,
  readPlanningIdentifier,
  readPlanningWorkItemState,
  requirePlanningUpdateProjectPermission,
  requirePlanningWorkItemEndpointPermission,
} from '../shared/planning-access'
import {
  canAccessAssignedProject,
  canWorkspaceBusinessWrite,
  createApiMutationContext,
  createCuratedContextActorSnapshot,
  getEffectiveProjectScopeAccessList,
  hasEnterprisePermissionAtResource,
  type ProjectPrincipal,
  requireAssignedProjectPermission,
  requireProjectPermission,
  requireTeamPermission,
  requireWorkspaceAdministration,
  requireWorkspaceBusinessWrite,
  selectTeamProjectScopeAccesses,
  toProjectDataErrorResponse,
  type WorkspacePrincipal,
} from '../shared/project-access'
import {
  assertCuratedContextScopeUnchanged,
  authenticateWorkspacePrincipal,
  requireRequestAdministration,
} from '../shared/request-authorization'
import {
  createDeterministicTriageWorkItemId,
  createTriageActionReferenceConditionChecks,
  createTriageProjectAuthorizationConditionChecks,
  mergeTriageConditionChecks,
  toRequestIntakeErrorResponse,
} from '../shared/request-intake-access'
import { getEnv } from '../shared/runtime-config'
import {
  createWorkspaceSearchContext,
  deleteWorkspaceSearchDocumentBestEffort,
  isWorkspaceSearchAuthorizationCurrent,
  isWorkspaceSearchProjectionEnabled,
  projectWorkItemMutationSearchDocumentBestEffort,
  projectWorkspaceSearchDocumentBestEffort,
  projectCreatedWorkItemSearchDocumentBestEffort,
  repairReplayedWorkItemSearchDocumentBestEffort,
} from '../shared/search-access'
import { isRecord, stableDigestStringify } from '../shared/value-guards'
import {
  createListedWorkItemEditCheck,
  canWriteTeamIssue,
  createWorkItemAuthorizationSnapshot,
  createWorkItemIdempotencyTransaction,
  filterAccessibleTeamIssues,
  loadAuthorizedTeamIssue,
  normalizeTeamIssueInput,
  requireAssignedProjectAcceptsNewWorkItems,
  type WorkItemsResponse,
} from '../shared/work-item-access'
import { readOpenWorkItemChildCount, readTeamWorkItemHierarchy } from '../shared/work-item-hierarchy'
import { filterReadableProjectDirectory, resolveReadableWorkItemKey } from '../shared/project-directory-visibility'
import {
  readScopedWorkItemPage,
  readScopedWorkItemPageQuery,
  readScopedWorkItemScheduleFilter,
  readScopedWorkItemsWithinLegacyLimit,
  type ScopedWorkItemListScope,
} from '../shared/scoped-work-item-page'
import {
  readAccessibleWorkItemPage,
  readAllAccessibleWorkItems,
  readWorkspaceWorkItemListQuery,
  resolveAccessibleWorkItemTeamContexts,
  summarizeAccessibleWorkItems,
} from '../shared/work-item-aggregate-read'
import {
  createPersonWorkflowRulePrincipal,
  filterRequestConversionCustomFieldValues,
  getWorkItemConfigurationTableName,
  prepareConfiguredCreateWorkItem,
  workspacePrincipalAcceptanceCriterionMarker,
  type WorkflowRulePrincipal,
} from '../shared/work-item-configuration'
import {
  createDependencyFencedWorkItemAuthorizationSnapshot,
  createWorkItemScheduleIdempotencyUserId,
  createWorkItemScheduleIdempotencyWorkspaceId,
  readPublicWorkItemCreateBody,
  readPublicWorkItemUpdateBody,
} from '../shared/work-item-schedule'
import {
  readWorkItemActualDateCorrection,
  requireWorkItemActualDateCorrectionPermission,
} from '../shared/work-item-actual-dates'
import { readWorkItemCompletionGateOverride } from '../shared/work-item-completion-gate-override'
import { readWorkItemOriginReviewRequest } from '../shared/work-item-origin-review'
import { requireWorkItemManagerPermission } from '../shared/work-item-manager-access'
import {
  projectAccessAllows,
  readWorkspaceMemberNames,
  requireActiveWorkspaceAssignee,
  type TeamPermissionContext,
  validateRequestRoutingTarget,
} from '../shared/workspace-access'
import {
  readContributorAssignmentChange,
  withContributorAssignmentChange,
} from '../shared/work-item-contributors'
import {
  readAcceptanceCriteriaChange,
  readNewWorkItemAcceptanceCriteria,
} from '../shared/work-item-acceptance-criteria'
import { changesWorkItemSchedulePlacement, readWorkItemEffortChange } from '../shared/work-item-effort'
import {
  applySharedCalendarToNewSchedule,
  readWorkspaceWorkItemCalendarPolicy,
} from '../shared/workspace-calendar'
import { projectTeamSearchDocumentBestEffort } from './directory-administration-routes'
import { projectProjectSearchDocumentBestEffort } from './project-charter-routes'

/** Maximum serialized UTF-8 bytes allowed for the comments in one collaboration response. */
const COLLABORATION_COMMENT_RESPONSE_MAX_BYTES = 4_000_000

/**
 * Presence heartbeat API が受け取る request body です。
 */
type TeamIssuePresenceRequestBody = {
  /**
   * Browser tab ごとに作成する安定した client ID です。
   */
  clientId?: unknown
  /**
   * Comment composer に入力中かどうかです。
   */
  typing?: unknown
}

/** Schedule dependency graph and authorization snapshot stabilization attempts. */
const WORK_ITEM_SCHEDULE_SNAPSHOT_RETRY_LIMIT = 3

/**
 * Parses the collaboration endpoint page limit before it is clamped for root or reply pages.
 *
 * @param value - Raw query-string page limit.
 * @returns A safe integer page limit, or undefined when omitted.
 */
function readCollaborationPageLimit(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const limit = Number(value)
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new CollaborationError(400, 'InvalidCollaborationCursor', 'Page limit is invalid.')
  }
  return limit
}

/**
 * Parses and validates a complete quick-access replacement request.
 *
 * @param value - Unknown JSON request body.
 * @returns A normalized versioned replacement input.
 */
function readProjectQuickAccessInput(
  value: unknown,
): UpdateProjectQuickAccessPreferencesInput {
  if (!isRecord(value)) {
    throw createInvalidProjectQuickAccessInputError()
  }

  const revision = value.revision
  const candidateItems = value.items
  if (
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    revision >= PROJECT_QUICK_ACCESS_MAX_REVISION ||
    !isProjectQuickAccessItems(candidateItems)
  ) {
    throw createInvalidProjectQuickAccessInputError()
  }

  return {
    items: candidateItems.map(({ projectId, teamId }) => ({ projectId, teamId })),
    revision,
  }
}

/** Creates the safe 400 response error for malformed quick-access input. */
function createInvalidProjectQuickAccessInputError() {
  return new ProjectDataError(
    400,
    'InvalidProjectQuickAccessInput',
    'Project quick-access input is invalid.',
  )
}

/**
 * Lists active Team/Project identities visible to the current principal.
 *
 * @param principal - Authenticated Workspace principal.
 * @returns Composite keys permitted in the viewer preference.
 */
async function getAuthorizedProjectQuickAccessKeys(
  principal: ProjectPrincipal,
) {
  const [directory, directProjectAccesses] = await Promise.all([
    workspaceDependencies.projectDirectory.getProjectDirectory(
      principal.directoryId,
      'ja',
      true,
    ),
    principal.isSystemAdmin || principal.enterpriseLegacyProjectAccessSuppressed
      ? Promise.resolve([])
      : workspaceDependencies.projectDirectory.getProjectAccessList(
          principal.directoryId,
          principal.userKey,
        ),
  ])
  const readableProjectAccesses = principal.isSystemAdmin
    ? undefined
    : [...directProjectAccesses, ...(principal.enterpriseProjectAccesses ?? [])]
      .filter((access) => projectAccessAllows(access, 'viewer'))
  const projectTeamCounts = new Map<string, number>()
  for (const team of directory.teams) {
    for (const project of team.projects) {
      projectTeamCounts.set(
        project.id,
        (projectTeamCounts.get(project.id) ?? 0) + 1,
      )
    }
  }

  return new Set(directory.teams.flatMap((team) =>
    team.projects.flatMap((project) =>
      readableProjectAccesses === undefined || readableProjectAccesses.some((access) =>
        access.projectId === project.id &&
        (
          access.teamId === team.id ||
          access.teamId === undefined && projectTeamCounts.get(project.id) === 1
        )
      )
        ? [createProjectQuickAccessIdentity({ projectId: project.id, teamId: team.id })]
        : [],
    )
  ))
}

/** Maps a relation audit metadata field naming the other endpoint to the activity view field it fills. */
type RelationActivityCounterpartField = {
  /** Metadata field the relation audit event stores the other endpoint ID in. */
  metadataField: 'relatedWorkItemId' | 'parentWorkItemId' | 'previousParentWorkItemId'
  /** Activity view field that carries the resolved endpoint. */
  viewField: keyof WorkItemRelationActivityEndpoints
}

/** Relation audit metadata fields that name another Work Item, in display order. */
const RELATION_ACTIVITY_COUNTERPART_FIELDS: readonly RelationActivityCounterpartField[] = [
  { metadataField: 'relatedWorkItemId', viewField: 'relatedWorkItem' },
  { metadataField: 'parentWorkItemId', viewField: 'parentWorkItem' },
  { metadataField: 'previousParentWorkItemId', viewField: 'previousParentWorkItem' },
]

/**
 * Reads the other endpoint IDs a relation audit event recorded in its private metadata.
 *
 * @param event - Audit event from the Work Item activity page.
 * @returns Pairs of activity view field and endpoint ID; empty for a non-relation event.
 */
function readRelationActivityCounterpartIds(event: AuditEventPage['events'][number]) {
  const metadata = event.metadata
  if (!metadata || metadata.adapter !== 'work-item-relation') return []
  return RELATION_ACTIVITY_COUNTERPART_FIELDS.flatMap(({ metadataField, viewField }) => {
    const workItemId = metadata[metadataField]
    return typeof workItemId === 'string' && workItemId.trim() !== ''
      ? [{ viewField, workItemId }]
      : []
  })
}

/**
 * Resolves the other endpoints of relation activity events that the viewer may read.
 *
 * Relations stay inside one Team, so each endpoint is read from the Work Item's Team. An endpoint
 * in a Project the viewer cannot read, or one deleted since, is left out, so the activity keeps
 * hiding it as before.
 *
 * @param principal - Viewer of the activity.
 * @param context - Viewer's permission context in the Team.
 * @param teamId - Team that owns the Work Item and every relation endpoint.
 * @param events - Activity page events.
 * @returns Readable endpoints by Work Item ID.
 */
async function readVisibleRelationActivityCounterparts(
  principal: WorkspacePrincipal,
  context: TeamPermissionContext,
  teamId: string,
  events: AuditEventPage['events'],
): Promise<ReadonlyMap<string, WorkItemRelationActivityEndpoint>> {
  const workItemIds = [...new Set(events.flatMap((event) =>
    readRelationActivityCounterpartIds(event).map(({ workItemId }) => workItemId)
  ))]
  const counterparts = new Map<string, WorkItemRelationActivityEndpoint>()

  for (
    let offset = 0;
    offset < workItemIds.length;
    offset += WORK_ITEM_RELATION_TARGET_READ_CONCURRENCY
  ) {
    const batch = workItemIds.slice(offset, offset + WORK_ITEM_RELATION_TARGET_READ_CONCURRENCY)
    await Promise.all(batch.map(async (workItemId) => {
      let issue: TeamIssueResponseItem
      try {
        issue = (await workItemDependencies.teamIssues.getTeamIssueDetail(
          principal.directoryId,
          teamId,
          workItemId,
          { consistentIssueRead: true, includeEvents: false },
        )).issue
      } catch (error) {
        // A Work Item deleted after the event has no title left to show.
        if (isTeamIssueNotFoundError(error)) return
        throw error
      }
      if (!canAccessAssignedProject(principal, context, issue.assignedProjectId, 'viewer')) return
      counterparts.set(workItemId, {
        id: issue.id,
        teamId: issue.teamId,
        ...(issue.key ? { key: issue.key } : {}),
        title: issue.title,
      })
    }))
  }

  return counterparts
}

/**
 * Creates the Work Item activity response with its Web-compatible actor identifier.
 *
 * @param page - Permission-filtered audit event page.
 * @param counterparts - Relation endpoints the viewer may read, by Work Item ID.
 * @returns Activity page retaining the shared actor snapshot and stable actorUserId.
 */
function toWorkItemActivityPageView(
  page: AuditEventPage,
  counterparts: ReadonlyMap<string, WorkItemRelationActivityEndpoint>,
) {
  return {
    events: page.events.map((event) => {
      const view = toAuditEventView(event)
      const relationWorkItems = Object.fromEntries(
        readRelationActivityCounterpartIds(event).flatMap(({ viewField, workItemId }) => {
          const counterpart = counterparts.get(workItemId)
          return counterpart ? [[viewField, counterpart]] : []
        }),
      )
      const actorMemberKey = event.metadata?.actorMemberKey
      const metadata = {
        ...view.metadata,
        actorKind: view.actor.kind,
        systemChange: view.actor.kind === 'system' || view.source === 'system',
      }
      return {
        ...view,
        actorUserId: typeof actorMemberKey === 'string' && actorMemberKey.trim()
          ? actorMemberKey
          : view.actor.id,
        metadata,
        ...relationWorkItems,
      }
    }),
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
  }
}

function readCognitoUsersInput(c: Context, directoryId?: string): ListCognitoUsersInput {
  const limit = Number(c.req.query('limit') ?? 20)

  return {
    directoryId,
    paginationToken: c.req.query('paginationToken') ?? c.req.query('nextToken') ?? undefined,
    limit,
    query: c.req.query('query')?.trim() || undefined,
  }
}

/**
 * Strongly reads the deterministic Form Triage Entry paired with a Request submission.
 *
 * Every submission commits this entry in its creation transaction, the entry stays in the
 * submission's routing Team, and retention redacts entries instead of deleting them. A
 * missing entry is therefore a data-integrity failure rather than a fallback case.
 *
 * @param workspaceId - Owning Workspace identifier.
 * @param submission - Strongly read Request submission that owns the entry.
 * @returns The canonical entry used to build the combined Request and Triage transaction.
 * @throws RequestIntakeError when the paired Triage Entry is missing.
 */
async function readRequestTriageEntry(
  workspaceId: string,
  submission: RequestSubmission,
): Promise<TriageEntry> {
  try {
    return await workItemDependencies.triage.getEntryForMutation(
      workspaceId,
      submission.routingTarget.teamId,
      createFormTriageEntryId(submission.id),
    )
  } catch (error) {
    if (error instanceof TriageError && error.status === 404) {
      throw new RequestIntakeError(
        503,
        'RequestTriageEntryMissing',
        'Stored request Triage entry is missing.',
        { cause: error },
      )
    }
    throw error
  }
}

/** Atomic Triage contribution paired with one non-conversion Request action. */
type RequestActionTriageContribution =
  | {
      /** Indicates that the combined mutation was already committed. */
      replayed: true
    }
  | {
      /** Indicates that the caller must execute the returned contribution. */
      replayed: false
      /** Revision-fenced Triage writes appended to the Request transaction. */
      contribution: TriageTransactionContribution
    }

/**
 * Maps one non-conversion Request action to the canonical Form Triage state atomically.
 *
 * @param context - Current Request action context and idempotency header.
 * @param principal - Authenticated Workspace administrator.
 * @param submission - Strongly read Request submission.
 * @param entry - Strongly read deterministic Form Triage entry.
 * @param input - Non-conversion Request action submitted through the Request route.
 * @returns A replay marker or unexecuted Triage transaction contribution.
 */
async function createRequestActionTriageContribution(
  context: Context,
  principal: WorkspacePrincipal,
  submission: RequestSubmission,
  entry: TriageEntry,
  input: Exclude<RequestSubmissionActionInput, { action: 'convert' }>,
): Promise<RequestActionTriageContribution> {
  let action: TriageActionInput
  let duplicateContext: TriageDuplicateContextTransactionContribution | undefined
  let duplicateMergedAt: string | undefined
  let duplicateCanonicalTeamId: string | undefined
  let duplicateCanonicalWorkItemTypeId: string | undefined
  if (input.action === 'assign') {
    action = {
      action: 'assign',
      expectedRevision: entry.revision,
      ownerUserId: input.assigneeUserId,
    }
  } else if (input.action === 'request-more-info') {
    action = {
      action: 'request-information',
      expectedRevision: entry.revision,
      message: input.message,
    }
  } else if (input.action === 'reject') {
    action = {
      action: 'decline',
      expectedRevision: entry.revision,
      reason: input.reason,
    }
  } else {
    const duplicateTarget = await workItemDependencies.requestIntake.getSubmission(
      principal.directoryId,
      input.duplicateOfSubmissionId,
    )
    if (!duplicateTarget.workItem || duplicateTarget.workItem.teamId !== entry.teamId) {
      throw new RequestIntakeError(
        409,
        'RequestDuplicateCanonicalWorkItemRequired',
        'A Triage-backed duplicate must target a converted Request in the same Team.',
      )
    }
    const { detail } = await loadAuthorizedTeamIssue(
      principal,
      duplicateTarget.workItem.teamId,
      duplicateTarget.workItem.workItemId,
      'member',
    )
    duplicateCanonicalTeamId = detail.issue.teamId
    duplicateCanonicalWorkItemTypeId = detail.issue.workItemTypeId
    action = {
      action: 'duplicate',
      expectedRevision: entry.revision,
      canonicalWorkItemId: duplicateTarget.workItem.workItemId,
    }
    const mergedAt = new Date().toISOString()
    duplicateMergedAt = mergedAt
    duplicateContext = workItemDependencies.teamIssues
      .createTriageDuplicateContextTransactionItems?.({
        directoryId: principal.directoryId,
        teamId: detail.issue.teamId,
        workItemId: detail.issue.id,
        expectedWorkItemRevision: detail.issue.revision,
        actorUserId: principal.userKey,
        entry,
        mergedAt,
      })
    if (!duplicateContext) {
      throw new RequestIntakeError(
        503,
        'RequestDuplicateContextUnavailable',
        'Duplicate context preservation is unavailable.',
      )
    }
  }
  const idempotency: TriageIdempotency = {
    key: context.req.header('Idempotency-Key')?.trim() ||
      `request-action:${submission.id}:${input.action}:${input.expectedRevision}`,
    fingerprint: createTriageInputFingerprint({
      workspaceId: principal.directoryId,
      actorId: principal.userKey,
      teamId: entry.teamId,
      entryId: entry.id,
      requestAction: input,
    }),
  }
  const replay = await workItemDependencies.triage.getActionReceipt(
    principal.directoryId,
    entry.teamId,
    entry.id,
    idempotency,
  )
  if (replay) return { replayed: true }
  const tableName = getEnv('REQUEST_INTAKE_TABLE_NAME') ?? 'mukuroji-request-intake-local'
  if (action.action === 'duplicate') {
    const completedAt = duplicateMergedAt ?? new Date().toISOString()
    const triage = createTriageAcceptanceTransactionItems({
      tableName,
      entry,
      action,
      canonicalWorkItem: {
        teamId: duplicateCanonicalTeamId ?? entry.teamId,
        workItemId: action.canonicalWorkItemId,
        ...(duplicateCanonicalWorkItemTypeId
          ? { workItemTypeId: duplicateCanonicalWorkItemTypeId }
          : {}),
      },
      actorId: principal.userKey,
      now: completedAt,
      idempotency,
      mergeReceipt: {
        canonicalWorkItemId: action.canonicalWorkItemId,
        mergedSourceCount: 1,
        mergedCommentCount: duplicateContext?.snapshot.commentMetadataCount ?? 0,
        mergedAttachmentCount: duplicateContext?.snapshot.attachmentMetadataCount ?? 0,
        mergedWatcherCount: duplicateContext?.snapshot.watcherMetadataCount ?? 0,
        completedAt,
      },
    })
    return {
      replayed: false,
      contribution: {
        entry: triage.entry,
        transactItems: [...(duplicateContext?.transactItems ?? []), ...triage.transactItems],
      },
    }
  }
  const entryForAction = action.action === 'request-information'
    ? {
        ...entry,
        sourcePreview: {
          ...entry.sourcePreview,
          commentCount: entry.sourcePreview.commentCount + 1,
        },
      }
    : entry
  const contribution = createTriageActionTransactionItems({
    tableName,
    audit: {
      tableName: getConfiguredAuditTableName() ?? 'mukuroji-audit-events',
      retentionDays: getConfiguredAuditRetentionDays(),
    },
    entry: entryForAction,
    action,
    actorId: principal.userKey,
    now: new Date().toISOString(),
    idempotency,
    auditContext: createApiMutationContext(
      context,
      principal,
      input,
      createTriageActionAuditIdempotencyKey(entry.id, idempotency),
    ),
  })
  const referenceChecks = action.action === 'assign'
    ? await createTriageActionReferenceConditionChecks(
        principal.directoryId,
        entry.teamId,
        entry,
        action,
      )
    : []
  return {
    replayed: false,
    contribution: {
      entry: contribution.entry,
      transactItems: [...referenceChecks, ...contribution.transactItems],
    },
  }
}

/**
 * Creates a retention-safe Request conversion input without reading source answers.
 *
 * Routing metadata and explicit operator overrides remain available, but mapped title,
 * description, and custom fields cannot be copied after the source retention boundary.
 *
 * @param submission - Stored Request submission whose answers must be isolated.
 * @param overrides - Validated conversion options supplied by the operator.
 * @param workspaceCalendarPolicy - Workspace working calendar the new Work Item keeps.
 * @returns A Work Item input derived without retained source answers.
 */
function createRetentionSafeRequestWorkItemInput(
  submission: RequestSubmission,
  overrides: Extract<RequestSubmissionActionInput, { action: 'convert' }>,
  workspaceCalendarPolicy: WorkItemScheduleCalendarPolicy,
) {
  return createRequestWorkItemInput(
    { ...submission, answers: {} },
    {
      ...overrides,
      title: overrides.title?.trim() || 'Retained source',
    },
    workspaceCalendarPolicy,
  )
}

/**
 * Re-evaluates schedule permissions independently of the root route resource.
 *
 * @remarks
 * A schedule dependency graph may cross Team and Project boundaries. Enterprise route
 * authorization is intentionally bound to the root Work Item, so graph evaluation must derive a
 * separate principal from the authentication-time authoritative snapshot before checking each
 * server-owned endpoint.
 *
 * @param principal - Authenticated Workspace principal for the root schedule route.
 * @param minimumRole - Schedule permission required on every evaluated endpoint.
 * @returns Principal restricted to every currently authorized Team and Project for that permission.
 */
async function createWorkItemScheduleScopedPrincipal(
  principal: WorkspacePrincipal,
  minimumRole: Extract<ProjectRole, 'viewer' | 'member'>,
): Promise<WorkspacePrincipal> {
  const evaluation = principal.enterpriseAuthorizationEvaluation
  if (!evaluation || principal.isSystemAdmin) return principal

  const permission: EnterprisePermissionId = minimumRole === 'viewer'
    ? 'work-items.read'
    : 'work-items.write'
  const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(
    principal.directoryId,
    'ja',
  )
  const evaluateResource = (resource: EnterpriseAuthorizationResource) =>
    evaluateEnterpriseAccess({
      permission,
      principal: evaluation.principal,
      assignments: evaluation.assignments,
      customRoles: evaluation.snapshot.customRoles,
      groupMappings: evaluation.groupMappings,
      resource,
    }).allowed
  const enterpriseProjectAccesses: ProjectAccessEntry[] = []
  const enterpriseAuthorizedTeamIds: string[] = []
  const enterpriseTeamAccesses: EnterpriseTeamAccess[] = []

  for (const team of directory.teams) {
    if (evaluateResource({
      workspaceId: principal.directoryId,
      kind: 'team',
      targetId: team.id,
    })) {
      enterpriseAuthorizedTeamIds.push(team.id)
      enterpriseTeamAccesses.push({ teamId: team.id, permissions: [permission] })
    }
    for (const project of team.projects) {
      if (!evaluateResource({
        workspaceId: principal.directoryId,
        kind: 'project',
        targetId: project.id,
        parentTeamId: team.id,
      })) {
        continue
      }
      enterpriseProjectAccesses.push({
        projectId: project.id,
        teamId: team.id,
        role: minimumRole,
      })
    }
  }

  return {
    ...principal,
    enterpriseProjectAccesses,
    enterpriseAuthorizedTeamIds,
    enterpriseTeamAccesses,
    enterpriseRouteAuthorizedAtResource: false,
  }
}

/**
 * Reads the strict optional archived Work Item collection flag.
 *
 * @param value - Untrusted query value.
 * @returns Whether archived Work Items should be included; omitted values default to false.
 */
function readOptionalIncludeArchivedQuery(value: string | undefined) {
  if (value === undefined || value === 'false') return false
  if (value === 'true') return true
  throw new ProjectDataError(
    400,
    'InvalidWorkItemQuery',
    'includeArchived must be "true" or "false".',
  )
}

/** Reads an optional stable Work Item Type query filter. */
function readOptionalWorkItemTypeIdQuery(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === '') return undefined
  if (!/^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/iu.test(value.trim())) {
    throw new ProjectDataError(
      400,
      'InvalidWorkItemQuery',
      'workItemTypeId is invalid.',
    )
  }
  return value.trim()
}

/** Reads the Team-qualified Work Item Type filter accepted by Project aggregates. */
function readOptionalProjectWorkItemTypeIdQuery(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const normalized = value.trim()
  const keyParts = readSearchWorkItemTypeKey(normalized)
  if (
    !keyParts ||
    !/^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/iu.test(keyParts.workItemTypeId)
  ) {
    throw new ProjectDataError(
      400,
      'InvalidWorkItemQuery',
      'Project workItemTypeId must be a Team-qualified Work Item Type key.',
    )
  }
  return normalized
}

/** Reads the required stable Work Item Type identifier from a type-change preview request. */
function readRequiredWorkItemTypeId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/iu.test(value.trim())
  ) {
    throw new WorkItemConfigurationError(
      400,
      'InvalidWorkItemType',
      'targetWorkItemTypeId is invalid.',
    )
  }
  return value.trim()
}

async function authorizeRelationMutation(
  principal: WorkspacePrincipal,
  teamId: string,
  sourceWorkItemId: string,
  targetWorkItemId: string,
) {
  const context = await requireTeamPermission(principal, teamId, 'member')
  const [source, target] = await Promise.all([
    workItemDependencies.teamIssues.getTeamIssueDetail(principal.directoryId, teamId, sourceWorkItemId, {
      consistentIssueRead: true,
      includeEvents: false,
    }),
    workItemDependencies.teamIssues.getTeamIssueDetail(principal.directoryId, teamId, targetWorkItemId, {
      consistentIssueRead: true,
      includeEvents: false,
    }),
  ])
  requireAssignedProjectPermission(principal, context, source.issue.assignedProjectId, 'member')
  requireAssignedProjectPermission(principal, context, target.issue.assignedProjectId, 'member')
  return { source: source.issue, target: target.issue }
}

/**
 * Builds the notification details of one authorized relation endpoint.
 *
 * @param teamId - Team that owns the endpoint.
 * @param endpoint - Endpoint Work Item read during authorization.
 * @returns Details that let the relation audit event notify the endpoint's assignee.
 */
function toRelationNotificationEndpoint(
  teamId: string,
  endpoint: Pick<TeamIssueResponseItem, 'id' | 'title' | 'assigneeUserId' | 'assignedProjectId'>,
): WorkItemRelationNotificationEndpoint {
  return {
    assigneeMemberKey: endpoint.assigneeUserId,
    title: endpoint.title,
    deepLink: createTeamIssueDeepLink(teamId, endpoint.id),
    ...(endpoint.assignedProjectId ? { assignedProjectId: endpoint.assignedProjectId } : {}),
  }
}

/**
 * Authorizes every endpoint of a parent replacement and returns their consistent snapshots.
 *
 * @param principal - Current authenticated Workspace principal.
 * @param teamId - Team that owns every endpoint.
 * @param workItemIds - Child followed by the current and requested parents.
 * @returns Endpoint rows keyed by Work Item ID.
 */
async function authorizeParentReplacementEndpoints(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemIds: readonly string[],
) {
  const context = await requireTeamPermission(principal, teamId, 'member')
  const details = await Promise.all([...new Set(workItemIds)].map((workItemId) =>
    workItemDependencies.teamIssues.getTeamIssueDetail(principal.directoryId, teamId, workItemId, {
      consistentIssueRead: true,
      includeEvents: false,
    })
  ))
  for (const detail of details) {
    requireAssignedProjectPermission(principal, context, detail.issue.assignedProjectId, 'member')
  }
  return new Map(details.map((detail) => [detail.issue.id, detail.issue]))
}

/**
 * Creates the store fence for one authorized relation endpoint.
 *
 * @param endpoints - Authorized endpoint rows keyed by Work Item ID.
 * @param workItemId - Endpoint to fence.
 * @returns The endpoint snapshot passed to the relation store.
 */
function readParentReplacementEndpoint(
  endpoints: ReadonlyMap<string, TeamIssueResponseItem>,
  workItemId: string,
) {
  const endpoint = endpoints.get(workItemId)
  if (!endpoint) {
    throw new WorkItemConfigurationError(
      404,
      'WorkItemRelationEndpointNotFound',
      'A relation endpoint no longer exists.',
    )
  }
  return {
    workItemId,
    expectedRevision: endpoint.revision,
    ...(endpoint.assignedProjectId === undefined
      ? {}
      : { assignedProjectId: endpoint.assignedProjectId }),
  }
}

/** Relation target のみを入力順を保った bounded concurrency で取得します。 */
async function readRelationTargets(
  principal: WorkspacePrincipal,
  teamId: string,
  targetWorkItemIds: readonly string[],
) {
  const targets: Array<readonly [string, TeamIssueResponseItem]> = []

  for (
    let offset = 0;
    offset < targetWorkItemIds.length;
    offset += WORK_ITEM_RELATION_TARGET_READ_CONCURRENCY
  ) {
    const batch = targetWorkItemIds.slice(
      offset,
      offset + WORK_ITEM_RELATION_TARGET_READ_CONCURRENCY,
    )
    const batchTargets = await Promise.all(batch.map(async (targetWorkItemId) => {
      try {
        const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
          principal.directoryId,
          teamId,
          targetWorkItemId,
          { consistentIssueRead: true, includeEvents: false },
        )
        return [targetWorkItemId, detail.issue] as const
      } catch (error) {
        if (isTeamIssueNotFoundError(error)) {
          throw new WorkItemConfigurationError(
            503,
            'WorkItemRelationInconsistent',
            'A relation target Work Item is missing.',
          )
        }
        throw error
      }
    }))
    targets.push(...batchTargets)
  }

  return targets
}

async function filterVisibleWorkItemRelations(
  principal: WorkspacePrincipal,
  context: TeamPermissionContext,
  teamId: string,
  relations: readonly WorkItemRelation[],
) {
  if (relations.length === 0) {
    return []
  }

  const targetWorkItemIds = [...new Set(
    relations.map((relation) => relation.targetWorkItemId),
  )]
  const targets = await readRelationTargets(principal, teamId, targetWorkItemIds)
  const workItemsById = new Map(targets)

  return relations.filter((relation) => {
    const target = workItemsById.get(relation.targetWorkItemId)
    if (!target) {
      throw new WorkItemConfigurationError(
        503,
        'WorkItemRelationInconsistent',
        'A relation target Work Item is missing.',
      )
    }
    return canAccessAssignedProject(
      principal,
      context,
      target.assignedProjectId,
      'viewer',
    )
  })
}


/**
 * Verifies that a Team owns no active Planning scope or dependency endpoint.
 *
 * @param directoryId - Workspace whose Planning graph is checked.
 * @param teamId - Team being archived.
 * @returns Planning revision that must still hold in the archive transaction.
 */
async function requirePlanningTeamScopeIsUnused(directoryId: string, teamId: string) {
  const authorizationState = await workItemDependencies.planning.getAuthorizationState(directoryId)
  const scopedEntity = authorizationState.entities.find((entity) =>
    !entity.archivedAt && entity.teamId === teamId
  )
  const scopedLink = authorizationState.workItemLinks.find((link) => link.teamId === teamId)
  const scopedDependency = authorizationState.workItemDependencies.find((dependency) =>
    dependency.predecessor.teamId === teamId || dependency.successor.teamId === teamId
  )
  if (scopedEntity || scopedLink || scopedDependency) {
    throw new WorkspaceAccessError(
      409,
      'PlanningTeamScopeInUse',
      'Move or archive active Planning entities and remove Work Item links and dependencies before archiving this Team.',
    )
  }
  return authorizationState.revision
}

/**
 * Verifies that a Project owns no active Planning scope or dependency endpoint assignment.
 *
 * The returned Work Item revisions close the race between the canonical assignment reads and
 * the directory archive transaction. Planning's global revision separately serializes graph
 * mutations with the archive.
 *
 * @param directoryId - Workspace whose Planning graph and Work Items are checked.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project being archived.
 * @returns Planning and canonical Work Item revisions required by the archive transaction.
 */
async function requirePlanningProjectScopeIsUnused(
  directoryId: string,
  teamId: string,
  projectId: string,
) {
  const authorizationState = await workItemDependencies.planning.getAuthorizationState(directoryId)
  const scopedEntity = authorizationState.entities.find(
    (entity) =>
      !entity.archivedAt && entity.teamId === teamId && entity.projectId === projectId,
  )
  const scopedLink = authorizationState.workItemLinks.find(
    (link) => link.teamId === teamId && link.projectId === projectId,
  )
  if (scopedEntity || scopedLink) {
    throw new WorkspaceAccessError(
      409,
      'PlanningProjectScopeInUse',
      'Move or archive active Planning entities and remove Work Item links before archiving this Project.',
    )
  }

  const endpointByKey = new Map<string, { teamId: string; workItemId: string }>()
  for (const dependency of authorizationState.workItemDependencies) {
    for (const endpoint of [dependency.predecessor, dependency.successor]) {
      if (endpoint.teamId !== teamId) continue
      endpointByKey.set(createWorkItemDependencyKey(endpoint), endpoint)
    }
  }
  const endpoints = [...endpointByKey.values()].sort((left, right) =>
    createWorkItemDependencyKey(left).localeCompare(createWorkItemDependencyKey(right))
  )
  if (endpoints.length > PROJECT_ARCHIVE_DEPENDENCY_ENDPOINT_LIMIT) {
    throw new WorkspaceAccessError(
      413,
      'PlanningProjectScopeDependencyLimitExceeded',
      'The Project has too many dependency endpoints to archive atomically.',
    )
  }

  const workItemRevisionGuards: ProjectArchiveWorkItemRevisionGuard[] = await Promise.all(
    endpoints.map(async (endpoint) => {
      let detail: TeamIssueDetailResponse
      try {
        detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
          directoryId,
          endpoint.teamId,
          endpoint.workItemId,
          { consistentIssueRead: true, includeEvents: false },
        )
      } catch (error) {
        if (!isTeamIssueNotFoundError(error)) throw error
        throw new WorkspaceAccessError(
          409,
          'PlanningProjectScopeInUse',
          'Remove unresolved Work Item dependencies before archiving this Project.',
        )
      }
      if (detail.issue.assignedProjectId === projectId) {
        throw new WorkspaceAccessError(
          409,
          'PlanningProjectScopeInUse',
          'Move dependency Work Items to another Project or remove their dependencies before archiving this Project.',
        )
      }
      return {
        teamId: endpoint.teamId,
        workItemId: endpoint.workItemId,
        expectedRevision: detail.issue.revision,
      }
    }),
  )
  return {
    expectedPlanningRevision: authorizationState.revision,
    workItemRevisionGuards,
  }
}

/**
 * Adds the source requester's completion notification to an approval that completes a Work Item
 * made from a request, so the notice does not depend on how the Work Item was completed.
 *
 * @param principal - Member deciding the approval.
 * @param teamId - Team that owns the Work Item.
 * @param workItem - Work Item before the decision.
 * @param transition - Resolved completion transition.
 * @param correlationId - Correlation ID of the approval decision, so the notice can be traced.
 * @returns The transition, with the notification items when the Work Item becomes completed.
 */
async function addSourceRequesterCompletionNotice(
  principal: WorkspacePrincipal,
  teamId: string,
  workItem: ReturnType<typeof requireCanonicalFileProofingWorkItem>,
  transition: FileApprovalCompletionTransition,
  correlationId: string | undefined,
): Promise<FileApprovalCompletionTransition> {
  const createItems = workItemDependencies.teamIssues.createSourceRequesterCompletionTransactionItems
  if (
    !createItems ||
    !workItem.sourceRequestId ||
    workItem.statusCategory === 'completed' ||
    transition.statusCategory !== 'completed'
  ) {
    return transition
  }
  const items = await createItems.call(workItemDependencies.teamIssues, {
    directoryId: principal.directoryId,
    teamId,
    issueId: workItem.id,
    nextRevision: transition.expectedRevision + 1,
    actorUserId: principal.userKey,
    occurredAt: new Date().toISOString(),
    ...(correlationId ? { correlationId } : {}),
  })
  return items.length > 0 ? { ...transition, completionSideEffectItems: items } : transition
}

/** Approval 作成後に削除・無効化された遷移先を decision conflict として扱います。 */
async function resolveFileApprovalCompletionTransitionForDecision(
  directoryId: string,
  teamId: string,
  workItem: ReturnType<typeof requireCanonicalFileProofingWorkItem>,
  completionTransition: string,
  decider: WorkflowRulePrincipal,
): Promise<FileApprovalCompletionTransition | undefined> {
  try {
    return await resolveFileApprovalCompletionTransition(
      directoryId,
      teamId,
      workItem,
      completionTransition,
      decider,
    )
  } catch (error) {
    if (
      error instanceof FileProofingError &&
      (error.code === 'InvalidWorkflowStatus' || error.code === 'WorkflowTransitionDenied')
    ) {
      return undefined
    }
    throw error
  }
}

/**
 * Builds the permission flags returned with one curated-context page.
 *
 * @param principal - Current authenticated Workspace principal.
 * @param context - Current Team and Project authorization snapshot.
 * @param issue - Current canonical Work Item snapshot.
 * @returns Server-derived curated-context capabilities.
 */
function createCuratedContextCapabilities(
  principal: WorkspacePrincipal,
  context: TeamPermissionContext,
  issue: TeamIssueResponseItem,
): CuratedContextCapabilities {
  const canWrite = canWriteTeamIssue(principal, context, issue.assignedProjectId)
  const canAcceptResolution = principal.workspaceRole !== 'guest' && (
    canManageTeamIssueCollaboration(
      principal,
      context,
      issue.assignedProjectId,
    ) || issue.assigneeUserId === principal.userKey
  )
  return {
    canCreate: canWrite,
    canEdit: canWrite,
    canReplace: canWrite,
    // Root authors are added per thread by the Web UI and rechecked by the mutation.
    canAcceptResolution,
  }
}

/**
 * Reads and validates the create payload for one curated-context item.
 *
 * @param value - Untrusted JSON request body.
 * @returns Validated shared create request.
 */
function readCreateCuratedContextItemRequest(
  value: unknown,
): CreateCuratedContextItemRequest {
  if (!isRecord(value)) {
    throw invalidCuratedContextInput('Curated context request body must be an object.')
  }
  const mentionMemberKeys = Object.hasOwn(value, 'mentionMemberKeys')
    ? readCommentMentionMemberKeys(value.mentionMemberKeys)
    : undefined
  const source = value.source === undefined
    ? undefined
    : readCuratedContextSource(value.source)
  const supersedesItemId = value.supersedesItemId === undefined
    ? undefined
    : readCuratedContextIdentifier(value.supersedesItemId, 'Superseded context item ID')
  return {
    kind: readCuratedContextKind(value.kind),
    title: readCuratedContextText(
      value.title,
      'Curated context title',
      COLLABORATION_CONTEXT_TITLE_MAX_LENGTH,
    ),
    body: readCuratedContextText(
      value.body,
      'Curated context body',
      COLLABORATION_CONTEXT_BODY_MAX_LENGTH,
    ),
    ...(source ? { source } : {}),
    ...(mentionMemberKeys ? { mentionMemberKeys } : {}),
    ...(supersedesItemId ? { supersedesItemId } : {}),
  }
}

/**
 * Reads and validates a revision-fenced curated-context update payload.
 *
 * @param value - Untrusted JSON request body.
 * @returns Validated shared update request.
 */
function readUpdateCuratedContextItemRequest(
  value: unknown,
): UpdateCuratedContextItemRequest {
  if (!isRecord(value)) {
    throw invalidCuratedContextInput('Curated context request body must be an object.')
  }
  const hasKind = Object.hasOwn(value, 'kind')
  const hasState = Object.hasOwn(value, 'state')
  const hasTitle = Object.hasOwn(value, 'title')
  const hasBody = Object.hasOwn(value, 'body')
  const hasSource = Object.hasOwn(value, 'source')
  const hasMentions = Object.hasOwn(value, 'mentionMemberKeys')
  if (hasSource) {
    throw invalidCuratedContextInput(
      'Use atomic replacement to change curated context source evidence.',
    )
  }
  if (!hasKind && !hasState && !hasTitle && !hasBody && !hasMentions) {
    throw invalidCuratedContextInput('At least one curated context field must be updated.')
  }
  return {
    expectedRevision: readCuratedContextRevision(value.expectedRevision, 'Expected context revision'),
    ...(hasKind ? { kind: readCuratedContextKind(value.kind) } : {}),
    ...(hasState ? { state: readCuratedContextState(value.state) } : {}),
    ...(hasTitle
      ? {
          title: readCuratedContextText(
            value.title,
            'Curated context title',
            COLLABORATION_CONTEXT_TITLE_MAX_LENGTH,
          ),
        }
      : {}),
    ...(hasBody
      ? {
          body: readCuratedContextText(
            value.body,
            'Curated context body',
            COLLABORATION_CONTEXT_BODY_MAX_LENGTH,
          ),
        }
      : {}),
    ...(hasMentions
      ? { mentionMemberKeys: readCommentMentionMemberKeys(value.mentionMemberKeys) }
      : {}),
  }
}

/**
 * Parses provenance fields without trusting the client-provided source snapshot.
 *
 * @param value - Untrusted source payload.
 * @returns Structurally validated source locator and requested quote.
 */
function readCuratedContextSource(value: unknown): CuratedContextSource {
  if (!isRecord(value)) {
    throw invalidCuratedContextInput('Curated context source must be an object.')
  }
  const kind = readCuratedContextSourceKind(value.kind)
  const originalBody = value.originalBody === undefined
    ? undefined
    : readCuratedContextText(
        value.originalBody,
        'Curated source original body',
        COLLABORATION_CONTEXT_BODY_MAX_LENGTH,
      )
  const availabilityReason = value.availabilityReason === undefined
    ? undefined
    : readCuratedContextText(value.availabilityReason, 'Curated source availability reason', 1_000)
  return {
    kind,
    sourceId: readCuratedContextIdentifier(value.sourceId, 'Curated source ID'),
    ...(value.containerId === undefined
      ? {}
      : { containerId: readCuratedContextIdentifier(value.containerId, 'Curated source container ID') }),
    ...(originalBody ? { originalBody } : {}),
    ...(value.quote === undefined ? {} : { quote: readCuratedContextQuote(value.quote) }),
    ...(value.permalink === undefined
      ? {}
      : { permalink: readCuratedContextText(value.permalink, 'Curated source permalink', 2_000) }),
    ...(value.actor === undefined ? {} : { actor: readCuratedContextActorSnapshot(value.actor) }),
    occurredAt: readCuratedContextText(value.occurredAt, 'Curated source timestamp', 128),
    ...(value.capturedRevision === undefined
      ? {}
      : { capturedRevision: readCuratedContextSourceRevision(value.capturedRevision) }),
    ...(value.currentRevision === undefined
      ? {}
      : { currentRevision: readCuratedContextSourceRevision(value.currentRevision) }),
    availability: readCuratedContextAvailability(value.availability),
    ...(availabilityReason ? { availabilityReason } : {}),
  }
}

/** Permission-checked source snapshot plus any server-only transaction fence. */
type ResolvedCuratedContextSource = {
  /** Canonical provenance captured from the current source of truth. */
  source: CuratedContextSource
  /** Document authorization generations that must remain current at commit time. */
  documentAuthorizationSnapshot?: CuratedContextDocumentSourceAuthorizationSnapshot
  /** Activity retention deadline that must remain valid at commit time. */
  activityAuthorizationSnapshot?: CuratedContextActivitySourceAuthorizationSnapshot
}

/**
 * Resolves a client source locator to a server-owned provenance snapshot.
 *
 * @param principal - Current authenticated Workspace principal.
 * @param teamId - Owning Team identifier.
 * @param issueId - Owning Work Item identifier.
 * @param entityKey - Canonical collaboration entity key.
 * @param requested - Validated but untrusted source locator.
 * @returns Permission-checked provenance captured from the current source of truth.
 */
async function resolveCuratedContextSource(
  principal: WorkspacePrincipal,
  teamId: string,
  issueId: string,
  entityKey: string,
  requested: CuratedContextSource,
): Promise<ResolvedCuratedContextSource> {
  if (requested.kind === 'external-chat') {
    throw new CollaborationError(
      503,
      'ExternalChatSourceUnavailable',
      'External chat source capture is unavailable until a permission-gated provider is configured.',
    )
  }

  if (requested.kind === 'comment') {
    const comment = await workItemDependencies.collaboration.getCommentSnapshot({
      entityKey,
      commentId: requested.sourceId,
    })
    if (!comment || comment.deletedAt) {
      throw new CollaborationError(
        409,
        'CuratedContextSourceUnavailable',
        'The selected comment is no longer available.',
      )
    }
    const originalBody = captureCuratedContextSourceBody(comment.bodyMarkdown)
    return {
      source: {
        kind: 'comment',
        sourceId: comment.id,
        containerId: comment.rootCommentId,
        originalBody,
        ...(requested.quote
          ? { quote: resolveCuratedContextQuote(comment.bodyMarkdown, originalBody, requested.quote) }
          : {}),
        permalink: `${createTeamIssueDeepLink(teamId, issueId)}` +
          `&commentId=${encodeURIComponent(comment.id)}` +
          `&rootCommentId=${encodeURIComponent(comment.rootCommentId)}`,
        actor: await resolveCuratedContextMemberActor(principal.directoryId, comment.authorMemberKey),
        occurredAt: comment.createdAt,
        capturedRevision: comment.version,
        currentRevision: comment.version,
        availability: 'available',
      },
    }
  }

  if (requested.kind === 'document') {
    const searchContext = await createWorkspaceSearchContext(principal)
    const authorizationRevisionBefore =
      await workItemDependencies.documents.getAuthorizationRevision(
        principal.directoryId,
      )
    const document = await workItemDependencies.documents.get({
        workspaceId: principal.directoryId,
        documentId: requested.sourceId,
        access: searchContext.documentAccess,
      }).catch((error: unknown) => {
      if (error instanceof DocumentError && (error.status === 403 || error.status === 404)) {
        throw new CollaborationError(
          404,
          'CuratedContextSourceUnavailable',
          'The selected document is not available to the current viewer.',
          { cause: error },
        )
      }
      throw error
    })
    const authorizationRevisionAfter =
      await workItemDependencies.documents.getAuthorizationRevision(
        principal.directoryId,
      )
    if (authorizationRevisionBefore !== authorizationRevisionAfter) {
      throw new CollaborationError(
        409,
        'CuratedContextSourceAuthorizationChanged',
        'Document authorization changed while reading the source. Reload and try again.',
      )
    }
    const fullBody = createDocumentWorkspaceSearchBody(document)
    const originalBody = captureCuratedContextSourceBody(fullBody)
    return {
      source: {
        kind: 'document',
        sourceId: document.id,
        containerId: document.id,
        ...(originalBody ? { originalBody } : {}),
        ...(requested.quote
          ? { quote: resolveCuratedContextQuote(fullBody, originalBody, requested.quote) }
          : {}),
        permalink: `/documents/${encodeURIComponent(document.id)}`,
        actor: await resolveCuratedContextMemberActor(
          principal.directoryId,
          document.updatedByUserId,
        ),
        occurredAt: document.updatedAt,
        capturedRevision: document.revision,
        currentRevision: document.revision,
        availability: 'available',
      },
      documentAuthorizationSnapshot: {
        sourceId: document.id,
        documentRevision: document.revision,
        documentAuthorizationRevision: authorizationRevisionAfter,
        ...(searchContext.documentAccess.authorizationSnapshots?.[0]?.workspaceMemberKey === undefined
          ? {}
          : {
              workspaceMemberKey:
                searchContext.documentAccess.authorizationSnapshots[0].workspaceMemberKey,
              workspaceMemberVersion:
                searchContext.documentAccess.authorizationSnapshots[0].workspaceMemberVersion,
            }),
        ...(searchContext.documentAccess.authorizationSnapshots?.[0]?.planningRevision === undefined
          ? {}
          : {
              planningRevision:
                searchContext.documentAccess.authorizationSnapshots[0].planningRevision,
            }),
        ...(searchContext.documentAccess.authorizationSnapshots?.[0]?.enterpriseControlRevision === undefined
          ? {}
          : {
              enterpriseControlRevision:
                searchContext.documentAccess.authorizationSnapshots[0].enterpriseControlRevision,
            }),
      },
    }
  }

  const event = await workspaceDependencies.auditEvents.getEvent(
    principal.directoryId,
    requested.sourceId,
  )
  if (
    !event ||
    isExpiredCuratedContextAuditEvent(event) ||
    event.entity.type !== 'work-item' ||
    event.entity.id !== createTeamIssueAuditEntityId(teamId, issueId)
  ) {
    throw new CollaborationError(
      404,
      'CuratedContextSourceNotFound',
      'The selected activity event was not found in this Work Item.',
    )
  }
  const eventBody = event.summary?.trim() || event.eventType
  const originalBody = captureCuratedContextSourceBody(eventBody)
  return {
    source: {
      kind: 'activity',
      sourceId: event.eventId,
      containerId: event.entity.id,
      originalBody,
      ...(requested.quote
        ? { quote: resolveCuratedContextQuote(eventBody, originalBody, requested.quote) }
        : {}),
      permalink: `${createTeamIssueDeepLink(teamId, issueId)}` +
        `&collaborationTab=activity&activityEventId=${encodeURIComponent(event.eventId)}`,
      actor: {
        id: event.actor.id,
        displayName: event.actor.displayName?.trim() || event.actor.id,
      },
      occurredAt: event.occurredAt,
      availability: 'available',
    },
    activityAuthorizationSnapshot: {
      sourceId: event.eventId,
      ...(event.expiresAt === undefined ? {} : { expiresAt: event.expiresAt }),
    },
  }
}

/**
 * Reconciles one mutation response through the same permission-safe source overlay as reads.
 *
 * @param principal - Current authenticated Workspace principal.
 * @param teamId - Owning Team identifier.
 * @param issueId - Owning Work Item identifier.
 * @param entityKey - Canonical collaboration entity key.
 * @param item - Canonical item returned by the collaboration store.
 * @param initialAssignedProjectId - Project assignment observed before the mutation.
 * @param accessToken - Access token used to re-resolve Enterprise authorization before return.
 * @param context - Current route context used by the authentication refresh.
 * @returns A permission-safe item for the current viewer.
 */
async function requirePermissionSafeCuratedContextItem(
  principal: WorkspacePrincipal,
  teamId: string,
  issueId: string,
  entityKey: string,
  item: CuratedContextItem,
  initialAssignedProjectId: string | undefined,
  accessToken: string,
  context: Context,
): Promise<CuratedContextItem> {
  const currentPrincipal = await assertCuratedContextScopeUnchanged(
    principal,
    teamId,
    issueId,
    'member',
    initialAssignedProjectId,
    accessToken,
    context,
  )
  const [reconciled] = await reconcileCuratedContextSourcesForViewer(
    currentPrincipal,
    teamId,
    issueId,
    entityKey,
    [item],
  )
  if (!reconciled) {
    throw new CollaborationError(
      503,
      'InvalidCollaborationRecord',
      'Curated context response could not be reconciled.',
    )
  }
  await assertCuratedContextScopeUnchanged(
    currentPrincipal,
    teamId,
    issueId,
    'member',
    initialAssignedProjectId,
    accessToken,
    context,
  )
  return reconciled
}

/**
 * Reconciles page sources against current permission-aware source state in bounded batches.
 *
 * @param principal - Current authenticated Workspace principal.
 * @param teamId - Owning Team identifier.
 * @param issueId - Owning Work Item identifier.
 * @param entityKey - Canonical collaboration entity key.
 * @param items - Captured curated-context snapshots.
 * @returns Items with current availability overlaid while retained provenance is preserved.
 */
async function reconcileCuratedContextSourcesForViewer(
  principal: WorkspacePrincipal,
  teamId: string,
  issueId: string,
  entityKey: string,
  items: CuratedContextItem[],
) {
  const containsDocumentSource = items.some((item) => item.source?.kind === 'document')
  const authorizationAttempts = containsDocumentSource ? 2 : 1
  for (let attempt = 0; attempt < authorizationAttempts; attempt += 1) {
    const searchContext = containsDocumentSource
      ? await createWorkspaceSearchContext(principal, {
          includeDocumentAuthorizationRevision: true,
        })
      : undefined
    const documentAccess = searchContext?.documentAccess
    const reconciled: CuratedContextItem[] = []
    const concurrency = 8
    for (let offset = 0; offset < items.length; offset += concurrency) {
      const page = items.slice(offset, offset + concurrency)
      reconciled.push(...await Promise.all(page.map((item) =>
        reconcileCuratedContextSourceForViewer(
          principal,
          teamId,
          issueId,
          entityKey,
          item,
          documentAccess,
        )
      )))
    }

    if (
      !searchContext ||
      await isWorkspaceSearchAuthorizationCurrent(
        principal.directoryId,
        searchContext.planningRevision,
        searchContext.documentAuthorizationRevision,
        searchContext.documentAccess,
      )
    ) {
      return reconciled
    }
  }

  throw new CollaborationError(
    409,
    'CuratedContextSourceAuthorizationChanged',
    'Document authorization changed while reading curated context sources. Reload and try again.',
  )
}

/**
 * Overlays one context item's current source availability without replacing captured evidence.
 *
 * @param principal - Current authenticated Workspace principal.
 * @param teamId - Owning Team identifier.
 * @param issueId - Owning Work Item identifier.
 * @param entityKey - Canonical collaboration entity key.
 * @param item - Captured curated-context item.
 * @param documentAccess - Current viewer document authorization context when needed.
 * @returns Context item with a permission-safe current availability overlay.
 */
async function reconcileCuratedContextSourceForViewer(
  principal: WorkspacePrincipal,
  teamId: string,
  issueId: string,
  entityKey: string,
  item: CuratedContextItem,
  documentAccess: DocumentAccessContext | undefined,
): Promise<CuratedContextItem> {
  const source = item.source
  if (!source) return item

  if (source.kind === 'external-chat') {
    const retainedAvailability = source.availability === 'retention-expired' ||
      source.availability === 'deleted'
      ? source.availability
      : 'permission-lost'
    return {
      ...item,
      source: overlayCuratedContextSourceAvailability(
        source,
        retainedAvailability,
        source.currentRevision,
        retainedAvailability === 'permission-lost'
          ? 'Current external chat access cannot be verified because no permission-gated provider is configured.'
          : source.availabilityReason,
        true,
      ),
    }
  }

  if (source.kind === 'comment') {
    const comment = await workItemDependencies.collaboration.getCommentSnapshot({
      entityKey,
      commentId: source.sourceId,
    })
    if (!comment) {
      return {
        ...item,
        source: overlayCuratedContextSourceAvailability(
          source,
          'deleted',
          source.currentRevision,
          'The source comment is no longer present; captured provenance remains available.',
        ),
      }
    }
    if (comment.deletedAt) {
      return {
        ...item,
        source: overlayCuratedContextSourceAvailability(
          source,
          'deleted',
          comment.version,
          'The source comment was deleted after this provenance was captured.',
        ),
      }
    }
    const bodyWasEdited = source.originalBody === undefined
      ? !sourceRevisionMatches(source.capturedRevision, comment.version)
      : source.originalBody !== captureCuratedContextSourceBody(comment.bodyMarkdown)
    const availability = bodyWasEdited ? 'edited' : 'available'
    return {
      ...item,
      source: overlayCuratedContextSourceAvailability(
        source,
        availability,
        comment.version,
        availability === 'edited'
          ? 'The source comment was edited after this provenance was captured.'
          : undefined,
      ),
    }
  }

  if (source.kind === 'document') {
    if (!documentAccess) {
      return {
        ...item,
        source: overlayCuratedContextSourceAvailability(
          source,
          'permission-lost',
          source.currentRevision,
          'Current document access could not be verified.',
        ),
      }
    }
    try {
      const document = await workItemDependencies.documents.get({
        workspaceId: principal.directoryId,
        documentId: source.sourceId,
        access: documentAccess,
        includeArchived: true,
      })
      const availability = document.archivedAt
        ? 'deleted'
        : sourceRevisionMatches(source.capturedRevision, document.revision)
          ? 'available'
          : 'edited'
      return {
        ...item,
        source: overlayCuratedContextSourceAvailability(
          source,
          availability,
          document.revision,
          availability === 'deleted'
            ? 'The source document was archived after this provenance was captured.'
            : availability === 'edited'
              ? 'The source document changed after this provenance was captured.'
              : undefined,
        ),
      }
    } catch (error) {
      if (!(error instanceof DocumentError) || (error.status !== 403 && error.status !== 404)) {
        throw error
      }
      const availability = error.status === 403
        ? 'permission-lost'
        : isCuratedContextDocumentRetentionError(error)
          ? 'retention-expired'
          : 'deleted'
      return {
        ...item,
        source: overlayCuratedContextSourceAvailability(
          source,
          availability,
          source.currentRevision,
          availability === 'permission-lost'
            ? 'The current viewer no longer has permission to open the source document.'
            : availability === 'retention-expired'
              ? 'The source document is no longer available under its retention policy.'
              : 'The source document was deleted or archived after this provenance was captured.',
          true,
        ),
      }
    }
  }

  const event = await workspaceDependencies.auditEvents.getEvent(
    principal.directoryId,
    source.sourceId,
  )
  const expectedEntityId = createTeamIssueAuditEntityId(teamId, issueId)
  if (!event) {
    return {
      ...item,
      source: overlayCuratedContextSourceAvailability(
        source,
        'retention-expired',
        source.currentRevision,
        'The source activity event is no longer available under audit retention.',
        true,
      ),
    }
  }
  if (isExpiredCuratedContextAuditEvent(event)) {
    return {
      ...item,
      source: overlayCuratedContextSourceAvailability(
        source,
        'retention-expired',
        source.currentRevision,
        'The source activity event is no longer available under audit retention.',
        true,
      ),
    }
  }
  if (event.entity.type !== 'work-item' || event.entity.id !== expectedEntityId) {
    return {
      ...item,
      source: overlayCuratedContextSourceAvailability(
        source,
        'deleted',
        source.currentRevision,
        'The source activity event no longer belongs to this Work Item.',
      ),
    }
  }
  return {
    ...item,
    source: overlayCuratedContextSourceAvailability(
      source,
      'available',
      source.currentRevision,
      undefined,
    ),
  }
}

/**
 * Treats an audit row as unavailable as soon as its retention TTL is reached.
 *
 * DynamoDB may retain expired rows briefly after their TTL, so callers must not
 * rely on physical deletion to enforce the audit retention boundary.
 *
 * @param event - Audit event returned by the strongly scoped store read.
 * @param nowEpochSeconds - Current epoch seconds used for deterministic tests.
 * @returns Whether the audit event is outside its retention window.
 */
function isExpiredCuratedContextAuditEvent(
  event: { /** DynamoDB TTL epoch seconds. */ expiresAt?: number },
  nowEpochSeconds = Math.floor(Date.now() / 1_000),
) {
  return event.expiresAt !== undefined && event.expiresAt <= nowEpochSeconds
}

/**
 * Applies current availability fields while preserving every captured provenance field.
 *
 * @param source - Captured provenance snapshot.
 * @param availability - Current permission-aware availability.
 * @param currentRevision - Latest observed source-native revision.
 * @param reason - Safe explanation for an edited or unavailable source.
 * @param redactSensitive - Whether source text and navigation must be omitted even when the availability label is retained.
 * @returns Provenance with current availability overlaid.
 */
function overlayCuratedContextSourceAvailability(
  source: CuratedContextSource,
  availability: CuratedContextSource['availability'],
  currentRevision: CuratedContextSource['currentRevision'],
  reason: string | undefined,
  redactSensitive = availability === 'permission-lost',
): CuratedContextSource {
  const overlaid: CuratedContextSource = {
    ...source,
    availability,
    ...(currentRevision === undefined ? {} : { currentRevision }),
    ...(reason ? { availabilityReason: reason } : {}),
  }
  if (!redactSensitive) return overlaid
  return {
    kind: overlaid.kind,
    sourceId: overlaid.sourceId,
    ...(overlaid.containerId ? { containerId: overlaid.containerId } : {}),
    ...(overlaid.actor ? { actor: overlaid.actor } : {}),
    occurredAt: overlaid.occurredAt,
    ...(overlaid.capturedRevision === undefined
      ? {}
      : { capturedRevision: overlaid.capturedRevision }),
    ...(overlaid.currentRevision === undefined
      ? {}
      : { currentRevision: overlaid.currentRevision }),
    availability: overlaid.availability,
    ...(reason ? { availabilityReason: reason } : {}),
  }
}

/**
 * Compares source-native revisions without conflating absent and zero revisions.
 *
 * @param captured - Revision retained at capture time.
 * @param current - Latest observed revision.
 * @returns Whether both revisions represent the same source snapshot.
 */
function sourceRevisionMatches(
  captured: CuratedContextSource['capturedRevision'],
  current: string | number,
) {
  return captured !== undefined && String(captured) === String(current)
}

/**
 * Resolves one retained member identity without requiring the member to remain active.
 *
 * @param workspaceId - Canonical Workspace identifier.
 * @param memberKey - Stable Workspace member key.
 * @returns Display-safe actor snapshot.
 */
async function resolveCuratedContextMemberActor(
  workspaceId: string,
  memberKey: string,
): Promise<CuratedContextActorSnapshot> {
  const member = await workspaceDependencies.workspaceAccess.getActiveMember(workspaceId, memberKey)
  return {
    id: memberKey,
    displayName: member?.name?.trim() || member?.email || memberKey,
  }
}

/**
 * Retains a bounded original source body inside one DynamoDB context snapshot.
 *
 * @param body - Current permission-checked source text.
 * @returns Bounded captured source text.
 */
function captureCuratedContextSourceBody(body: string) {
  const bounded = body.slice(0, COLLABORATION_CONTEXT_BODY_MAX_LENGTH)
  const lastCodeUnit = bounded.charCodeAt(bounded.length - 1)
  return lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff
    ? bounded.slice(0, -1)
    : bounded
}

/** Stable Documents error codes that indicate a retention boundary. */
const curatedContextDocumentRetentionErrorCodes = new Set([
  'DocumentRetentionExpired',
  'DocumentVersionRetentionExpired',
])

/**
 * Distinguishes a retention-specific Documents failure from a deleted/missing source.
 *
 * @param error - Documents error returned while rehydrating a source.
 * @returns Whether the error is an explicit retention failure.
 */
function isCuratedContextDocumentRetentionError(error: DocumentError): boolean {
  return curatedContextDocumentRetentionErrorCodes.has(error.code)
}

/**
 * Verifies a requested quote against current source text and derives retained offsets.
 *
 * @param fullBody - Full current source body used for validation.
 * @param capturedBody - Bounded body retained in the provenance snapshot.
 * @param requested - Client-selected quote and optional range.
 * @returns Server-verified quote snapshot.
 */
function resolveCuratedContextQuote(
  fullBody: string,
  capturedBody: string,
  requested: CuratedContextQuote,
): CuratedContextQuote {
  const hintedStart = 'startOffset' in requested ? requested.startOffset : undefined
  const hintedEnd = 'endOffset' in requested ? requested.endOffset : undefined
  const hintedRangeMatches = hintedStart !== undefined &&
    hintedEnd !== undefined &&
    Number.isSafeInteger(hintedStart) &&
    Number.isSafeInteger(hintedEnd) &&
    hintedStart >= 0 &&
    hintedEnd === hintedStart + requested.text.length &&
    fullBody.slice(hintedStart, hintedEnd) === requested.text
  let startOffset: number
  if (hintedRangeMatches && hintedStart !== undefined) {
    startOffset = hintedStart
  } else {
    startOffset = fullBody.indexOf(requested.text)
    if (startOffset >= 0 && fullBody.indexOf(requested.text, startOffset + 1) >= 0) {
      throw invalidCuratedContextInput(
        'Curated source quote occurs multiple times; select an exact range.',
      )
    }
  }
  if (startOffset < 0) {
    throw invalidCuratedContextInput('Curated source quote no longer matches the source.')
  }
  const endOffset = startOffset + requested.text.length
  if (endOffset > capturedBody.length) {
    throw invalidCuratedContextInput('Curated source quote is outside the retained source range.')
  }
  return {
    text: requested.text,
    startOffset,
    endOffset,
  }
}

/**
 * Reads a provenance quote from an untrusted JSON object.
 *
 * @param value - Untrusted quote payload.
 * @returns Validated quote payload.
 */
function readCuratedContextQuote(value: unknown): CuratedContextQuote {
  if (!isRecord(value)) {
    throw invalidCuratedContextInput('Curated source quote must be an object.')
  }
  const startOffset = readOptionalCuratedContextOffset(value.startOffset, 'Quote start offset')
  const endOffset = readOptionalCuratedContextOffset(value.endOffset, 'Quote end offset')
  if ((startOffset === undefined) !== (endOffset === undefined)) {
    throw invalidCuratedContextInput(
      'Quote start and end offsets must be provided together.',
    )
  }
  return {
    text: readCuratedContextQuoteText(
      value.text,
      'Curated source quote',
      COLLABORATION_CONTEXT_BODY_MAX_LENGTH,
    ),
    ...(startOffset === undefined || endOffset === undefined
      ? {}
      : { startOffset, endOffset }),
  }
}

/**
 * Validates quote text without normalizing its whitespace.
 *
 * @param value - Untrusted quote text.
 * @param label - Safe validation label.
 * @param maximumLength - Maximum UTF-16 length.
 * @returns Exact quote text selected by the curator.
 */
function readCuratedContextQuoteText(
  value: unknown,
  label: string,
  maximumLength: number,
) {
  if (typeof value !== 'string') {
    throw invalidCuratedContextInput(`${label} must be text.`)
  }
  if (!value || value.length > maximumLength || hasCuratedContextUnsafeControlCharacters(value)) {
    throw invalidCuratedContextInput(`${label} is empty or too long.`)
  }
  return value
}

/**
 * Detects non-printing control characters that cannot be retained in a quote.
 *
 * @param value - Candidate quote text.
 * @returns Whether the text contains a disallowed control character.
 */
function hasCuratedContextUnsafeControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    ) {
      return true
    }
  }
  return false
}

/**
 * Reads a display-safe actor snapshot from an untrusted source payload.
 *
 * @param value - Untrusted actor payload.
 * @returns Validated actor snapshot.
 */
function readCuratedContextActorSnapshot(value: unknown): CuratedContextActorSnapshot {
  if (!isRecord(value)) {
    throw invalidCuratedContextInput('Curated source actor must be an object.')
  }
  return {
    id: readCuratedContextIdentifier(value.id, 'Curated source actor ID'),
    displayName: readCuratedContextText(value.displayName, 'Curated source actor name', 500),
    ...(value.avatarUrl === undefined
      ? {}
      : { avatarUrl: readCuratedContextText(value.avatarUrl, 'Curated source actor avatar', 2_000) }),
  }
}

/**
 * Reads one optional non-negative quote offset.
 *
 * @param value - Untrusted offset.
 * @param label - Safe validation label.
 * @returns Validated offset or undefined.
 */
function readOptionalCuratedContextOffset(value: unknown, label: string) {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidCuratedContextInput(`${label} is invalid.`)
  }
  return value
}

/**
 * Reads a curated-context semantic kind.
 *
 * @param value - Untrusted kind.
 * @returns Validated kind.
 */
function readCuratedContextKind(value: unknown) {
  if (value === 'decision' || value === 'action' || value === 'risk' || value === 'context') {
    return value
  }
  throw invalidCuratedContextInput('Curated context kind is invalid.')
}

/**
 * Reads a curated-context lifecycle state.
 *
 * @param value - Untrusted state.
 * @returns Validated state.
 */
function readCuratedContextState(value: unknown) {
  if (value === 'active' || value === 'accepted' || value === 'completed') {
    return value
  }
  throw invalidCuratedContextInput('Curated context state is invalid.')
}

/**
 * Reads a curated-context source kind.
 *
 * @param value - Untrusted kind.
 * @returns Validated source kind.
 */
function readCuratedContextSourceKind(value: unknown) {
  if (value === 'comment' || value === 'external-chat' || value === 'document' || value === 'activity') {
    return value
  }
  throw invalidCuratedContextInput('Curated context source kind is invalid.')
}

/**
 * Reads a source availability state.
 *
 * @param value - Untrusted availability.
 * @returns Validated source availability.
 */
function readCuratedContextAvailability(value: unknown) {
  if (
    value === 'available' ||
    value === 'edited' ||
    value === 'deleted' ||
    value === 'permission-lost' ||
    value === 'retention-expired'
  ) {
    return value
  }
  throw invalidCuratedContextInput('Curated source availability is invalid.')
}

/**
 * Reads a string or positive integer source-native revision.
 *
 * @param value - Untrusted source revision.
 * @returns Validated source-native revision.
 */
function readCuratedContextSourceRevision(value: unknown) {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  throw invalidCuratedContextInput('Curated source revision is invalid.')
}

/** HTTP response shape of one canonical collaboration comment. */
type CollaborationCommentResponse = ReturnType<typeof toCollaborationCommentResponse>

/**
 * Enforces the serialized comment budget shared by collaboration page responses.
 *
 * @param comments - Projected comments that would be returned by the endpoint.
 */
function enforceCollaborationCommentResponseBudget(
  comments: readonly CollaborationCommentResponse[],
): void {
  let bytesRead = 2
  for (const comment of comments) {
    const commentBytes = Buffer.byteLength(JSON.stringify(comment), 'utf8') + 1
    if (bytesRead + commentBytes > COLLABORATION_COMMENT_RESPONSE_MAX_BYTES) {
      throw new CollaborationError(
        413,
        'CollaborationThreadPayloadTooLarge',
        'Collaboration comments exceed the supported response size.',
      )
    }
    bytesRead += commentBytes
  }
}

/**
 * Checks whether the principal may change a Project's members, with the same checks as the
 * member update and removal endpoints.
 *
 * @param principal - Authenticated Workspace principal.
 * @param projectId - Project whose members would change.
 * @returns Whether member changes are allowed.
 */
async function canManageProjectMembers(principal: WorkspacePrincipal, projectId: string) {
  if (!canWorkspaceBusinessWrite(principal)) return false
  // The list request was authorized for `projects.write`, so its Enterprise Project roles stop at
  // member. The change endpoints are authorized for `projects.manage` on the same Project, so that
  // permission is evaluated again against the Project resource (#872).
  const resource = principal.enterpriseAuthorizationResource
  if (
    !principal.isSystemAdmin &&
    principal.enterpriseAuthorizationEvaluation !== undefined &&
    resource?.kind === 'project' &&
    resource.targetId === projectId
  ) {
    if (!hasEnterprisePermissionAtResource(principal, 'projects.manage', resource)) return false
    // With a known owner Team, the change endpoints get a manager Project role from this grant.
    if (resource.parentTeamId !== undefined) return true
  }
  try {
    await requireProjectPermission(principal, projectId, 'manager')
    return true
  } catch (error) {
    if (error instanceof ProjectDataError && error.status === 403) return false
    throw error
  }
}

async function hydrateProjectMembersResponse(
  response: ProjectMembersResponse,
  directoryId: string,
) {
  const members = await Promise.all(
    response.members.map(async (member) => hydrateProjectMember(member, directoryId)),
  )

  return {
    ...response,
    members,
  } satisfies ProjectMembersResponse
}

async function hydrateProjectMemberUpdateResponse(
  response: UpdateProjectMemberResponse,
  directoryId: string,
) {
  return {
    member: await hydrateProjectMember(response.member, directoryId),
  } satisfies UpdateProjectMemberResponse
}

/**
 * Adds the Cognito profile, member-set name, and assignable Workspace status to a Project member.
 *
 * A member whose access expiry has passed keeps an `active` row until handover or the scheduled
 * job deactivates it, but work can no longer be assigned to them, so they are reported as
 * `deactivated` here, matching the assignee check (ADR 0095).
 *
 * @param member - Project member row from the directory.
 * @param directoryId - Workspace that owns the Project.
 * @returns The member with profile fields and the Workspace status assignment pickers read.
 */
async function hydrateProjectMember(member: ProjectMemberResponseItem, directoryId: string) {
  const workspaceMember = await workspaceDependencies.workspaceAccess.getMember(directoryId, member.id)
  const workspaceStatus: WorkspaceMemberStatus = workspaceMember && isWorkspaceMemberRowActive(workspaceMember, new Date())
    ? 'active'
    : 'deactivated'
  // Guests and access expiry are shown on the Project's members tab (#872).
  const membership = workspaceMember
    ? {
        workspaceRole: workspaceMember.role,
        ...(workspaceMember.accessExpiresAt === undefined ? {} : { accessExpiresAt: workspaceMember.accessExpiresAt }),
      }
    : {}

  try {
    const profile = await authenticationDependencies.cognito.getUserProfile(member.id)

    // The Workspace member row holds the name a member or administrator set (ADR 0074); Cognito
    // keeps the name from sign-up.
    const name = workspaceMember ? workspaceMember.name?.trim() || undefined : profile.name
    return {
      ...member,
      id: profile.id,
      email: profile.email,
      username: profile.username,
      name,
      enabled: profile.enabled,
      status: profile.status,
      workspaceStatus,
      ...membership,
    } satisfies ProjectMemberResponseItem
  } catch (error) {
    if (isCognitoUserNotFoundError(error)) {
      return {
        ...member,
        ...(workspaceMember ? { name: workspaceMember.name?.trim() || undefined } : {}),
        workspaceStatus,
        ...membership,
      }
    }

    console.warn('Failed to hydrate project member from Cognito:', error)
    return {
      ...member,
      ...(workspaceMember ? { name: workspaceMember.name?.trim() || undefined } : {}),
      workspaceStatus,
      ...membership,
    }
  }
}

async function listActiveWorkspaceCognitoUsers(directoryId: string, c: Context) {
  const input = readCognitoUsersInput(c, directoryId)
  const limit = clampCognitoPageLimit(input.limit)
  const activeMembers = await workspaceDependencies.workspaceAccess.listActiveMembers(directoryId)
  const activeMemberKeys = new Set(activeMembers.map((member) => member.memberKey))
  // The member row holds the display name members set (ADR 0074); Cognito keeps the sign-up name.
  const memberNames = new Map(activeMembers.map((member) => [member.memberKey, member.name?.trim() || undefined]))
  const users: CognitoUserProfile[] = []
  let paginationToken = input.paginationToken

  do {
    const response = await authenticationDependencies.cognito.listUsers({
      ...input,
      limit: Math.max(1, limit - users.length),
      paginationToken,
    })

    users.push(
      ...response.users
        .filter((user) => activeMemberKeys.has(user.id))
        .map((user) => {
          const { name: _signUpName, ...identity } = user
          const name = memberNames.get(user.id)
          return { ...identity, ...(name ? { name } : {}), workspaceStatus: 'active' as const }
        }),
    )
    paginationToken = response.nextToken
  } while (users.length < limit && paginationToken)

  return {
    users,
    nextToken: paginationToken,
  } satisfies CognitoUsersResponse
}

async function hydrateTeamIssuesResponse(response: TeamIssuesResponse, directoryId: string) {
  const profiles = await readIssueAssigneeProfiles(directoryId, response.issues)

  return {
    ...response,
    issues: response.issues.map((issue) => hydrateTeamIssue(issue, profiles)),
  } satisfies TeamIssuesResponse
}

async function hydrateProjectIssuesResponse(response: ProjectIssuesResponse, directoryId: string) {
  const profiles = await readIssueAssigneeProfiles(directoryId, response.issues)

  return {
    ...response,
    issues: response.issues.map((issue) => hydrateTeamIssue(issue, profiles)),
  } satisfies ProjectIssuesResponse
}

async function hydrateWorkItemsResponse(response: WorkItemsResponse, directoryId: string) {
  const profiles = await readIssueAssigneeProfiles(directoryId, response.workItems)
  const hydratedItems = response.workItems.map((workItem) => hydrateTeamIssue(workItem, profiles))
  const scopes = hydratedItems.map((workItem) => ({
    workspaceId: directoryId,
    teamId: workItem.teamId,
    kind: 'work-item' as const,
    issueId: workItem.id,
  }))
  const summaries = scopes.length > 0 &&
    (getEnv('FILE_PROOFING_TABLE_NAME') || getConfiguredDynamoDbEndpoint())
    ? await workItemDependencies.fileProofing.getApprovalSummaries(scopes)
    : new Map<string, ApprovalSummary>()
  const workItems = hydratedItems.map((workItem) => {
    const summary = summaries.get(createFileProofingScopeKey({
      workspaceId: directoryId,
      teamId: workItem.teamId,
      kind: 'work-item',
      issueId: workItem.id,
    }))
    return summary && hasApprovalSummaryContent(summary)
      ? { ...workItem, approvalSummary: summary }
      : workItem
  })

  return {
    workItems,
  } satisfies WorkItemsResponse
}

/** Mutation 後の Work Item と relation graph を強整合 read して search へ反映します。 */
async function refreshWorkItemSearchDocumentBestEffort(
  workspaceId: string,
  teamId: string,
  issueId: string,
  operation: string,
) {
  if (!isWorkspaceSearchProjectionEnabled()) return
  try {
    const [detail, relationPage] = await Promise.all([
      workItemDependencies.teamIssues.getTeamIssueDetail(workspaceId, teamId, issueId, {
        consistentIssueRead: true,
        includeEvents: false,
      }),
      workItemDependencies.workItemConfigurations.listRelations(
        workspaceId,
        teamId,
        issueId,
        { types: WORK_ITEM_PROJECTED_RELATION_TYPES },
      ),
    ])
    await workItemDependencies.workspaceSearch.upsertDocument(createWorkItemSearchDocument(
      workspaceId,
      detail.issue,
      createWorkItemRelationIds(relationPage.relations, issueId),
    ), workItemSearchWriteOptions(detail.issue))
  } catch (error) {
    console.error(`Workspace search projection failed after ${operation}.`, error)
  }
}

async function hydrateTeamIssueDetailResponse(
  response: TeamIssueDetailResponse,
  directoryId: string,
) {
  const profiles = await readIssueAssigneeProfiles(directoryId, [response.issue])
  const issue = hydrateTeamIssue(response.issue, profiles)
  const approvalSummary = await readWorkItemApprovalSummary(directoryId, issue)

  return {
    ...response,
    issue: approvalSummary ? { ...issue, approvalSummary } : issue,
  } satisfies TeamIssueDetailResponse
}

async function readWorkItemApprovalSummary(directoryId: string, workItem: TeamIssueResponseItem) {
  if (!getEnv('FILE_PROOFING_TABLE_NAME') && !getConfiguredDynamoDbEndpoint()) {
    return undefined
  }
  const summary = await workItemDependencies.fileProofing.getApprovalSummary({
    workspaceId: directoryId,
    teamId: workItem.teamId,
    kind: 'work-item',
    issueId: workItem.id,
  })
  return hasApprovalSummaryContent(summary) ? summary : undefined
}

async function hydrateCreateTeamIssueResponse(response: CreateTeamIssueResponse, directoryId: string) {
  const profiles = await readIssueAssigneeProfiles(directoryId, [response.issue])

  return {
    issue: hydrateTeamIssue(response.issue, profiles),
  } satisfies CreateTeamIssueResponse
}

async function hydrateUpdateTeamIssueResponse(response: UpdateTeamIssueResponse, directoryId: string) {
  const profiles = await readIssueAssigneeProfiles(directoryId, [response.issue])

  return {
    issue: hydrateTeamIssue(response.issue, profiles),
  } satisfies UpdateTeamIssueResponse
}

/**
 * Recomputes one schedule preview from stable Planning data and strongly read endpoint schedules.
 *
 * The unfiltered Planning authorization graph is used only to fail closed when any root-reachable
 * successor or incoming bound predecessor is outside the principal's visible Work Item state.
 * No hidden endpoint identity is returned in that failure.
 *
 * @param principal - Authenticated Workspace principal.
 * @param rootWorkItem - Strongly read direct Work Item.
 * @param operation - Validated direct schedule operation.
 * @param relationGraphRevision - Separately observed semantic relation graph revision.
 * @param semanticBlockerCount - Visible semantic blocker count used only for warnings.
 * @param endpointRole - Minimum role required on every evaluated endpoint.
 * @param expectedPlanningRevision - Optional preview revision required by confirmation.
 * @returns Server-authoritative preview plus every revision participating in recomputation.
 */
async function recomputeWorkItemScheduleDependencyPreview(
  principal: WorkspacePrincipal,
  rootWorkItem: TeamIssueResponseItem,
  operation: WorkItemScheduleOperation,
  relationGraphRevision: number,
  semanticBlockerCount: number,
  endpointRole: Extract<ProjectRole, 'viewer' | 'member'>,
  expectedPlanningRevision?: number,
) {
  const scopedPrincipal = await createWorkItemScheduleScopedPrincipal(principal, endpointRole)
  const planning = await readStableWorkItemSchedulePlanningSnapshot(scopedPrincipal)
  if (
    expectedPlanningRevision !== undefined &&
    planning.authorizationState.revision !== expectedPlanningRevision
  ) {
    throw new ProjectDataError(
      409,
      'PlanningRevisionConflict',
      'Planning changed. Reload and try again.',
    )
  }
  const rootEndpoint = {
    teamId: rootWorkItem.teamId,
    workItemId: rootWorkItem.id,
  } satisfies WorkItemDependencyEndpoint
  const dependencies = planning.authorizationState.workItemDependencies
  if (dependencies === undefined) {
    throw new WorkItemScheduleError(
      503,
      'WorkItemScheduleDependencyStateUnavailable',
      'Work Item dependency state is unavailable for schedule evaluation.',
    )
  }
  const evaluationEndpoints = collectWorkItemScheduleEvaluationEndpoints(
    rootEndpoint,
    dependencies,
  )
  const accessibleKeys = new Set(planning.workItemState.workItems.map((workItem) =>
    createWorkItemDependencyKey({ teamId: workItem.teamId, workItemId: workItem.id })
  ))
  accessibleKeys.add(createWorkItemDependencyKey(rootEndpoint))
  if (evaluationEndpoints.some((endpoint) =>
    !accessibleKeys.has(createWorkItemDependencyKey(endpoint))
  )) {
    throw new ProjectDataError(
      403,
      'WorkItemScheduleDependencyAccessDenied',
      'Schedule dependency impact cannot be evaluated within the current access scope.',
    )
  }
  if (evaluationEndpoints.length > WORK_ITEM_SCHEDULE_CASCADE_LIMIT) {
    throw new WorkItemScheduleError(
      413,
      'WorkItemScheduleCascadeLimitExceeded',
      `A schedule cascade cannot evaluate more than ${WORK_ITEM_SCHEDULE_CASCADE_LIMIT} Work Items.`,
    )
  }
  const rootKey = createWorkItemDependencyKey(rootEndpoint)
  const states = await Promise.all(evaluationEndpoints.map(async (endpoint) => {
    const key = createWorkItemDependencyKey(endpoint)
    const issue = key === rootKey
      ? rootWorkItem
      : (await requirePlanningWorkItemEndpointPermission(
          scopedPrincipal,
          endpoint,
          endpointRole,
        )).detail.issue
    if (issue.archivedAt) {
      throw new ProjectDataError(
        409,
        'PlanningWorkItemArchived',
        'Archived Work Items cannot participate in schedule dependency changes.',
      )
    }
    const milestoneIds = [...new Set(planning.snapshot.workItemLinks.flatMap((link) =>
      link.teamId === endpoint.teamId &&
        link.workItemId === endpoint.workItemId &&
        link.milestoneId
        ? [link.milestoneId]
        : []
    ))].sort()
    return {
      endpoint,
      revision: issue.revision,
      schedule: issue.schedule,
      ...(issue.assignedProjectId ? { projectId: issue.assignedProjectId } : {}),
      milestoneIds,
    } satisfies WorkItemDependencyScheduleState
  }))
  const root = states.find((state) => createWorkItemDependencyKey(state.endpoint) === rootKey)
  if (!root) {
    throw new ProjectDataError(
      403,
      'WorkItemScheduleDependencyAccessDenied',
      'Schedule dependency impact cannot be evaluated within the current access scope.',
    )
  }
  return {
    preview: previewWorkItemDependencyScheduleChange({
      root,
      operation,
      workItems: states,
      dependencies,
      planningRevision: planning.authorizationState.revision,
      relationGraphRevision,
      semanticBlockerCount,
    }),
    states,
  }
}

/**
 * Reads matching filtered and unfiltered Planning views at one global revision.
 *
 * @param principal - Authenticated Workspace principal.
 * @returns Stable visible Work Item state, filtered snapshot, and unfiltered authorization state.
 */
async function readStableWorkItemSchedulePlanningSnapshot(
  principal: WorkspacePrincipal,
) {
  const planningReader = await withPlanningLegacyReadScope(principal)
  for (
    let attempt = 0;
    attempt < WORK_ITEM_SCHEDULE_SNAPSHOT_RETRY_LIMIT;
    attempt += 1
  ) {
    const authorizationState = await workItemDependencies.planning.getAuthorizationState(
      principal.directoryId,
    )
    const workItemState = await readPlanningWorkItemState(principal)
    const snapshot = filterPlanningSnapshotForPrincipal(
      planningReader,
      await workItemDependencies.planning.get(principal.directoryId, workItemState),
    )
    const finalRevision = await workItemDependencies.planning.getAuthorizationRevision(
      principal.directoryId,
    )
    if (
      authorizationState.revision === snapshot.revision &&
      snapshot.revision === finalRevision
    ) {
      return { authorizationState, workItemState, snapshot }
    }
  }
  throw new ProjectDataError(
    409,
    'PlanningRevisionConflict',
    'Planning changed. Reload and try again.',
  )
}

/**
 * Reads a non-negative graph revision from an untrusted confirmation request.
 *
 * @param value - Candidate revision.
 * @param label - Human-readable graph kind.
 * @returns Validated non-negative safe integer.
 */
function readWorkItemScheduleGraphRevision(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new WorkItemScheduleError(
      400,
      'InvalidWorkItemScheduleConfirmation',
      `${label} is required.`,
    )
  }
  return value
}

/**
 * Reads and canonicalizes the complete Work Item revision snapshot returned by preview.
 *
 * @param value - Candidate revision snapshot from a confirmation request.
 * @returns Qualified revisions in deterministic endpoint order.
 */
function readWorkItemScheduleEvaluationRevisions(
  value: unknown,
): WorkItemScheduleEvaluationRevision[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > WORK_ITEM_SCHEDULE_CASCADE_LIMIT
  ) {
    throw new WorkItemScheduleError(
      400,
      'InvalidWorkItemScheduleConfirmation',
      'Expected evaluated Work Item revisions are required.',
    )
  }
  const revisions = value.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.teamId !== 'string' ||
      !entry.teamId.trim() ||
      typeof entry.workItemId !== 'string' ||
      !entry.workItemId.trim() ||
      typeof entry.expectedRevision !== 'number' ||
      !Number.isSafeInteger(entry.expectedRevision) ||
      entry.expectedRevision < 1
    ) {
      throw new WorkItemScheduleError(
        400,
        'InvalidWorkItemScheduleConfirmation',
        'Every evaluated Work Item revision must contain a Team ID, Work Item ID, and positive revision.',
      )
    }
    return {
      teamId: entry.teamId.trim(),
      workItemId: entry.workItemId.trim(),
      expectedRevision: entry.expectedRevision,
    } satisfies WorkItemScheduleEvaluationRevision
  }).sort(compareWorkItemScheduleEvaluationRevisions)
  const keys = revisions.map((revision) => createWorkItemDependencyKey(revision))
  if (new Set(keys).size !== keys.length) {
    throw new WorkItemScheduleError(
      400,
      'InvalidWorkItemScheduleConfirmation',
      'Expected evaluated Work Item revisions must identify distinct Work Items.',
    )
  }
  return revisions
}

/**
 * Reads and canonicalizes the exact impact list returned by a schedule preview.
 *
 * @param value - Candidate impacts copied into a confirmation request.
 * @returns Canonical impacts in the preview's deterministic order.
 */
function readWorkItemScheduleImpacts(value: unknown): WorkItemScheduleImpact[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > WORK_ITEM_SCHEDULE_CASCADE_LIMIT
  ) {
    throw new WorkItemScheduleError(
      400,
      'InvalidWorkItemScheduleConfirmation',
      'Expected schedule preview impacts are required.',
    )
  }
  return value.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.teamId !== 'string' ||
      !entry.teamId.trim() ||
      typeof entry.workItemId !== 'string' ||
      !entry.workItemId.trim() ||
      (entry.kind !== 'direct' && entry.kind !== 'dependency') ||
      typeof entry.expectedRevision !== 'number' ||
      !Number.isSafeInteger(entry.expectedRevision) ||
      entry.expectedRevision < 1 ||
      typeof entry.dateDeltaDays !== 'number' ||
      !Number.isSafeInteger(entry.dateDeltaDays) ||
      (entry.dependencyId !== undefined &&
        (typeof entry.dependencyId !== 'string' || !entry.dependencyId.trim()))
    ) {
      throw new WorkItemScheduleError(
        400,
        'InvalidWorkItemScheduleConfirmation',
        'Every expected schedule impact must match the preview impact contract.',
      )
    }
    try {
      return {
        teamId: entry.teamId.trim(),
        workItemId: entry.workItemId.trim(),
        kind: entry.kind,
        expectedRevision: entry.expectedRevision,
        before: normalizeWorkItemSchedule(entry.before),
        after: normalizeWorkItemSchedule(entry.after),
        dateDeltaDays: entry.dateDeltaDays,
        ...(entry.dependencyId === undefined
          ? {}
          : { dependencyId: entry.dependencyId.trim() }),
      } satisfies WorkItemScheduleImpact
    } catch (error) {
      if (error instanceof WorkItemScheduleError) {
        throw new WorkItemScheduleError(
          400,
          'InvalidWorkItemScheduleConfirmation',
          'Expected schedule preview impacts contain an invalid schedule.',
        )
      }
      throw error
    }
  })
}

/**
 * Validates the required user-provided key for one schedule confirmation.
 *
 * @param value - Raw `Idempotency-Key` header value.
 * @returns A trimmed key safe for the Developer Platform idempotency port.
 */
function readRequiredWorkItemScheduleIdempotencyKey(value: string | undefined): string {
  const key = value?.trim() ?? ''
  const hasControlCharacter = [...key].some((character) => {
    const codePoint = character.codePointAt(0)
    return codePoint !== undefined && (codePoint <= 31 || codePoint === 127)
  })
  if (!key || key.length > 256 || hasControlCharacter) {
    throw new WorkItemScheduleError(
      400,
      'InvalidWorkItemScheduleIdempotencyKey',
      'Idempotency-Key must contain 1 to 256 characters without control characters.',
    )
  }
  return key
}

/**
 * Binds a schedule confirmation key to its exact HTTP method, path, and JSON body.
 *
 * @param method - Incoming HTTP method.
 * @param path - Canonical request path.
 * @param body - Parsed confirmation body.
 * @returns Stable SHA-256 request fingerprint.
 */
function createWorkItemScheduleConfirmationFingerprint(
  method: string,
  path: string,
  body: unknown,
): string {
  return createHash('sha256')
    .update(`${method.toUpperCase()}\n${path}\n${stableDigestStringify(body)}`)
    .digest('hex')
}

/**
 * Reserves a schedule confirmation and maps persistence failures to its stable API contract.
 *
 * @param request - User-scoped idempotency reservation identity.
 * @returns Reservation, in-progress, or completed replay decision.
 */
async function reserveWorkItemScheduleConfirmation(request: ReserveIdempotencyRequest) {
  try {
    return await developerPlatformDependencies.idempotency.reserveIdempotency(request)
  } catch (error) {
    if (error instanceof DeveloperPlatformError && error.code === 'IdempotencyKeyConflict') {
      throw new WorkItemScheduleError(
        409,
        'WorkItemScheduleIdempotencyConflict',
        'Idempotency-Key was already used for a different schedule confirmation.',
      )
    }
    throw new WorkItemScheduleError(
      503,
      'WorkItemScheduleIdempotencyUnavailable',
      'Schedule confirmation idempotency is unavailable.',
    )
  }
}

/**
 * Adapts the Work Item schedule confirmation use case to authenticated API dependencies.
 *
 * @param c - Current Hono request context used only for replay metadata and audit context.
 * @param principal - Authenticated Workspace principal.
 * @param context - Authorized Team and Project access snapshot for the root Work Item.
 * @param body - Parsed request body recorded in the immutable audit context.
 * @param command - Fully validated application command.
 * @returns Compact schedules committed or replayed by the confirmation use case.
 */
async function executeConfirmedWorkItemScheduleChange(
  c: Context,
  principal: WorkspacePrincipal,
  context: TeamPermissionContext,
  body: Readonly<Record<string, unknown>>,
  command: ConfirmWorkItemScheduleChangeCommand,
) {
  return confirmWorkItemScheduleChange(command, {
    reserve: reserveWorkItemScheduleConfirmation,
    release: (request) =>
      developerPlatformDependencies.idempotency.releaseIdempotency(request),
    async replay(value, replayCommand) {
      const replay = readStoredWorkItemScheduleConfirmationResponse(
        value,
        replayCommand.teamId,
        replayCommand.workItemId,
      )
      await requireWorkItemScheduleConfirmationReplayAuthorization(
        principal,
        replay.authorizationEndpoints,
      )
      c.header('Idempotency-Replayed', 'true')
      return replay.response
    },
    async recompute(recomputeCommand) {
      const [detail, relationPage] = await Promise.all([
        workItemDependencies.teamIssues.getTeamIssueDetail(
          principal.directoryId,
          recomputeCommand.teamId,
          recomputeCommand.workItemId,
          { consistentIssueRead: true, includeEvents: false },
        ),
        workItemDependencies.workItemConfigurations.listRelations(
          principal.directoryId,
          recomputeCommand.teamId,
          recomputeCommand.workItemId,
        ),
      ])
      requireAssignedProjectPermission(
        principal,
        context,
        detail.issue.assignedProjectId,
        'member',
      )
      if (relationPage.graphRevision !== recomputeCommand.expectedRelationGraphRevision) {
        throw new ProjectDataError(
          409,
          'WorkItemRelationGraphConflict',
          'Work Item relations changed. Reload and try again.',
        )
      }
      const visibleRelations = await filterVisibleWorkItemRelations(
        principal,
        context,
        recomputeCommand.teamId,
        relationPage.relations,
      )
      const recomputed = await recomputeWorkItemScheduleDependencyPreview(
        principal,
        detail.issue,
        recomputeCommand.operation,
        relationPage.graphRevision,
        visibleRelations.filter((relation) =>
          relation.sourceWorkItemId === recomputeCommand.workItemId &&
          (relation.type === 'blocks' || relation.type === 'blockedBy')
        ).length,
        'member',
        recomputeCommand.expectedPlanningRevision,
      )
      return recomputed.preview
    },
    async persist(input) {
      const updateSchedules = workItemDependencies.teamIssues.updateTeamIssueSchedules
      if (!updateSchedules) {
        throw new ProjectDataError(
          503,
          'WorkItemScheduleCascadeUnavailable',
          'Atomic schedule cascade persistence is not configured.',
        )
      }
      const idempotencyTransaction =
        createWorkItemScheduleConfirmationIdempotencyTransaction(
          input.reservation.workspaceId,
          input.reservation,
          input.authorizationEndpoints,
        )
      if (!idempotencyTransaction) {
        throw new WorkItemScheduleError(
          503,
          'WorkItemScheduleIdempotencyUnavailable',
          'Durable schedule confirmation receipts are not configured.',
        )
      }
      const result = await updateSchedules.call(
        workItemDependencies.teamIssues,
        principal.directoryId,
        input.updates,
        input.guardedRevisions,
        principal.userKey,
        createApiMutationContext(c, principal, {
          teamId: command.teamId,
          issueId: command.workItemId,
          ...body,
        }),
        [createWorkItemRelationGraphRevisionConditionCheck(
          getWorkItemConfigurationTableName(),
          principal.directoryId,
          command.teamId,
          input.expectedRelationGraphRevision,
        )],
        createWorkItemAuthorizationSnapshot(
          principal,
          input.expectedPlanningRevision,
        ),
        idempotencyTransaction,
      )
      await Promise.all(result.issues.map((issue) =>
        projectWorkItemMutationSearchDocumentBestEffort(
          principal.directoryId,
          issue,
          'Work Item schedule dependency cascade',
        )
      ))
      return { workItems: result.confirmedSchedules }
    },
  })
}

/** Creates the stable failure used when a durable schedule replay receipt is malformed. */
function invalidStoredWorkItemScheduleConfirmationResponse(): WorkItemScheduleError {
  return new WorkItemScheduleError(
    503,
    'InvalidStoredWorkItemScheduleConfirmationResponse',
    'The stored schedule confirmation response is invalid.',
  )
}

/** Validated compact schedule replay receipt and its current-authorization fence. */
type StoredWorkItemScheduleConfirmation = {
  /** Exact public response committed by the original confirmation. */
  response: ConfirmWorkItemScheduleChangeResponse
  /** Every server-derived Work Item endpoint that influenced the original confirmation. */
  authorizationEndpoints: WorkItemScheduleEvaluationRevision[]
}

/**
 * Revalidates one compact schedule result stored in an encrypted replay receipt.
 *
 * @param value - Candidate compact result.
 * @returns Exact validated schedule result.
 */
function readStoredWorkItemScheduleConfirmationWorkItem(
  value: unknown,
): ConfirmedWorkItemSchedule {
  if (!isRecord(value)) {
    throw invalidStoredWorkItemScheduleConfirmationResponse()
  }
  try {
    const id = readPlanningIdentifier(value.id, 'Stored Work Item ID')
    const teamId = readPlanningIdentifier(value.teamId, 'Stored Team ID')
    const revision = readWorkItemExpectedRevision(value.revision)
    const schedule = normalizeWorkItemSchedule(value.schedule)
    const dueDate = typeof value.dueDate === 'string' ? value.dueDate : ''
    const assignedProjectId = value.assignedProjectId === undefined
      ? undefined
      : readPlanningIdentifier(value.assignedProjectId, 'Stored Project ID')
    const item: ConfirmedWorkItemSchedule = {
      id,
      teamId,
      revision,
      schedule,
      dueDate,
      ...(assignedProjectId ? { assignedProjectId } : {}),
    }
    if (stableDigestStringify(item) !== stableDigestStringify(value)) {
      throw invalidStoredWorkItemScheduleConfirmationResponse()
    }
    if (dueDate !== deriveWorkItemScheduleDueDate(schedule)) {
      throw invalidStoredWorkItemScheduleConfirmationResponse()
    }
    return item
  } catch (error) {
    if (
      error instanceof WorkItemScheduleError &&
      error.code === 'InvalidStoredWorkItemScheduleConfirmationResponse'
    ) {
      throw error
    }
    throw invalidStoredWorkItemScheduleConfirmationResponse()
  }
}

/**
 * Reads and cross-checks the exact response committed with a schedule cascade.
 *
 * @param value - Candidate Developer Platform replay payload.
 * @param rootTeamId - Team from the replay request path.
 * @param rootWorkItemId - Work Item from the replay request path.
 * @returns Exact successful response body and every endpoint that must be reauthorized.
 */
function readStoredWorkItemScheduleConfirmationResponse(
  value: unknown,
  rootTeamId: string,
  rootWorkItemId: string,
): StoredWorkItemScheduleConfirmation {
  if (!isRecord(value) || value.status !== 200 || !isRecord(value.body)) {
    throw invalidStoredWorkItemScheduleConfirmationResponse()
  }
  if (
    !Array.isArray(value.body.workItems) ||
    value.body.workItems.length === 0 ||
    value.body.workItems.length > WORK_ITEM_SCHEDULE_CASCADE_LIMIT
  ) {
    throw invalidStoredWorkItemScheduleConfirmationResponse()
  }
  const workItems = value.body.workItems.map((item) =>
    readStoredWorkItemScheduleConfirmationWorkItem(item)
  )
  let authorizationEndpoints: WorkItemScheduleEvaluationRevision[]
  try {
    authorizationEndpoints = readWorkItemScheduleEvaluationRevisions(
      value.body.authorizationEndpoints,
    )
  } catch {
    throw invalidStoredWorkItemScheduleConfirmationResponse()
  }
  const response: ConfirmWorkItemScheduleChangeResponse = { workItems }
  const endpointKeys = workItems.map((item) => createWorkItemDependencyKey({
    teamId: item.teamId,
    workItemId: item.id,
  }))
  const authorizationRevisions = new Map(authorizationEndpoints.map((endpoint) => [
    createWorkItemDependencyKey(endpoint),
    endpoint.expectedRevision,
  ]))
  const root = workItems[0]
  if (
    root?.teamId !== rootTeamId ||
    root.id !== rootWorkItemId ||
    new Set(endpointKeys).size !== endpointKeys.length ||
    workItems.some((item) =>
      authorizationRevisions.get(createWorkItemDependencyKey({
        teamId: item.teamId,
        workItemId: item.id,
      })) !== item.revision - 1
    ) ||
    stableDigestStringify({
      status: 200,
      body: { workItems, authorizationEndpoints },
    }) !== stableDigestStringify(value)
  ) {
    throw invalidStoredWorkItemScheduleConfirmationResponse()
  }
  return { response, authorizationEndpoints }
}

/**
 * Re-evaluates current write access for every endpoint contained in a replay receipt.
 *
 * @param principal - Current authenticated Workspace principal.
 * @param authorizationEndpoints - Validated endpoints that influenced the stored confirmation.
 */
async function requireWorkItemScheduleConfirmationReplayAuthorization(
  principal: WorkspacePrincipal,
  authorizationEndpoints: readonly WorkItemScheduleEvaluationRevision[],
): Promise<void> {
  const scopedPrincipal = await createWorkItemScheduleScopedPrincipal(principal, 'member')
  for (const endpoint of authorizationEndpoints) {
    await requirePlanningWorkItemEndpointPermission(scopedPrincipal, {
      teamId: endpoint.teamId,
      workItemId: endpoint.workItemId,
    }, 'member')
  }
}

/**
 * Orders evaluated Work Item revisions by their qualified endpoint key.
 *
 * @param left - Left revision.
 * @param right - Right revision.
 * @returns Locale comparison result for deterministic ordering.
 */
function compareWorkItemScheduleEvaluationRevisions(
  left: WorkItemScheduleEvaluationRevision,
  right: WorkItemScheduleEvaluationRevision,
) {
  return createWorkItemDependencyKey(left).localeCompare(createWorkItemDependencyKey(right))
}

/**
 * Reads the assignee profiles of Work Items.
 *
 * @param directoryId - Workspace ID, whose member rows hold the display names.
 * @param issues - Work Items whose assignees to read.
 * @returns Profiles keyed by assignee ID.
 */
async function readIssueAssigneeProfiles(directoryId: string, issues: TeamIssueResponseItem[]) {
  return readAssigneeProfiles(directoryId, issues.map((issue) => issue.assigneeUserId).filter(isDefined))
}

/**
 * Reads Cognito profiles for assignee IDs, skipping users that no longer exist, with the display
 * names from the Workspace member rows. Neither read fails the caller.
 *
 * @param directoryId - Workspace ID, whose member rows hold the display names.
 * @param assigneeIds - Assignee user IDs, possibly repeated.
 * @returns Profiles keyed by assignee ID.
 */
async function readAssigneeProfiles(directoryId: string, assigneeIds: readonly string[]) {
  const profiles = new Map<string, CognitoUserProfile>()
  const userIds = new Set(assigneeIds.filter(Boolean))

  // A Workspace summary can name hundreds of assignees, so Cognito reads are bounded.
  await mapInOrderWithConcurrency(
    Array.from(userIds),
    ASSIGNEE_PROFILE_READ_CONCURRENCY,
    async (userId) => {
      try {
        profiles.set(userId, await authenticationDependencies.cognito.getUserProfile(userId))
      } catch (error) {
        if (!isCognitoUserNotFoundError(error)) {
          console.warn('Failed to hydrate issue assignee from Cognito:', error)
        }
      }
    },
  )
  if (profiles.size === 0) return profiles

  // Members rename themselves on their Workspace member row (ADR 0074), so Cognito keeps the name
  // from sign-up. The member row's name wins, and a cleared name falls back to the email. Create
  // and update responses read this after the change is saved, so a failed read must not turn a
  // saved change into an error: the assignees then show by email instead of a possibly stale name.
  const workspaceNames = await readWorkspaceMemberNames(directoryId).catch((error: unknown) => {
    console.warn('Failed to read Workspace member names for issue assignees:', {
      code: error instanceof WorkspaceAccessError ? error.code : error instanceof Error ? error.name : 'Unknown',
    })
    return undefined
  })
  for (const [userId, profile] of profiles) {
    const key = profile.email.trim().toLowerCase()
    if (workspaceNames === undefined) {
      const { name: _staleName, ...withoutName } = profile
      profiles.set(userId, withoutName)
      continue
    }
    if (!workspaceNames.has(key)) continue
    const name = workspaceNames.get(key)
    const next: CognitoUserProfile = { ...profile }
    if (name === undefined) delete next.name
    else next.name = name
    profiles.set(userId, next)
  }
  return profiles
}

function hydrateTeamIssue(
  issue: TeamIssueResponseItem,
  profiles: Map<string, CognitoUserProfile>,
) {
  if (!issue.assigneeUserId) {
    return issue
  }

  const profile = profiles.get(issue.assigneeUserId)

  if (!profile) {
    return issue
  }

  return {
    ...issue,
    assigneeEmail: profile.email,
    assigneeName: profile.name,
  } satisfies TeamIssueResponseItem
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined
}

function readNonNegativeRevision(value: unknown, label: string) {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new WorkItemConfigurationError(
      400,
      'InvalidWorkItemRelationRevision',
      `${label} must be a non-negative integer.`,
    )
  }
  return value as number
}

function readCreatableWorkItemRelationType(value: unknown): WorkItemRelationType {
  if (value === 'parent' || value === 'blocks' || value === 'related' || value === 'duplicate') {
    return value
  }
  throw new WorkItemConfigurationError(
    400,
    'InvalidWorkItemRelation',
    'Relation type must be parent, blocks, related, or duplicate.',
  )
}

function readWorkItemRelationType(value: unknown): WorkItemRelationType {
  if (
    value === 'parent' ||
    value === 'child' ||
    value === 'blocks' ||
    value === 'blockedBy' ||
    value === 'related' ||
    value === 'duplicate'
  ) {
    return value
  }
  throw new WorkItemConfigurationError(
    400,
    'InvalidWorkItemRelation',
    'Relation type is invalid.',
  )
}

/**
 * Validates and canonicalizes explicit Request conversion custom-field overrides.
 *
 * @param value - Untrusted custom-field override map from the Request action body.
 * @returns A bounded map with normalized field identifiers and JSON-compatible values.
 */
function normalizeRequestConversionCustomFieldValues(
  value: unknown,
): Record<string, CustomFieldValue | null> {
  if (!isRecord(value)) {
    throw new RequestIntakeError(
      400,
      'InvalidRequestIntakeInput',
      'Request conversion custom field values are invalid.',
    )
  }
  const entries = Object.entries(value)
  if (entries.length > 100) {
    throw new RequestIntakeError(
      400,
      'InvalidRequestIntakeInput',
      'Request conversion custom field values are limited to 100 entries.',
    )
  }
  const normalized: Record<string, CustomFieldValue | null> = {}
  for (const [fieldId, fieldValue] of entries) {
    const normalizedFieldId = fieldId.trim()
    if (!/^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/iu.test(normalizedFieldId)) {
      throw new RequestIntakeError(
        400,
        'InvalidRequestIntakeInput',
        'Request conversion custom field ID is invalid.',
      )
    }
    if (fieldValue === null) {
      normalized[normalizedFieldId] = null
    } else if (typeof fieldValue === 'string') {
      if (fieldValue.length > 10_000) {
        throw new RequestIntakeError(
          400,
          'InvalidRequestIntakeInput',
          'Request conversion custom field value is too long.',
        )
      }
      normalized[normalizedFieldId] = fieldValue
    } else if (typeof fieldValue === 'number' && Number.isFinite(fieldValue)) {
      normalized[normalizedFieldId] = fieldValue
    } else if (typeof fieldValue === 'boolean') {
      normalized[normalizedFieldId] = fieldValue
    } else if (
      Array.isArray(fieldValue) &&
      fieldValue.length <= 100 &&
      fieldValue.every((entry): entry is string => typeof entry === 'string') &&
      fieldValue.every((entry) => entry.length <= 10_000)
    ) {
      normalized[normalizedFieldId] = [...fieldValue]
    } else {
      throw new RequestIntakeError(
        400,
        'InvalidRequestIntakeInput',
        'Request conversion custom field value is invalid.',
      )
    }
  }
  return normalized
}

function readPresenceClientId(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{8,128}$/.test(value.trim())) {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Presence client ID is invalid.')
  }

  return value.trim()
}

function readPresenceTyping(value: unknown) {
  if (typeof value !== 'boolean') {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Presence typing state is invalid.')
  }

  return value
}

/**
 * Persists the adapter-produced compact schedule result as the exact replay response.
 *
 * @param workspaceId - Workspace that owns the idempotency reservation.
 * @param token - Reservation token bound to the confirmation request.
 * @param authorizationEndpoints - Server-derived endpoints that influenced the confirmation.
 * @returns Transaction contribution that stores the compact HTTP response.
 */
function createWorkItemScheduleConfirmationIdempotencyTransaction(
  workspaceId: string,
  token: IdempotencyMutationToken,
  authorizationEndpoints: readonly WorkItemScheduleEvaluationRevision[],
): WorkItemIdempotencyTransaction | undefined {
  const transaction = createWorkItemIdempotencyTransaction(workspaceId, token)
  if (!transaction) return undefined
  return {
    async prepare(response) {
      if (
        response.status !== 200 ||
        !isRecord(response.body) ||
        !Array.isArray(response.body.workItems)
      ) {
        throw new WorkItemScheduleError(
          503,
          'InvalidWorkItemScheduleCascadeReceipt',
          'The schedule cascade produced an invalid durable receipt.',
        )
      }
      return transaction.prepare({
        status: 200,
        body: {
          workItems: response.body.workItems,
          authorizationEndpoints,
        },
      })
    },
  }
}

/**
 * Registers the work items HTTP routes on the shared route application.
 *
 * @param routeApp - Hono application that receives the routes.
 */
export function registerWorkItemsRoutes(routeApp: Hono): void {
  /**
   * DynamoDB に保存されたチーム/プロジェクト階層を返す endpoint です。
   *
   * @remarks
   * サイドバー用の directory table を読み、`locale=en` のときだけ英語名を優先します。
   */
  routeApp.get('/api/teams/projects', async (c) => {
    const accessToken = readBearerAccessToken(c)

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const directory = await workspaceDependencies.projectDirectory.getProjectDirectory(
        principal.directoryId,
        readLocale(c),
      )
      return c.json(await filterReadableProjectDirectory(principal, directory))
    } catch (error) {
      if (error instanceof CognitoServiceError) {
        return toAuthErrorResponse(c, error)
      }

      return toProjectDataErrorResponse(c, error)
    }
  })

  /** Returns the authenticated viewer's accessible ordered Project shortcuts. */
  routeApp.get('/api/projects/quick-access', async (c) => {
    const accessToken = readBearerAccessToken(c)

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const [preference, authorizedProjectKeys] = await Promise.all([
        workspaceDependencies.projectDirectory.getProjectQuickAccess(
          principal.directoryId,
          principal.userKey,
          true,
        ),
        getAuthorizedProjectQuickAccessKeys(principal),
      ])

      return c.json({
        ...preference,
        items: preference.items.filter((item) =>
          authorizedProjectKeys.has(createProjectQuickAccessIdentity(item))
        ),
      } satisfies ProjectQuickAccessPreferences)
    } catch (error) {
      if (error instanceof CognitoServiceError) {
        return toAuthErrorResponse(c, error)
      }

      return toProjectDataErrorResponse(c, error)
    }
  })

  /** Replaces the authenticated viewer's complete ordered Project shortcuts. */
  routeApp.put('/api/projects/quick-access', async (c) => {
    const accessToken = readBearerAccessToken(c)

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const input = readProjectQuickAccessInput(await readJson<unknown>(c.req))
      const authorizedProjectKeys = await getAuthorizedProjectQuickAccessKeys(principal)

      if (input.items.some((item) =>
        !authorizedProjectKeys.has(createProjectQuickAccessIdentity(item))
      )) {
        throw new ProjectDataError(
          403,
          'ProjectAccessDenied',
          'One or more Project quick-access references are unavailable.',
        )
      }

      return c.json(await workspaceDependencies.projectDirectory.replaceProjectQuickAccess(
        principal.directoryId,
        principal.userKey,
        input,
      ))
    } catch (error) {
      if (error instanceof CognitoServiceError) {
        return toAuthErrorResponse(c, error)
      }

      return toProjectDataErrorResponse(c, error)
    }
  })

  /**
   * DynamoDB にチームを新規作成する endpoint です。
   */
  routeApp.post('/api/teams', async (c) => {
    const accessToken = readBearerAccessToken(c)

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceAdministration(principal)
      const body = await readJson<CreateTeamRequestBody>(c.req)

      const response = await workspaceDependencies.projectDirectory.createTeam(
        principal.directoryId,
        body ?? {},
        createApiMutationContext(c, principal, body ?? {}),
        principal.userKey,
      )
      // Projects from the stored row, fenced like renames, so a delayed creation projection
      // cannot undo a rename or recreate the document of an archived Team.
      await projectTeamSearchDocumentBestEffort(principal.directoryId, response.team.id, 'team creation')
      return c.json(response, 201)
    } catch (error) {
      if (error instanceof CognitoServiceError) {
        return toAuthErrorResponse(c, error)
      }

      return toProjectDataErrorResponse(c, error)
    }
  })

  /**
   * DynamoDB にチーム配下のプロジェクトを新規作成する endpoint です。
   */
  routeApp.post('/api/teams/:teamId/projects', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!teamId) {
      return c.json({ message: 'Team ID is required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceAdministration(principal)
      const body = await readJson<CreateProjectRequestBody>(c.req) ?? {}
      delete body.idempotencyResourceId

      const response = await workspaceDependencies.projectDirectory.createProject(
        principal.directoryId,
        teamId,
        body,
        {
          userKey: principal.userKey,
          workspaceMemberVersion: principal.workspaceMember.version,
        },
        createApiMutationContext(c, principal, { teamId, ...body }),
      )
      // Projects from the stored row, fenced like renames and charter edits, so a delayed creation
      // projection cannot undo them or recreate the document of an archived Project.
      await projectProjectSearchDocumentBestEffort(
        principal.directoryId,
        teamId,
        response.project.id,
        'project creation',
      )
      return c.json(response, 201)
    } catch (error) {
      if (error instanceof CognitoServiceError) {
        return toAuthErrorResponse(c, error)
      }

      return toProjectDataErrorResponse(c, error)
    }
  })

  /**
   * DynamoDB 上のチームをアーカイブする endpoint です。
   */
  routeApp.patch('/api/teams/:teamId/archive', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!teamId) {
      return c.json({ message: 'Team ID is required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceAdministration(principal)
      const expectedPlanningRevision = await requirePlanningTeamScopeIsUnused(
        principal.directoryId,
        teamId,
      )

      const response = await workspaceDependencies.projectDirectory.archiveTeam(
        principal.directoryId,
        teamId,
        createApiMutationContext(c, principal, { teamId }),
        expectedPlanningRevision,
      )
      // Removes the search document unless a restore already projected a newer one.
      await projectTeamSearchDocumentBestEffort(principal.directoryId, teamId, 'team archive')
      return c.json(response)
    } catch (error) {
      if (error instanceof CognitoServiceError) {
        return toAuthErrorResponse(c, error)
      }

      return toProjectDataErrorResponse(c, error)
    }
  })

  /**
   * DynamoDB 上のチーム配下プロジェクトをアーカイブする endpoint です。
   */
  routeApp.patch('/api/teams/:teamId/projects/:projectId/archive', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const projectId = c.req.param('projectId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!teamId) {
      return c.json({ message: 'Team ID is required.' }, 400)
    }

    if (!projectId) {
      return c.json({ message: 'Project ID is required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceAdministration(principal)
      const archiveGuard = await requirePlanningProjectScopeIsUnused(
        principal.directoryId,
        teamId,
        projectId,
      )

      const response = await workspaceDependencies.projectDirectory.archiveProject(
        principal.directoryId,
        teamId,
        projectId,
        createApiMutationContext(c, principal, { teamId, projectId }),
        archiveGuard.expectedPlanningRevision,
        archiveGuard.workItemRevisionGuards,
      )
      // Removes the search document unless a restore already projected a newer one.
      await projectProjectSearchDocumentBestEffort(
        principal.directoryId,
        teamId,
        projectId,
        'project archive',
      )
      return c.json(response)
    } catch (error) {
      if (error instanceof CognitoServiceError) {
        return toAuthErrorResponse(c, error)
      }

      return toProjectDataErrorResponse(c, error)
    }
  })

  /** Workspace admin が explicit triage transition または Work Item conversion を実行します。 */
  routeApp.post('/api/request-submissions/:submissionId/actions', async (c) => {
    try {
      const principal = await requireRequestAdministration(c)
      requireWorkspaceBusinessWrite(principal)
      const submissionId = c.req.param('submissionId')
      const body = await readJson<RequestSubmissionActionInput>(c.req)
      if (!body || !isRecord(body) || typeof body.action !== 'string') {
        throw new RequestIntakeError(400, 'InvalidRequestIntakeInput', 'Request action is required.')
      }
      if (
        body.action !== 'assign' &&
        body.action !== 'request-more-info' &&
        body.action !== 'reject' &&
        body.action !== 'mark-duplicate' &&
        body.action !== 'convert'
      ) {
        throw new RequestIntakeError(400, 'InvalidRequestIntakeInput', 'Request action is invalid.')
      }
      if (
        body.action === 'convert' &&
        body.workItemTypeId !== undefined &&
        (typeof body.workItemTypeId !== 'string' ||
          !/^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/iu.test(body.workItemTypeId.trim()))
      ) {
        throw new RequestIntakeError(
          400,
          'InvalidRequestIntakeInput',
          'Work Item Type ID is invalid.',
        )
      }
      if (body.action === 'convert' && body.customFieldValues !== undefined) {
        body.customFieldValues = normalizeRequestConversionCustomFieldValues(
          body.customFieldValues,
        )
      }
      if (body.action !== 'convert') {
        if (body.action === 'assign') {
          if (
            body.assigneeUserId !== null &&
            (typeof body.assigneeUserId !== 'string' || !body.assigneeUserId.trim())
          ) {
            throw new RequestIntakeError(400, 'InvalidRequestIntakeInput', 'Request assignee is required.')
          }
          if (typeof body.assigneeUserId === 'string') {
            await requireActiveWorkspaceAssignee(principal.directoryId, body.assigneeUserId)
          }
        }
        const submission = await workItemDependencies.requestIntake.getSubmission(
          principal.directoryId,
          submissionId,
        )
        const triageEntry = await readRequestTriageEntry(principal.directoryId, submission)
        const triageContribution = await createRequestActionTriageContribution(
          c,
          principal,
          submission,
          triageEntry,
          body,
        )
        if (triageContribution.replayed) return c.json(submission)
        return c.json(await workItemDependencies.requestIntake.applyAction(
          principal.directoryId,
          submissionId,
          { id: principal.userKey },
          body,
          triageContribution.contribution.transactItems,
        ))
      }
      const submission = await workItemDependencies.requestIntake.getSubmission(principal.directoryId, submissionId)
      if (submission.status === 'converted' && submission.workItem) {
        // The conversion committed with its Work Item; only a projection the first send missed
        // is restored, without converting again.
        await repairReplayedWorkItemSearchDocumentBestEffort(
          principal.directoryId,
          submission.workItem.teamId,
          submission.workItem.workItemId,
          'Request conversion replay',
          c.req.header('X-Correlation-Id'),
        )
        return c.json(submission)
      }
      const triageEntry = await readRequestTriageEntry(principal.directoryId, submission)
      const workspaceCalendarPolicy = await readWorkspaceWorkItemCalendarPolicy(principal.directoryId)
      const conversion = triageEntry.retention.redactedAt !== undefined
        ? createRetentionSafeRequestWorkItemInput(submission, body, workspaceCalendarPolicy)
        : createRequestWorkItemInput(submission, body, workspaceCalendarPolicy)
      const teamContext = await requireTeamPermission(principal, conversion.target.teamId, 'member')
      requireAssignedProjectPermission(
        principal,
        teamContext,
        conversion.target.projectId,
        'member',
      )
      await validateRequestRoutingTarget(
        principal.directoryId,
        conversion.target,
        body.target?.workflowStatusId === undefined ? undefined : body.workItemTypeId,
      )
      if (conversion.target.teamId !== triageEntry.teamId) {
        throw new RequestIntakeError(
          409,
          'RequestTriageTeamConflict',
          'A Triage-backed Request must be accepted in its current Team.',
        )
      }
      if (triageEntry.state !== 'pending' && triageEntry.state !== 'needs-information' &&
        triageEntry.state !== 'snoozed') {
        throw new RequestIntakeError(
          409,
          'RequestTriageStateConflict',
          'The corresponding Triage entry is already resolved.',
        )
      }
      const triageAction: AcceptCreateTriageAction = {
        action: 'accept',
        mode: 'create',
        expectedRevision: triageEntry.revision,
        ...(conversion.input.workItemTypeId
          ? { workItemTypeId: conversion.input.workItemTypeId }
          : {}),
        ...(body.customFieldValues === undefined
          ? {}
          : { customFieldValues: body.customFieldValues }),
      }
      const triageIdempotency = {
        key: c.req.header('Idempotency-Key')?.trim() ||
          `request-conversion:${submissionId}:${body.expectedRevision}`,
        fingerprint: createTriageInputFingerprint({
          workspaceId: principal.directoryId,
          teamId: conversion.target.teamId,
          entryId: triageEntry.id,
          action: triageAction,
        }),
      }
      const deterministicIssueId = createDeterministicTriageWorkItemId(
        principal.directoryId,
        conversion.target.teamId,
        triageEntry.id,
      )
      const normalized = normalizeTeamIssueInput({
        ...conversion.input,
        // The Request becomes a Work Item of its target Team and Project, so it takes their
        // shared calendar (ADR 0058).
        schedule: await applySharedCalendarToNewSchedule(
          principal.directoryId,
          {
            teamId: conversion.target.teamId,
            ...(conversion.target.projectId ? { projectId: conversion.target.projectId } : {}),
          },
          conversion.input.schedule,
        ),
        idempotentIssueId: deterministicIssueId,
        idempotentRequestDigest: triageIdempotency.fingerprint,
      }, teamContext.team)
      const newWorkItemProjectFence = await requireAssignedProjectAcceptsNewWorkItems(
        principal.directoryId,
        teamContext.team,
        readAssignedProjectId(normalized.assignedProjectId),
      )
      const resolvedConfiguration = await workItemDependencies.workItemConfigurations.getTeamConfiguration(
        principal.directoryId,
        conversion.target.teamId,
      )
      const conversionInput = {
        ...normalized,
        customFieldValues: filterRequestConversionCustomFieldValues(
          resolvedConfiguration.configuration,
          normalized.workItemTypeId,
          normalized.customFieldValues,
          conversion.target.projectId,
        ),
      }
      const configured = await prepareConfiguredCreateWorkItem(
        principal.directoryId,
        conversion.target.teamId,
        conversionInput,
        resolvedConfiguration,
        createPersonWorkflowRulePrincipal(principal, teamContext),
        { fallbackToTypeInitialStatus: body.target?.workflowStatusId === undefined },
      )
      const authorizationConditionChecks = await createTriageProjectAuthorizationConditionChecks(
        principal,
        teamContext,
        principal.directoryId,
        conversion.target.teamId,
        conversion.target.projectId,
      )
      const guardedConfigured = {
        ...(authorizationConditionChecks.length === 0
          ? configured
          : {
              ...configured,
              authorizationConditionChecks: mergeTriageConditionChecks(
                configured.authorizationConditionChecks ?? [],
                authorizationConditionChecks,
              ),
            }),
        ...newWorkItemProjectFence,
      };
      await requireActiveWorkspaceAssignee(
        principal.directoryId,
        readTeamIssueAssigneeUserId(guardedConfigured),
      )
      const triageOccurredAt = new Date().toISOString()
      const triageAcceptance = createTriageAcceptanceTransactionItems({
        tableName: getEnv('REQUEST_INTAKE_TABLE_NAME') ?? 'mukuroji-request-intake-local',
        entry: triageEntry,
        action: triageAction,
        canonicalWorkItem: {
          teamId: conversion.target.teamId,
          workItemId: deterministicIssueId,
          ...(typeof configured.workItemTypeId === 'string'
            ? { workItemTypeId: configured.workItemTypeId }
            : {}),
          ...(conversion.target.projectId
            ? { projectId: conversion.target.projectId }
            : {}),
        },
        actorId: principal.userKey,
        now: triageOccurredAt,
        idempotency: triageIdempotency,
      })
      const stored = await workItemDependencies.teamIssues.createTeamIssue(
        principal.directoryId,
        conversion.target.teamId,
        guardedConfigured,
        principal.userKey,
        createApiMutationContext(c, principal, {
          submissionId,
          action: 'convert',
          target: conversion.target,
        }),
        {
          tableName: getEnv('REQUEST_INTAKE_TABLE_NAME') ?? 'mukuroji-request-intake-local',
          scopeKey: `WORKSPACE#${principal.directoryId}`,
          recordKey: `SUBMISSION#${submissionId}`,
          expectedRevision: body.expectedRevision,
          actorId: principal.userKey,
          submissionId,
          events: submission.events,
          ...(submission.requesterUserId
            ? {
                requester: {
                  memberKey: submission.requesterUserId,
                  formTitle: resolveRequestFormTitle(submission),
                },
              }
            : {}),
        },
        {
          entryId: triageAcceptance.entry.id,
          occurredAt: triageOccurredAt,
          transactItems: triageAcceptance.transactItems,
          origin: deriveTriageWorkItemOrigin(triageEntry.source.kind, triageEntry.requester.guest),
        },
      )
      const created = await hydrateCreateTeamIssueResponse(stored, principal.directoryId)
      // A replay is repaired from the row stored now instead of writing no relations, so it
      // restores a projection the first send missed without erasing what changed since.
      await projectCreatedWorkItemSearchDocumentBestEffort(
        principal.directoryId,
        created.issue,
        stored.idempotentReplay === true,
        'Request conversion',
        c.req.header('X-Correlation-Id'),
      )
      return c.json(await workItemDependencies.requestIntake.completeConversion(
        principal.directoryId,
        submissionId,
        { id: principal.userKey },
        {
          expectedRevision: body.expectedRevision,
          workItem: {
            teamId: created.issue.teamId,
            workItemId: created.issue.id,
            ...(created.issue.assignedProjectId
              ? { projectId: created.issue.assignedProjectId }
              : {}),
          },
        },
      ))
    } catch (error) {
      return toRequestIntakeErrorResponse(c, error)
    }
  })

  /** 同一 Team 内の Work Item 間へ reciprocal relation を作成します。 */
  routeApp.post('/api/teams/:teamId/issues/:issueId/relations', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')
    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }
    if (!teamId || !issueId) {
      return c.json({ message: 'Team ID and Work Item ID are required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessWrite(principal)
      const body = await readJson<Record<string, unknown>>(c.req) ?? {}
      const relationType = readCreatableWorkItemRelationType(body.type)
      const targetWorkItemId = readRequiredString(
        body.targetWorkItemId,
        'Target Work Item ID is required.',
      )
      const expectedGraphRevision = readNonNegativeRevision(
        body.expectedGraphRevision,
        'Relation graph revision',
      )
      const endpoints = await authorizeRelationMutation(principal, teamId, issueId, targetWorkItemId)
      const resolvedConfiguration = relationType === 'parent'
        ? await workItemDependencies.workItemConfigurations.getTeamConfiguration(
            principal.directoryId,
            teamId,
          )
        : undefined
      if (resolvedConfiguration) {
        assertWorkItemChildTypeAllowed(
          resolvedConfiguration.configuration,
          endpoints.target.workItemTypeId,
          endpoints.source.workItemTypeId,
        )
      }
      const response = await workItemDependencies.workItemConfigurations.createRelation(
        principal.directoryId,
        teamId,
        {
          sourceWorkItemId: issueId,
          targetWorkItemId,
          type: relationType,
          expectedGraphRevision,
          sourceExpectedRevision: endpoints.source.revision,
          targetExpectedRevision: endpoints.target.revision,
          sourceAssignedProjectId: endpoints.source.assignedProjectId,
          targetAssignedProjectId: endpoints.target.assignedProjectId,
        },
        resolvedConfiguration
          ? createWorkItemConfigurationGuardConditionChecks(
              getWorkItemConfigurationTableName(),
              principal.directoryId,
              teamId,
              resolvedConfiguration,
            )
          : undefined,
        {
          context: createApiMutationContext(c, principal, { teamId, issueId, ...body }),
          actorMemberKey: principal.userKey,
        },
      )
      await Promise.all([
        refreshWorkItemSearchDocumentBestEffort(
          principal.directoryId,
          teamId,
          issueId,
          'Work Item relation creation',
        ),
        refreshWorkItemSearchDocumentBestEffort(
          principal.directoryId,
          teamId,
          targetWorkItemId,
          'Work Item reciprocal relation creation',
        ),
      ])
      return c.json(response, 201)
    } catch (error) {
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })

  /** 同一 Team 内の reciprocal relation を削除します。 */
  routeApp.delete('/api/teams/:teamId/issues/:issueId/relations/:targetWorkItemId/:relationType', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')
    const targetWorkItemId = c.req.param('targetWorkItemId')
    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }
    if (!teamId || !issueId || !targetWorkItemId) {
      return c.json({ message: 'Team ID and Work Item IDs are required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessWrite(principal)
      const body = await readJson<Record<string, unknown>>(c.req) ?? {}
      const relationType = readWorkItemRelationType(c.req.param('relationType'))
      const expectedGraphRevision = readNonNegativeRevision(
        body.expectedGraphRevision,
        'Relation graph revision',
      )
      const endpoints = await authorizeRelationMutation(principal, teamId, issueId, targetWorkItemId)
      const response = await workItemDependencies.workItemConfigurations.deleteRelation(
        principal.directoryId,
        teamId,
        {
          sourceWorkItemId: issueId,
          targetWorkItemId,
          type: relationType,
          expectedGraphRevision,
          sourceExpectedRevision: endpoints.source.revision,
          targetExpectedRevision: endpoints.target.revision,
          sourceAssignedProjectId: endpoints.source.assignedProjectId,
          targetAssignedProjectId: endpoints.target.assignedProjectId,
        },
        {
          context: createApiMutationContext(c, principal, {
            teamId,
            issueId,
            targetWorkItemId,
            relationType,
            ...body,
          }),
          actorMemberKey: principal.userKey,
          notificationEndpoints: new Map([endpoints.source, endpoints.target].map((endpoint) => [
            endpoint.id,
            toRelationNotificationEndpoint(teamId, endpoint),
          ])),
        },
      )
      await Promise.all([
        refreshWorkItemSearchDocumentBestEffort(
          principal.directoryId,
          teamId,
          issueId,
          'Work Item relation deletion',
        ),
        refreshWorkItemSearchDocumentBestEffort(
          principal.directoryId,
          teamId,
          targetWorkItemId,
          'Work Item reciprocal relation deletion',
        ),
      ])
      return c.json(response)
    } catch (error) {
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })

  /**
   * Work Item の親を 1 回の原子的な置換で設定・付け替え・解除します。
   *
   * Body は `{ parentWorkItemId: string | null, expectedGraphRevision: number }` です。
   */
  routeApp.put('/api/teams/:teamId/issues/:issueId/parent', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')
    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }
    if (!teamId || !issueId) {
      return c.json({ message: 'Team ID and Work Item ID are required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessWrite(principal)
      const body = await readJson<Record<string, unknown>>(c.req) ?? {}
      const parentWorkItemId = body.parentWorkItemId === null
        ? null
        : readRequiredString(body.parentWorkItemId, 'Parent Work Item ID is required.')
      const expectedGraphRevision = readNonNegativeRevision(
        body.expectedGraphRevision,
        'Relation graph revision',
      )
      if (body.hierarchyRank !== undefined && !isWorkItemHierarchyRank(body.hierarchyRank)) {
        throw new WorkItemConfigurationError(
          400,
          'InvalidWorkItemHierarchyRank',
          'The hierarchy rank must be 1 to 64 lowercase base-36 digits that do not end in 0.',
        )
      }
      const hierarchyRank = body.hierarchyRank
      const currentParents = await workItemDependencies.workItemConfigurations.listRelations(
        principal.directoryId,
        teamId,
        issueId,
        { types: ['parent'] },
      )
      if (currentParents.relations.length > 1) {
        throw new WorkItemConfigurationError(
          409,
          'WorkItemRelationInconsistent',
          'The Work Item has more than one parent. Remove the extra parent relations first.',
        )
      }
      const currentParentWorkItemId = currentParents.relations[0]?.targetWorkItemId
      const endpoints = await authorizeParentReplacementEndpoints(principal, teamId, [
        issueId,
        ...(currentParentWorkItemId ? [currentParentWorkItemId] : []),
        ...(parentWorkItemId ? [parentWorkItemId] : []),
      ])
      const child = readParentReplacementEndpoint(endpoints, issueId)
      const nextParent = parentWorkItemId
        ? readParentReplacementEndpoint(endpoints, parentWorkItemId)
        : undefined
      const resolvedConfiguration = nextParent
        ? await workItemDependencies.workItemConfigurations.getTeamConfiguration(
            principal.directoryId,
            teamId,
          )
        : undefined
      if (resolvedConfiguration && nextParent) {
        assertWorkItemChildTypeAllowed(
          resolvedConfiguration.configuration,
          endpoints.get(nextParent.workItemId)?.workItemTypeId,
          endpoints.get(issueId)?.workItemTypeId,
        )
      }
      const response = await workItemDependencies.workItemConfigurations.replaceParent(
        principal.directoryId,
        teamId,
        {
          child,
          ...(currentParentWorkItemId
            ? { currentParent: readParentReplacementEndpoint(endpoints, currentParentWorkItemId) }
            : {}),
          ...(nextParent ? { nextParent } : {}),
          expectedGraphRevision,
          ...(hierarchyRank === undefined ? {} : { hierarchyRank }),
        },
        resolvedConfiguration
          ? createWorkItemConfigurationGuardConditionChecks(
              getWorkItemConfigurationTableName(),
              principal.directoryId,
              teamId,
              resolvedConfiguration,
            )
          : undefined,
        {
          context: createApiMutationContext(c, principal, { teamId, issueId, ...body }),
          actorMemberKey: principal.userKey,
        },
      )
      if (response.previousParentWorkItemId !== response.parentWorkItemId) {
        await refreshWorkItemSearchDocumentBestEffort(
          principal.directoryId,
          teamId,
          issueId,
          'Work Item parent replacement',
        )
      }
      return c.json(response)
    } catch (error) {
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })

  /**
   * 現在ユーザーが参照できる canonical Work Item を Workspace 横断で返します。
   *
   * `limit` または `cursor` を付けると `{ workItems, nextCursor? }` の page を返します。
   * どちらも無い旧来の request は全件を返し、200 件を超えると 413 で fail-closed にします。
   * `involvement=mine`、`teamId`、`projectId`、`statusCategory`、`open=true` は server 側で絞ります。
   */
  routeApp.get('/api/work-items', async (c) => {
    const accessToken = readBearerAccessToken(c)

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const includeArchived = readOptionalIncludeArchivedQuery(c.req.query('includeArchived'))
      const query = readWorkspaceWorkItemListQuery(
        (name) => c.req.query(name),
        (name) => c.req.queries(name),
        principal,
      )
      const contexts = await resolveAccessibleWorkItemTeamContexts(principal, {
        ...(query.filter.teamId ? { teamId: query.filter.teamId } : {}),
        ...(query.filter.projectId ? { projectId: query.filter.projectId } : {}),
      })
      if (query.paged) {
        const page = await readAccessibleWorkItemPage(principal, contexts, {
          limit: query.limit,
          ...(query.cursor ? { cursor: query.cursor } : {}),
          includeArchived,
          filter: query.filter,
        })
        const hydrated = await hydrateWorkItemsResponse(
          { workItems: page.workItems },
          principal.directoryId,
        )
        const contextByTeamId = new Map(contexts.map((context) => [context.team.id, context]))
        const canEdit = createListedWorkItemEditCheck(principal)
        const workItems: WorkspaceWorkItemListItem[] = hydrated.workItems.map((workItem) => {
          const context = contextByTeamId.get(workItem.teamId)
          return {
            ...workItem,
            viewerCanEdit: context !== undefined && canEdit(context, workItem.assignedProjectId),
          }
        })
        return c.json({
          ...hydrated,
          workItems,
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        } satisfies WorkspaceWorkItemPage<WorkspaceWorkItemListItem>)
      }
      // The legacy unpaged response stops reading as soon as it passes its 200-item limit.
      const workItems = await readAllAccessibleWorkItems(principal, contexts, {
        includeArchived,
        filter: query.filter,
        maxItems: WORK_ITEMS_RESPONSE_LIMIT,
      })
      return c.json(await hydrateWorkItemsResponse({ workItems }, principal.directoryId))
    } catch (error) {
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })

  /**
   * Lists the Work Item key prefixes of the Teams whose Work Items the caller can read.
   *
   * Clients link only key-shaped text with one of these prefixes, so words such as `UTF-8` stay
   * text. A Team the caller cannot read is left out, as a key lookup would reveal nothing either.
   */
  routeApp.get('/api/work-items/key-prefixes', async (c) => {
    const accessToken = readBearerAccessToken(c)

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const [contexts, assignments] = await Promise.all([
        resolveAccessibleWorkItemTeamContexts(principal),
        workItemDependencies.teamIssues.listWorkItemKeyPrefixes(principal.directoryId),
      ])
      const readableTeamIds = new Set(contexts.map((context) => context.team.id))
      const prefixes = [...new Set(assignments
        .filter((assignment) => readableTeamIds.has(assignment.teamId))
        .map((assignment) => assignment.keyPrefix))]
        .sort()
      return c.json({ prefixes } satisfies WorkItemKeyPrefixesResponse)
    } catch (error) {
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })

  /**
   * Resolves a Work Item key such as `ABC-123` to the Work Item it names.
   *
   * Answers 404 alike for text that is not a key, an unused key, a deleted Work Item, and a
   * Work Item the caller cannot read, so a key reveals nothing to someone without access.
   */
  routeApp.get('/api/work-items/keys/:key', async (c) => {
    const accessToken = readBearerAccessToken(c)

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    const notFound = () => c.json({
      code: 'WorkItemKeyNotFound',
      message: 'No readable Work Item has this key.',
    }, 404)
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const location = await resolveReadableWorkItemKey(principal, c.req.param('key'))
      if (!location) return notFound()
      return c.json(location satisfies WorkItemKeyLookupResponse)
    } catch (error) {
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })

  /** 現在ユーザーが参照できる Work Item の件数を Team と Project ごとに集計して返します。 */
  routeApp.get('/api/work-items/summary', async (c) => {
    const accessToken = readBearerAccessToken(c)

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const contexts = await resolveAccessibleWorkItemTeamContexts(principal)
      const summary = await summarizeAccessibleWorkItems(principal, contexts, new Date())
      const profiles = await readAssigneeProfiles(
        principal.directoryId,
        summary.buckets.flatMap((bucket) => bucket.assignees.map((assignee) => assignee.id)),
      )
      return c.json({
        ...summary,
        buckets: summary.buckets.map((bucket) => ({
          ...bucket,
          assignees: bucket.assignees.map((assignee) => {
            const profile = profiles.get(assignee.id)
            return { id: assignee.id, label: profile?.name ?? profile?.email ?? assignee.id }
          }),
        })),
      })
    } catch (error) {
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })

  /**
   * Cognito user pool からプロジェクト権限付与候補 user を検索する endpoint です。
   */
  routeApp.get('/api/projects/:projectId/users', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const projectId = c.req.param('projectId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!projectId) {
      return c.json({ message: 'Project ID is required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      await requireProjectPermission(principal, projectId, 'manager')

      return c.json(await listActiveWorkspaceCognitoUsers(principal.directoryId, c))
    } catch (error) {
      if (error instanceof CognitoServiceError) {
        return toCognitoDirectoryErrorResponse(c, error)
      }

      return toProjectDataErrorResponse(c, error)
    }
  })

  /**
   * DynamoDB に保存されたプロジェクトメンバー一覧を返す endpoint です。
   */
  routeApp.get('/api/projects/:projectId/members', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const projectId = c.req.param('projectId')
    const teamIdCandidate = c.req.query('teamId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!projectId) {
      return c.json({ message: 'Project ID is required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const teamId = teamIdCandidate === undefined
        ? undefined
        : readPlanningIdentifier(teamIdCandidate, 'Team ID')
      if (teamId === undefined) {
        await requireProjectPermission(principal, projectId, 'member')
      } else {
        await requirePlanningUpdateProjectPermission(principal, teamId, projectId, 'member')
      }

      const [response, viewerCanManage] = await Promise.all([
        hydrateProjectMembersResponse(
          await workspaceDependencies.projectDirectory.getProjectMembers(
            principal.directoryId,
            projectId,
            teamId,
          ),
          principal.directoryId,
        ),
        canManageProjectMembers(principal, projectId),
      ])

      // The members tab shows the editing controls from this flag, so Enterprise roles that grant
      // Project management count the same as a legacy manager row (#872).
      return c.json({ ...response, viewerCanManage })
    } catch (error) {
      if (error instanceof CognitoServiceError) {
        return toCognitoDirectoryErrorResponse(c, error)
      }

      return toProjectDataErrorResponse(c, error)
    }
  })

  /**
   * DynamoDB に保存されたプロジェクトメンバーの role を作成または更新する endpoint です。
   */
  routeApp.patch('/api/projects/:projectId/members/:memberKey', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const projectId = c.req.param('projectId')
    const memberKey = c.req.param('memberKey')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!projectId) {
      return c.json({ message: 'Project ID is required.' }, 400)
    }

    if (!memberKey) {
      return c.json({ message: 'Member key is required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessWrite(principal)
      await requireProjectPermission(principal, projectId, 'manager')
      const body = await readJson<UpdateProjectMemberRequestBody>(c.req)
      const profile = await authenticationDependencies.cognito.getUserProfile(memberKey)
      const activeMember = await workspaceDependencies.workspaceAccess.getActiveMember(principal.directoryId, profile.id)
      // A member whose access expired keeps an active row until their roles are handed over, so
      // their Project role can still be lowered, but never raised or newly given (ADR 0095).
      const expiredMember = activeMember
        ? undefined
        : await workspaceDependencies.workspaceAccess.getMember(principal.directoryId, profile.id)
      const workspaceMember = activeMember ??
        (expiredMember?.status === 'active' ? expiredMember : undefined)

      if (!workspaceMember) {
        throw new WorkspaceAccessError(
          409,
          'WorkspaceMemberInactive',
          'Only active Workspace members can be assigned to a project.',
        )
      }

      return c.json(
        await hydrateProjectMemberUpdateResponse(
          await workspaceDependencies.projectDirectory.updateProjectMember(
            principal.directoryId,
            projectId,
            profile.id,
            {
              ...body,
              email: profile.email,
              // The member row holds the display name members set (ADR 0074).
              name: workspaceMember.name?.trim() || undefined,
            },
            workspaceMember.version,
            createApiMutationContext(c, principal, {
              projectId,
              memberKey: profile.id,
              ...body,
            }),
            activeMember ? {} : { demotionOnly: true },
          ),
          principal.directoryId,
        ),
      )
    } catch (error) {
      if (error instanceof CognitoServiceError) {
        return toCognitoDirectoryErrorResponse(c, error)
      }

      return toProjectDataErrorResponse(c, error)
    }
  })

  /**
   * DynamoDB からプロジェクトメンバーの role を削除する endpoint です。
   */
  routeApp.delete('/api/projects/:projectId/members/:memberKey', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const projectId = c.req.param('projectId')
    const memberKey = c.req.param('memberKey')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!projectId) {
      return c.json({ message: 'Project ID is required.' }, 400)
    }

    if (!memberKey) {
      return c.json({ message: 'Member key is required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessWrite(principal)
      await requireProjectPermission(principal, projectId, 'manager')
      const targetWorkspaceMember = await workspaceDependencies.workspaceAccess.getMember(
        principal.directoryId,
        memberKey,
      )

      return c.json(
        await workspaceDependencies.projectDirectory.removeProjectMember(
          principal.directoryId,
          projectId,
          memberKey,
          createApiMutationContext(c, principal, { projectId, memberKey }),
          targetWorkspaceMember === undefined
            ? { exists: false }
            : {
                exists: true,
                version: targetWorkspaceMember.version,
                status: targetWorkspaceMember.status,
              },
        ),
      )
    } catch (error) {
      if (error instanceof CognitoServiceError) {
        return toAuthErrorResponse(c, error)
      }

      return toProjectDataErrorResponse(c, error)
    }
  })

  /**
   * Team の Work Item 階層（outline 順、WBS 番号、親への roll-up）を返します。
   *
   * Archive 済みの Work Item は含みません。閲覧できない Work Item は返さず、roll-up にも数えません。
   */
  routeApp.get('/api/teams/:teamId/work-item-hierarchy', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }
    if (!teamId) {
      return c.json({ message: 'Team ID is required.' }, 400)
    }
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const context = await requireTeamPermission(principal, teamId, 'viewer')
      return c.json(await readTeamWorkItemHierarchy(
        principal.directoryId,
        context.team.id,
        (issue) => filterAccessibleTeamIssues([issue], principal, context).length > 0,
      ))
    } catch (error) {
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })

  /**
   * Counts the open direct children of a Work Item, so the Web can ask before completing a
   * parent under the Team's `warn` completion policy.
   */
  routeApp.get('/api/teams/:teamId/issues/:issueId/children/open-count', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')
    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }
    if (!teamId || !issueId) {
      return c.json({ message: 'Team ID and issue ID are required.' }, 400)
    }
    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const context = await requireTeamPermission(principal, teamId, 'viewer')
      const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
        principal.directoryId,
        context.team.id,
        issueId,
        { consistentIssueRead: true, includeEvents: false },
      )
      requireAssignedProjectPermission(principal, context, detail.issue.assignedProjectId, 'viewer')
      const openChildCount = await readOpenWorkItemChildCount(
        principal.directoryId,
        context.team.id,
        detail.issue,
        (issue) => filterAccessibleTeamIssues([issue], principal, context).length > 0,
      )
      return c.json({ openChildCount } satisfies WorkItemOpenChildCountResponse)
    } catch (error) {
      if (error instanceof CognitoServiceError) {
        return toCognitoDirectoryErrorResponse(c, error)
      }
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })

  /**
   * DynamoDB に保存されたチーム所有 Issue 一覧を返す endpoint です。
   */
  routeApp.get('/api/teams/:teamId/issues', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!teamId) {
      return c.json({ message: 'Team ID is required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const context = await requireTeamPermission(principal, teamId, 'viewer')
      const includeArchived = readOptionalIncludeArchivedQuery(c.req.query('includeArchived'))
      const workItemTypeId = readOptionalWorkItemTypeIdQuery(c.req.query('workItemTypeId'))
      const pageQuery = readScopedWorkItemPageQuery((name) => c.req.query(name))
      const scheduleFilter = readScopedWorkItemScheduleFilter((name) => c.req.query(name))
      const scope = {
        kind: 'team',
        id: context.team.id,
        includeArchived,
        ...(workItemTypeId ? { workItemTypeId } : {}),
        ...(scheduleFilter ? { scheduleFilter } : {}),
      } satisfies ScopedWorkItemListScope
      const isReadable = (issue: TeamIssueResponseItem) =>
        filterAccessibleTeamIssues([issue], principal, context).length > 0

      if (pageQuery.paged) {
        const page = await readScopedWorkItemPage(
          principal.directoryId,
          scope,
          pageQuery,
          isReadable,
        )
        const hydrated = await hydrateTeamIssuesResponse({
          teamId: context.team.id,
          issues: page.issues,
        }, principal.directoryId)
        return c.json({
          teamId: hydrated.teamId,
          issues: hydrated.issues,
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        } satisfies TeamWorkItemListPage<TeamIssueResponseItem>)
      }

      return c.json(await hydrateTeamIssuesResponse({
        teamId: context.team.id,
        issues: await readScopedWorkItemsWithinLegacyLimit(
          principal.directoryId,
          scope,
          isReadable,
        ),
      }, principal.directoryId))
    } catch (error) {
      if (error instanceof CognitoServiceError) {
        return toCognitoDirectoryErrorResponse(c, error)
      }

      return toProjectDataErrorResponse(c, error)
    }
  })

  /**
   * DynamoDB にチーム所有 Issue を新規作成する endpoint です。
   */
  routeApp.post('/api/teams/:teamId/issues', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!teamId) {
      return c.json({ message: 'Team ID is required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessWrite(principal)
      const context = await requireTeamPermission(principal, teamId, 'member')
      const rawRequestBody = await readJson<unknown>(c.req)
      if (!rawRequestBody) {
        throw new ProjectDataError(400, 'InvalidProjectWrite', 'Work Item body is required.')
      }
      // Built from public fields only; the raw body never reaches the adapter input.
      const requestBody = readPublicWorkItemCreateBody(rawRequestBody)
      const documentSource = readWebWorkItemCreateDocumentSource(rawRequestBody)
      const duplicateSource = readWebWorkItemCreateDuplicateSource(rawRequestBody)
      const idempotentCreate = deriveWebWorkItemCreateIdentity({
        workspaceId: principal.directoryId,
        actorUserId: principal.userKey,
        idempotencyKey: readWebWorkItemCreateIdempotencyKey(c.req.header('Idempotency-Key'), requestBody),
        teamId,
        ...(documentSource ? { documentSourceKey: stableDigestStringify(documentSource) } : {}),
        // The same key with another source is another request, refused like any other body change.
        input: duplicateSource ? { ...requestBody, duplicateOf: duplicateSource } : requestBody,
      })
      if (documentSource && !idempotentCreate) {
        throw new ProjectDataError(
          400,
          'DocumentWorkItemSourceRequiresIdempotencyKey',
          'A Work Item made from a Document element needs an Idempotency-Key.',
        )
      }
      // Which Work Item an element became is told only to an editor of the Document, also when
      // this member's own earlier send made it.
      if (documentSource) {
        await requireDocumentWorkItemConversionEditor(principal, documentSource.documentId)
      }
      const replayedResponse = await replayIdempotentWorkItemCreate(idempotentCreate, {
        findStoredCreate: async (identity) => workItemDependencies.teamIssues.findIdempotentTeamIssueCreate?.(
          principal.directoryId,
          teamId,
          identity.issueId,
          identity.requestDigest,
        ),
        requireReadable: async (assignedProjectId) => {
          await requireCreatedWorkItemReadable(principal, teamId, assignedProjectId)
          // A conversion's result is linked to the element next, so it must stay linkable.
          if (documentSource && idempotentCreate) {
            await requireDocumentConversionLinkable(principal, teamId, idempotentCreate.issueId)
          }
        },
        present: (stored) => hydrateCreateTeamIssueResponse(stored, principal.directoryId),
        repairSearchProjection: (workItemId) => repairReplayedWorkItemSearchDocumentBestEffort(
          principal.directoryId,
          teamId,
          workItemId,
          'Work Item creation',
          c.req.header('X-Correlation-Id'),
        ),
      })
      if (replayedResponse) {
        return c.json(replayedResponse, 201)
      }
      // The element may already be converted, by anyone and into any Team (ADR 0151); then that
      // Work Item is returned, before this request's values are checked, so the caller links it.
      const conversion = documentSource
        ? await replayDocumentWorkItemConversion(principal, documentSource, c.req.header('X-Correlation-Id'))
        : undefined
      if (conversion?.kind === 'replayed') {
        return c.json(conversion.response, 201)
      }
      // The same Idempotency-Key names the same attempt, and that attempt's Work Item was deleted.
      // Its resend is not a new conversion, whose Work Item ID and audit event would repeat the
      // deleted ones; the caller converts the element again under a new key (ADR 0151).
      if (
        conversion?.kind === 'stale' &&
        idempotentCreate &&
        conversion.stale.teamId === teamId &&
        conversion.stale.workItemId === idempotentCreate.issueId
      ) {
        throw new ProjectDataError(
          404,
          'DocumentWorkItemDeleted',
          'The Work Item this request created was deleted. Convert the element again.',
        )
      }
      const normalizedBody = normalizeTeamIssueInput(
        requestBody,
        context.team,
      )
      const newWorkItemProjectFence = await requireAssignedProjectAcceptsNewWorkItems(
        principal.directoryId,
        context.team,
        readAssignedProjectId(normalizedBody.assignedProjectId),
      )
      requireAssignedProjectPermission(
        principal,
        context,
        readAssignedProjectId(normalizedBody.assignedProjectId),
        'member',
      )
      // A schedule that follows the shared calendar takes the Team or Project calendar the server
      // resolves, not the copy the client showed (ADR 0058).
      const newWorkItemProjectId = readAssignedProjectId(normalizedBody.assignedProjectId)
      const body = {
        ...normalizedBody,
        schedule: await applySharedCalendarToNewSchedule(
          principal.directoryId,
          { teamId, ...(newWorkItemProjectId ? { projectId: newWorkItemProjectId } : {}) },
          normalizedBody.schedule,
        ),
      }
      const resolvedConfiguration = await workItemDependencies.workItemConfigurations.getTeamConfiguration(
        principal.directoryId,
        teamId,
      )
      const configuredBody = await prepareConfiguredCreateWorkItem(
        principal.directoryId,
        teamId,
        body,
        resolvedConfiguration,
        createPersonWorkflowRulePrincipal(principal, context),
      )
      const assigneeUserId = readTeamIssueAssigneeUserId(configuredBody)
      await requireActiveWorkspaceAssignee(principal.directoryId, assigneeUserId)
      const contributorChange = await readContributorAssignmentChange(
        principal.directoryId,
        configuredBody,
        resolvedConfiguration,
        [],
      )
      const acceptanceCriteria = readNewWorkItemAcceptanceCriteria(
        configuredBody.acceptanceCriteria,
        workspacePrincipalAcceptanceCriterionMarker(principal),
      )
      // A copy of external text stays external; the check is not copied (ADR 0148).
      const importedOrigin = duplicateSource
        ? await readDuplicatedWorkItemOrigin(principal, duplicateSource)
        : undefined
      /**
       * Prepares the element reservation from the Document access at the current Planning
       * revision and creates the Work Item with it.
       *
       * @returns The create result.
       */
      const createOnce = async () => {
        const documentConversion = documentSource && idempotentCreate
          ? await prepareDocumentWorkItemConversion(principal, {
              source: documentSource,
              teamId,
              assignedProjectId: newWorkItemProjectId ?? undefined,
              workItemId: idempotentCreate.issueId,
              ...(conversion?.kind === 'stale' ? { replacing: conversion.stale } : {}),
            })
          : undefined
        return workItemDependencies.teamIssues.createTeamIssue(
          principal.directoryId,
          teamId,
          {
            ...configuredBody,
            assigneeUserId,
            ...withContributorAssignmentChange(configuredBody, contributorChange),
            acceptanceCriteria,
            ...(importedOrigin ? { importedOrigin } : {}),
            ...(idempotentCreate
              ? {
                  idempotentIssueId: idempotentCreate.issueId,
                  idempotentRequestDigest: idempotentCreate.requestDigest,
                }
              : {}),
            // The Document access the reservation relied on is fenced by the creator's membership,
            // Planning, and Enterprise generations, as well as the Document rows themselves.
            ...(documentConversion
              ? {
                  documentConversionTransactItems: documentConversion.transactItems,
                  documentConversionDeletedWorkItemGuard: documentConversion.deletedWorkItemGuard,
                  authorizationSnapshot: documentConversion.authorizationSnapshot,
                }
              : {}),
            ...newWorkItemProjectFence,
          },
          principal.userKey,
          createApiMutationContext(
            c,
            principal,
            { teamId, ...configuredBody },
            // One key may convert several elements; each create needs its own audit event ID.
            documentSource && idempotentCreate ? `document-work-item:${idempotentCreate.issueId}` : undefined,
          ),
        )
      }
      // Every Work Item create advances the Planning revision this create fences, so a create
      // elsewhere in the Workspace can make it fail with PlanningRevisionConflict, as a Public API
      // create does. A revision conflict is not retried here (server/AGENTS.md); the member sends
      // again, and the same Idempotency-Key never makes a second Work Item.
      const created = await createOnce().catch(async (error: unknown) => {
        // Another member converted the element between the read above and this write; their
        // Work Item is returned instead of a second one.
        if (
          !documentSource ||
          !(error instanceof ProjectDataError) ||
          error.code !== 'DocumentWorkItemSourceConverted'
        ) {
          throw error
        }
        const raced = await replayDocumentWorkItemConversion(
          principal,
          documentSource,
          c.req.header('X-Correlation-Id'),
        )
        if (raced?.kind !== 'replayed') throw error
        return raced
      })
      if ('kind' in created) {
        return c.json(created.response, 201)
      }
      // A retry with the same Idempotency-Key returns the Work Item as stored now, which may have
      // moved to a Project the member can no longer read since it was created, or gained
      // relations that do not change its revision. A concurrent same-key send gets that stored
      // row back from the adapter and needs the read the detail GET requires. A new Work Item
      // holds only what this request wrote, so a write-only Enterprise role still gets it back.
      if (created.idempotentReplay) {
        await requireCreatedWorkItemReadable(principal, teamId, created.issue.assignedProjectId)
        if (documentSource) await requireDocumentConversionLinkable(principal, teamId, created.issue.id)
      } else {
        requireAssignedProjectPermission(principal, context, created.issue.assignedProjectId, 'viewer')
      }
      const response = await hydrateCreateTeamIssueResponse(created, principal.directoryId)
      // A replay is repaired from the row stored now instead of writing no relations, so it
      // restores a projection the first send missed without erasing what changed since.
      await projectCreatedWorkItemSearchDocumentBestEffort(
        principal.directoryId,
        response.issue,
        created.idempotentReplay === true,
        'Work Item creation',
        c.req.header('X-Correlation-Id'),
      )
      return c.json(response, 201)
    } catch (error) {
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })

  /**
   * DynamoDB に保存されたチーム所有 Issue の paginated activity を返す endpoint です。
   */
  routeApp.get('/api/teams/:teamId/issues/:issueId/activity', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!teamId || !issueId) {
      return c.json({ message: 'Team ID and issue ID are required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const context = await requireTeamPermission(principal, teamId, 'viewer')
      const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
        principal.directoryId,
        teamId,
        issueId,
        { consistentIssueRead: true },
      )
      requireAssignedProjectPermission(principal, context, detail.issue.assignedProjectId, 'viewer')

      const page = await workspaceDependencies.auditEvents.query(
        readAuditEventQuery(c, principal.directoryId, {
          type: 'work-item',
          id: createTeamIssueAuditEntityId(teamId, issueId),
        }),
      )

      const counterparts = await readVisibleRelationActivityCounterparts(
        principal,
        context,
        teamId,
        page.events,
      )

      return c.json(toWorkItemActivityPageView(page, counterparts))
    } catch (error) {
      if (error instanceof CognitoServiceError) {
        return toCognitoDirectoryErrorResponse(c, error)
      }

      if (error instanceof TypeError || error instanceof RangeError) {
        return c.json({ message: error.message }, 400)
      }

      return toProjectDataErrorResponse(c, error)
    }
  })

  /**
   * DynamoDB に保存されたチーム所有 Issue 詳細を返す endpoint です。
   */
  routeApp.get('/api/teams/:teamId/issues/:issueId', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!teamId || !issueId) {
      return c.json({ message: 'Team ID and issue ID are required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const context = await requireTeamPermission(principal, teamId, 'viewer')

      const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
        principal.directoryId,
        teamId,
        issueId,
        { consistentIssueRead: true },
      )
      requireAssignedProjectPermission(principal, context, detail.issue.assignedProjectId, 'viewer')
      const [resolvedConfiguration, relationPage] = await Promise.all([
        workItemDependencies.workItemConfigurations.getTeamConfiguration(principal.directoryId, teamId),
        workItemDependencies.workItemConfigurations.listRelations(principal.directoryId, teamId, issueId),
      ])
      let customerImpact: TeamIssueDetailResponse['customerImpact']
      if (hasCustomerReadAccess(principal, { teamId })) {
        try {
          customerImpact = projectCustomerImpactSignal(
            await workspaceDependencies.customers.getWorkItemImpact(
              principal.directoryId,
              teamId,
              issueId,
            ),
            hasCustomerManagementAccess(principal, { teamId }),
          )
        } catch (error) {
          console.error('Customer impact was unavailable while loading Work Item detail.', {
            workspaceId: principal.directoryId,
            teamId,
            issueId,
            errorCode: error instanceof CustomerError ? error.code : 'CustomerImpactUnavailable',
          })
        }
      }
      const visibleRelations = await filterVisibleWorkItemRelations(
        principal,
        context,
        teamId,
        relationPage.relations,
      )

      return c.json(await hydrateTeamIssueDetailResponse(
        {
          ...detail,
          resolvedConfiguration,
          relations: visibleRelations,
          relationGraphRevision: relationPage.graphRevision,
          customerImpact,
        },
        principal.directoryId,
      ))
    } catch (error) {
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })

  /**
   * Validates a Work Item schedule operation and returns its impact before mutation.
   */
  routeApp.post('/api/teams/:teamId/issues/:issueId/schedule/preview', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!teamId || !issueId) {
      return c.json({ message: 'Team ID and issue ID are required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessWrite(principal)
      const context = await requireTeamPermission(principal, teamId, 'member')
      const body = await readJson<Record<string, unknown>>(c.req) ?? {}
      const expectedRevision = readWorkItemExpectedRevision(body.expectedRevision)
      const operation = normalizeWorkItemScheduleOperation(body.operation)
      const [detail, relationPage] = await Promise.all([
        workItemDependencies.teamIssues.getTeamIssueDetail(
          principal.directoryId,
          teamId,
          issueId,
          { consistentIssueRead: true, includeEvents: false },
        ),
        workItemDependencies.workItemConfigurations.listRelations(
          principal.directoryId,
          teamId,
          issueId,
        ),
      ])
      requireAssignedProjectPermission(principal, context, detail.issue.assignedProjectId, 'member')
      if (detail.issue.revision !== expectedRevision) {
        throw new ProjectDataError(
          409,
          'WorkItemRevisionConflict',
          'Work Item changed. Reload and try again.',
        )
      }

      const visibleRelations = await filterVisibleWorkItemRelations(
        principal,
        context,
        teamId,
        relationPage.relations,
      )
      const recomputed = await recomputeWorkItemScheduleDependencyPreview(
        principal,
        detail.issue,
        operation,
        relationPage.graphRevision,
        visibleRelations.filter((relation) =>
          relation.sourceWorkItemId === issueId &&
          (relation.type === 'blocks' || relation.type === 'blockedBy')
        ).length,
        'viewer',
      )
      return c.json(recomputed.preview)
    } catch (error) {
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })

  /**
   * Recomputes and atomically persists an explicitly confirmed schedule dependency cascade.
   */
  routeApp.post('/api/teams/:teamId/issues/:issueId/schedule/confirm', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }
    if (!teamId || !issueId) {
      return c.json({ message: 'Team ID and issue ID are required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessWrite(principal)
      const context = await requireTeamPermission(principal, teamId, 'member')
      const idempotencyKey = readRequiredWorkItemScheduleIdempotencyKey(
        c.req.header('Idempotency-Key'),
      )
      const body = await readJson<Record<string, unknown>>(c.req) ?? {}
      if (body.confirmed !== true) {
        throw new WorkItemScheduleError(
          400,
          'WorkItemScheduleConfirmationRequired',
          'Schedule dependency changes require explicit confirmation.',
        )
      }
      const expectedRevision = readWorkItemExpectedRevision(body.expectedRevision)
      const expectedPlanningRevision = readWorkItemScheduleGraphRevision(
        body.expectedPlanningRevision,
        'Planning revision',
      )
      const expectedRelationGraphRevision = readWorkItemScheduleGraphRevision(
        body.expectedRelationGraphRevision,
        'Relation graph revision',
      )
      const expectedEvaluatedRevisions = readWorkItemScheduleEvaluationRevisions(
        body.expectedEvaluatedRevisions,
      )
      const expectedImpacts = readWorkItemScheduleImpacts(body.expectedImpacts)
      const operation = normalizeWorkItemScheduleOperation(body.operation)
      const reservationRequest: ReserveIdempotencyRequest = {
        workspaceId: createWorkItemScheduleIdempotencyWorkspaceId(principal.directoryId),
        credentialId: createWorkItemScheduleIdempotencyUserId(
          principal.directoryId,
          principal.actorId,
        ),
        idempotencyKey,
        requestFingerprint: createWorkItemScheduleConfirmationFingerprint(
          c.req.method,
          new URL(c.req.url).pathname,
          body,
        ),
      }
      const response = await executeConfirmedWorkItemScheduleChange(
        c,
        principal,
        context,
        body,
        {
          teamId,
          workItemId: issueId,
          expectedRevision,
          expectedPlanningRevision,
          expectedRelationGraphRevision,
          expectedEvaluatedRevisions,
          expectedImpacts,
          operation,
          reservationRequest,
        },
      )
      return c.json(response)
    } catch (error) {
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })

  /**
   * Work Item Type の変更による影響を計算する endpoint です。
   */
  routeApp.post('/api/teams/:teamId/issues/:issueId/work-item-type-preview', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }
    if (!teamId || !issueId) {
      return c.json({ message: 'Team ID and issue ID are required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessWrite(principal)
      const context = await requireTeamPermission(principal, teamId, 'member')
      const input = await readJson<Record<string, unknown>>(c.req) ?? {}
      const expectedRevision = readWorkItemExpectedRevision(input.expectedRevision)
      const targetWorkItemTypeId = readRequiredWorkItemTypeId(input.targetWorkItemTypeId)
      const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
        principal.directoryId,
        teamId,
        issueId,
        { consistentIssueRead: true, includeEvents: false },
      )
      if (detail.issue.revision !== expectedRevision) {
        throw new ProjectDataError(
          409,
          'WorkItemRevisionConflict',
          'Work Item changed. Reload and try again.',
        )
      }
      requireAssignedProjectPermission(principal, context, detail.issue.assignedProjectId, 'member')
      const proposedAssignedProjectId = 'assignedProjectId' in input
        ? readAssignedProjectId(input.assignedProjectId)
        : detail.issue.assignedProjectId
      if ('assignedProjectId' in input) {
        requireAssignedProjectPermission(
          principal,
          context,
          proposedAssignedProjectId,
          'member',
        )
      }
      const resolvedConfiguration = await workItemDependencies.workItemConfigurations.getTeamConfiguration(
        principal.directoryId,
        teamId,
      )
      const preview = previewWorkItemTypeChange(
        resolvedConfiguration.configuration,
        detail.issue.workItemTypeId,
        detail.issue.workflowStatusId,
        detail.issue.customFieldValues,
        targetWorkItemTypeId,
        proposedAssignedProjectId ?? undefined,
        expectedRevision,
      )
      const approvalCompletionTransitionConflict = await hasWorkItemApprovalCompletionTransitionConflict(
        principal.directoryId,
        teamId,
        issueId,
        preview.targetWorkItemTypeId,
        preview.invalidWorkflowStatusId === undefined
          ? preview.currentWorkflowStatusId
          : preview.targetInitialWorkflowStatusId,
        resolvedConfiguration.configuration,
      )
      return c.json({
        ...preview,
        approvalCompletionTransitionConflict,
        requiresResolution: preview.requiresResolution || approvalCompletionTransitionConflict,
      })
    } catch (error) {
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })

  /**
   * DynamoDB に保存されたチーム所有 Issue を更新する endpoint です。
   */
  routeApp.patch('/api/teams/:teamId/issues/:issueId', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!teamId || !issueId) {
      return c.json({ message: 'Team ID and issue ID are required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessWrite(principal)
      const context = await requireTeamPermission(principal, teamId, 'member')
      const originReviewRequest = readWorkItemOriginReviewRequest(await readJson<unknown>(c.req) ?? {})
      // Built from public fields only; the raw body never reaches the adapter input.
      const overrideRequest = readWorkItemCompletionGateOverride(
        readPublicWorkItemUpdateBody(originReviewRequest.body),
      )
      const actualDateRequest = readWorkItemActualDateCorrection(overrideRequest.body)
      const body = normalizeTeamIssueInput(
        actualDateRequest.body,
        context.team,
      )
      const expectedRevision = readWorkItemExpectedRevision(body.expectedRevision)
      const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
        principal.directoryId,
        teamId,
        issueId,
        { consistentIssueRead: true, includeEvents: false },
      )
      requireAssignedProjectPermission(principal, context, detail.issue.assignedProjectId, 'member')
      requireAssignedProjectPermission(
        principal,
        context,
        readAssignedProjectId(body.assignedProjectId),
        'member',
      )
      if (actualDateRequest.correction) {
        await requireWorkItemActualDateCorrectionPermission(
          principal,
          teamId,
          context,
          detail.issue.assignedProjectId,
        )
        if (detail.issue.revision !== expectedRevision) {
          // A correction is judged against the dates the manager saw, so a stale request conflicts.
          throw new ProjectDataError(409, 'WorkItemRevisionConflict', 'Work Item revision does not match the expected revision.')
        }
      }

      if (originReviewRequest.reviewed) {
        // Agents act through service accounts or the Public API; only a person vouches for the text.
        if (principal.principalKind === 'service-account') {
          throw new ProjectDataError(403, 'ProjectAccessDenied', 'Only a person can check a Work Item\'s text.')
        }
        if (detail.issue.revision !== expectedRevision) {
          // The check vouches for the text the person read, so a stale request conflicts.
          throw new ProjectDataError(409, 'WorkItemRevisionConflict', 'Work Item revision does not match the expected revision.')
        }
      }

      if (overrideRequest.reason !== undefined) {
        // Only a manager of the Work Item may complete it past the Team's completion Gate. An update
        // that also moves it to another Project needs the manager role on both sides of the move.
        // An enterprise service account can hold manager permissions, but the override is for people.
        if (principal.principalKind === 'service-account') {
          throw new ProjectDataError(
            403,
            'ProjectAccessDenied',
            'Only a person can override the completion Gate.',
          )
        }
        const projectIds = new Set([
          detail.issue.assignedProjectId,
          'assignedProjectId' in body
            ? readAssignedProjectId(body.assignedProjectId) ?? undefined
            : detail.issue.assignedProjectId,
        ])
        for (const projectId of projectIds) {
          await requireWorkItemManagerPermission(
            principal,
            teamId,
            context,
            projectId,
            'Only a manager of the assigned Project or the Team can override the completion Gate.',
          )
        }
      }

      const resolvedConfiguration = await workItemDependencies.workItemConfigurations.getTeamConfiguration(
        principal.directoryId,
        teamId,
      )
      const configuredBody = await prepareConfiguredUpdateWorkItem(
        principal.directoryId,
        teamId,
        detail.issue,
        body,
        resolvedConfiguration,
        createPersonWorkflowRulePrincipal(principal, context),
        overrideRequest.reason === undefined ? {} : { completionGateOverrideReason: overrideRequest.reason },
      )

      let authorizationSnapshot: WorkItemAuthorizationSnapshot | undefined
      // An estimate-only change moves no date, so it needs no dependency confirmation.
      const changesSchedule =
        'schedule' in configuredBody &&
        configuredBody.schedule !== undefined &&
        changesWorkItemSchedulePlacement(configuredBody.schedule, detail.issue.schedule)
      const changesAssignedProject =
        'assignedProjectId' in configuredBody &&
        readAssignedProjectId(configuredBody.assignedProjectId) !== detail.issue.assignedProjectId
      if (changesSchedule) {
        try {
          authorizationSnapshot = await createDependencyFencedWorkItemAuthorizationSnapshot(
            principal,
            teamId,
            issueId,
          )
        } catch (error) {
          if (
            error instanceof PlanningError &&
            error.code === 'PlanningWorkItemDependencyInUse'
          ) {
            throw new WorkItemScheduleError(
              409,
              'WorkItemScheduleConfirmationRequired',
              'Preview and explicitly confirm schedule changes for Work Items with dependencies.',
            )
          }
          if (error instanceof PlanningError) {
            throw new WorkItemScheduleError(error.status, error.code, error.message)
          }
          throw error
        }
      } else if (changesAssignedProject) {
        authorizationSnapshot = await createPlanningFencedWorkItemAuthorizationSnapshot(principal)
      }

      if ('assigneeUserId' in configuredBody) {
        await requireActiveWorkspaceAssignee(
          principal.directoryId,
          readTeamIssueAssigneeUserId(configuredBody),
        )
      }
      if (
        ('contributorAssignments' in configuredBody || 'acceptanceCriteria' in configuredBody) &&
        detail.issue.revision !== expectedRevision
      ) {
        // Assignment and criterion IDs refer to the observed list, so a stale request is a revision conflict.
        throw new ProjectDataError(409, 'WorkItemRevisionConflict', 'Work Item revision does not match the expected revision.')
      }
      const contributorChange = await readContributorAssignmentChange(
        principal.directoryId,
        configuredBody,
        resolvedConfiguration,
        detail.issue.contributorAssignments ?? [],
      )
      const acceptanceCriteria = readAcceptanceCriteriaChange(
        configuredBody,
        detail.issue.acceptanceCriteria ?? [],
        false,
        workspacePrincipalAcceptanceCriterionMarker(principal),
      )
      const effortChange = readWorkItemEffortChange(configuredBody)

      const response = await hydrateUpdateTeamIssueResponse(
        await workItemDependencies.teamIssues.updateTeamIssue(
          principal.directoryId,
          teamId,
          issueId,
          {
            ...configuredBody,
            ...withContributorAssignmentChange(configuredBody, contributorChange),
            ...(acceptanceCriteria === undefined ? {} : { acceptanceCriteria }),
            ...(actualDateRequest.correction
              ? { actualDateCorrection: actualDateRequest.correction }
              : {}),
            ...(originReviewRequest.reviewed
              ? { originReview: { reviewedBy: principal.userKey, reviewedAt: new Date().toISOString() } }
              : {}),
            // A service account cannot check text for a person, so its edit of checked text drops the check.
            ...(principal.principalKind === 'service-account' ? { textSource: 'credential' } : {}),
            ...effortChange,
            expectedRevision,
            ...(authorizationSnapshot ? { authorizationSnapshot } : {}),
          },
          principal.userKey,
          createApiMutationContext(c, principal, {
            teamId,
            issueId,
            ...configuredBody,
            ...actualDateRequest.correction,
            ...(originReviewRequest.reviewed ? { originReviewed: true } : {}),
            expectedRevision,
          }),
        ), principal.directoryId,
      )
      await projectWorkItemMutationSearchDocumentBestEffort(
        principal.directoryId,
        response.issue,
        'Work Item update',
      )
      return c.json(response)
    } catch (error) {
      return toWorkItemConfigurationErrorResponse(c, error)
    }
  })

  /**
   * Team-owned Work Item の root comments、replies、watch、presence を page 取得します。
   */
  routeApp.get('/api/teams/:teamId/issues/:issueId/collaboration', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!teamId || !issueId) {
      return c.json({ message: 'Team ID and issue ID are required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const { context, detail } = await loadAuthorizedTeamIssue(principal, teamId, issueId, 'viewer')
      const entityKey = createWorkItemCollaborationEntityKey(principal.directoryId, teamId, issueId)
      const projectEntityKey = detail.issue.assignedProjectId
        ? createProjectCollaborationEntityKey(principal.directoryId, detail.issue.assignedProjectId)
        : undefined
      const limit = readCollaborationPageLimit(c.req.query('limit'))
      const requestedRootCommentId = c.req.query('rootCommentId')
      const requestedCursor = c.req.query('cursor')
      const canWrite = canWriteTeamIssue(principal, context, detail.issue.assignedProjectId)
      const capabilities = {
        canComment: canWrite,
        canReact: canWrite,
        canWatch: principal.workspaceRole !== 'guest',
      }

      if (requestedRootCommentId) {
        const replies = await workItemDependencies.collaboration.getThread({
          entityKey,
          viewerMemberKey: principal.userKey,
          projectEntityKey,
          rootCommentId: readOptionalCommentId(requestedRootCommentId, 'Root comment ID'),
          cursor: requestedCursor,
          limit: limit === undefined ? 20 : Math.min(limit, 20),
        })
        const responseComments = [...replies.comments].reverse().map((comment) =>
          toCollaborationCommentResponse(
            comment,
            principal,
            context,
            detail.issue,
            replies.threadResolved === true,
          )
        )
        enforceCollaborationCommentResponseBudget(responseComments)
        return c.json({
          // Store は最新順で page し、thread 内は古い順に描画できるよう反転して返す。
          comments: responseComments,
          ...(replies.nextCursor ? { nextCursor: replies.nextCursor } : {}),
          replyRootCommentId: requestedRootCommentId,
          watch: replies.watch,
          presence: replies.presence,
          capabilities,
        })
      }

      const roots = await workItemDependencies.collaboration.getThread({
        entityKey,
        viewerMemberKey: principal.userKey,
        projectEntityKey,
        cursor: requestedCursor,
        limit: limit === undefined ? 10 : Math.min(limit, 20),
      })
      const replyPages = await Promise.all(
        roots.comments.map((root) => workItemDependencies.collaboration.getThread({
          entityKey,
          viewerMemberKey: principal.userKey,
          projectEntityKey,
          rootCommentId: root.id,
          limit: 5,
          includeScopeState: false,
        })),
      )
      const comments = roots.comments.flatMap((root, index) => {
        const replyPage = replyPages[index]
        return [root, ...[...(replyPage?.comments ?? [])].reverse()].map((comment) =>
          toCollaborationCommentResponse(
            comment,
            principal,
            context,
            detail.issue,
            replyPage?.threadResolved === true,
          )
        )
      })
      enforceCollaborationCommentResponseBudget(comments)
      const replyNextCursors = Object.fromEntries(
        roots.comments.flatMap((root, index) => {
          const cursor = replyPages[index]?.nextCursor
          return cursor ? [[root.id, cursor] as const] : []
        }),
      )
      return c.json({
        comments,
        ...(roots.nextCursor ? { nextCursor: roots.nextCursor } : {}),
        ...(Object.keys(replyNextCursors).length > 0 ? { replyNextCursors } : {}),
        watch: roots.watch,
        presence: roots.presence,
        capabilities,
      })
    } catch (error) {
      return toCollaborationErrorResponse(c, error)
    }
  })

  /** Team-owned Work Item の curated context items を cursor page で返します。 */
  routeApp.get('/api/teams/:teamId/issues/:issueId/context-items', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!teamId || !issueId) {
      return c.json({ message: 'Team ID and issue ID are required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const { context, detail } = await loadAuthorizedTeamIssue(principal, teamId, issueId, 'viewer')
      const limitValue = c.req.query('limit')
      const limit = limitValue === undefined ? undefined : Number(limitValue)
      const entityKey = createWorkItemCollaborationEntityKey(
        principal.directoryId,
        teamId,
        issueId,
      )
      const page = await workItemDependencies.collaboration.getCuratedContext({
        entityKey,
        limit,
        cursor: c.req.query('cursor'),
        capabilities: createCuratedContextCapabilities(principal, context, detail.issue),
      })
      const currentPrincipal = await assertCuratedContextScopeUnchanged(
        principal,
        teamId,
        issueId,
        'viewer',
        detail.issue.assignedProjectId,
        accessToken,
        c,
      )
      const reconciledItems = await reconcileCuratedContextSourcesForViewer(
        currentPrincipal,
        teamId,
        issueId,
        entityKey,
        page.items,
      )
      const finalPrincipal = await assertCuratedContextScopeUnchanged(
        currentPrincipal,
        teamId,
        issueId,
        'viewer',
        detail.issue.assignedProjectId,
        accessToken,
        c,
      )
      const finalScope = await loadAuthorizedTeamIssue(
        finalPrincipal,
        teamId,
        issueId,
        'viewer',
      )
      return c.json({
        ...page,
        items: reconciledItems,
        capabilities: createCuratedContextCapabilities(
          finalPrincipal,
          finalScope.context,
          finalScope.detail.issue,
        ),
      })
    } catch (error) {
      return toCollaborationErrorResponse(c, error)
    }
  })

  /** Curated context item の immutable revision history を cursor page で返します。 */
  routeApp.get(
    '/api/teams/:teamId/issues/:issueId/context-items/:contextItemId/revisions',
    async (c) => {
      const accessToken = readBearerAccessToken(c)
      const teamId = c.req.param('teamId')
      const issueId = c.req.param('issueId')
      const contextItemId = c.req.param('contextItemId')

      if (!accessToken) {
        return c.json({ message: 'Bearer token is required.' }, 401)
      }

      try {
        const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
        const { detail } = await loadAuthorizedTeamIssue(principal, teamId, issueId, 'viewer')
        const entityKey = createWorkItemCollaborationEntityKey(
          principal.directoryId,
          teamId,
          issueId,
        )
        const limitValue = c.req.query('limit')
        const page = await workItemDependencies.collaboration.getCuratedContextRevisions({
          entityKey,
          itemId: contextItemId,
          limit: limitValue === undefined ? undefined : Number(limitValue),
          cursor: c.req.query('cursor'),
        })
        const currentPrincipal = await assertCuratedContextScopeUnchanged(
          principal,
          teamId,
          issueId,
          'viewer',
          detail.issue.assignedProjectId,
          accessToken,
          c,
        )
        const reconciledItems = await reconcileCuratedContextSourcesForViewer(
          currentPrincipal,
          teamId,
          issueId,
          entityKey,
          page.items,
        )
        await assertCuratedContextScopeUnchanged(
          currentPrincipal,
          teamId,
          issueId,
          'viewer',
          detail.issue.assignedProjectId,
          accessToken,
          c,
        )
        return c.json({
          ...page,
          items: reconciledItems,
        })
      } catch (error) {
        return toCollaborationErrorResponse(c, error)
      }
    },
  )

  /** Team-owned Work Item に human-curated context item を追加します。 */
  routeApp.post('/api/teams/:teamId/issues/:issueId/context-items', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessWrite(principal)
      const request = readCreateCuratedContextItemRequest(await readJson<unknown>(c.req))
      const { context, detail } = await loadAuthorizedTeamIssue(principal, teamId, issueId, 'member')
      const entityKey = createWorkItemCollaborationEntityKey(principal.directoryId, teamId, issueId)
      const auditContext = createApiMutationContext(c, principal, { teamId, issueId, ...request })
      const replayed = await workItemDependencies.collaboration.getCuratedContextMutationReplay({
        entityKey,
        operation: 'create',
        auditContext,
      })
      if (replayed) {
        return c.json({
          item: await requirePermissionSafeCuratedContextItem(
            principal,
            teamId,
            issueId,
            entityKey,
            replayed,
            detail.issue.assignedProjectId,
            accessToken,
            c,
          ),
        }, 201)
      }
      const mentionMemberKeys = request.mentionMemberKeys ?? []
      await requireValidCommentMentions(
        principal.directoryId,
        mentionMemberKeys,
        context,
        detail.issue.assignedProjectId,
      )
      const projectEntityKey = detail.issue.assignedProjectId
        ? createProjectCollaborationEntityKey(principal.directoryId, detail.issue.assignedProjectId)
        : undefined
      const resolvedSource = request.source
        ? await resolveCuratedContextSource(principal, teamId, issueId, entityKey, request.source)
        : undefined
      const item = await workItemDependencies.collaboration.createCuratedContextItem({
        workspaceId: principal.directoryId,
        teamId,
        issueId,
        workItemTitle: detail.issue.title,
        entityKey,
        projectId: detail.issue.assignedProjectId,
        projectEntityKey,
        actor: createCuratedContextActorSnapshot(principal),
        authorizationSnapshot: {
          memberKey: principal.userKey,
          workspaceMemberVersion: principal.workspaceMember.version,
          ...(principal.enterpriseIdentityControlRevision === undefined
            ? {}
            : { enterpriseControlRevision: principal.enterpriseIdentityControlRevision }),
          ...(principal.enterpriseOrgStructureRevision === undefined
            ? {}
            : { orgStructureRevision: principal.enterpriseOrgStructureRevision }),
        },
        kind: request.kind,
        title: request.title,
        body: request.body,
        ...(resolvedSource ? { source: resolvedSource.source } : {}),
        ...(resolvedSource?.documentAuthorizationSnapshot
          ? { sourceAuthorizationSnapshot: resolvedSource.documentAuthorizationSnapshot }
          : {}),
        ...(resolvedSource?.activityAuthorizationSnapshot
          ? { activitySourceAuthorizationSnapshot: resolvedSource.activityAuthorizationSnapshot }
          : {}),
        mentionMemberKeys,
        ...(request.supersedesItemId ? { supersedesItemId: request.supersedesItemId } : {}),
        notificationCandidates: mentionMemberKeys.map((memberKey) => ({
          memberKey,
          reason: 'mention',
        })),
        automaticWatcherCandidates: createTeamIssueAutomaticWatcherCandidates(detail.issue),
        deepLink: createTeamIssueDeepLink(teamId, issueId),
        auditContext,
      })
      await projectWorkspaceSearchDocumentBestEffort(
        () => createCuratedContextItemWorkspaceSearchDocument({
          workspaceId: principal.directoryId,
          item,
          projectId: detail.issue.assignedProjectId,
        }),
        'curated context creation',
      )
      if (request.supersedesItemId) {
        await deleteWorkspaceSearchDocumentBestEffort(
          principal.directoryId,
          'context-item',
          `${createTeamIssueAuditEntityId(teamId, issueId)}/context-item/${request.supersedesItemId}`,
          'curated context supersession',
        )
      }
      return c.json({
        item: await requirePermissionSafeCuratedContextItem(
          principal,
          teamId,
          issueId,
          entityKey,
          item,
          detail.issue.assignedProjectId,
          accessToken,
          c,
        ),
      }, 201)
    } catch (error) {
      return toCollaborationErrorResponse(c, error)
    }
  })

  /** Curated context item を optimistic revision 条件付きで更新します。 */
  routeApp.patch('/api/teams/:teamId/issues/:issueId/context-items/:contextItemId', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')
    const contextItemId = c.req.param('contextItemId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      requireWorkspaceBusinessWrite(principal)
      const request = readUpdateCuratedContextItemRequest(await readJson<unknown>(c.req))
      const { context, detail } = await loadAuthorizedTeamIssue(principal, teamId, issueId, 'member')
      const entityKey = createWorkItemCollaborationEntityKey(principal.directoryId, teamId, issueId)
      const auditContext = createApiMutationContext(c, principal, {
        teamId,
        issueId,
        contextItemId,
        ...request,
      })
      const replayed = await workItemDependencies.collaboration.getCuratedContextMutationReplay({
        entityKey,
        operation: 'update',
        itemId: contextItemId,
        auditContext,
      })
      if (replayed) {
        return c.json({
          item: await requirePermissionSafeCuratedContextItem(
            principal,
            teamId,
            issueId,
            entityKey,
            replayed,
            detail.issue.assignedProjectId,
            accessToken,
            c,
          ),
        })
      }
      if (request.mentionMemberKeys) {
        await requireValidCommentMentions(
          principal.directoryId,
          request.mentionMemberKeys,
          context,
          detail.issue.assignedProjectId,
        )
      }
      const projectEntityKey = detail.issue.assignedProjectId
        ? createProjectCollaborationEntityKey(principal.directoryId, detail.issue.assignedProjectId)
        : undefined
      const item = await workItemDependencies.collaboration.updateCuratedContextItem({
        workspaceId: principal.directoryId,
        teamId,
        issueId,
        workItemTitle: detail.issue.title,
        entityKey,
        projectId: detail.issue.assignedProjectId,
        projectEntityKey,
        itemId: contextItemId,
        actor: createCuratedContextActorSnapshot(principal),
        authorizationSnapshot: {
          memberKey: principal.userKey,
          workspaceMemberVersion: principal.workspaceMember.version,
          ...(principal.enterpriseIdentityControlRevision === undefined
            ? {}
            : { enterpriseControlRevision: principal.enterpriseIdentityControlRevision }),
          ...(principal.enterpriseOrgStructureRevision === undefined
            ? {}
            : { orgStructureRevision: principal.enterpriseOrgStructureRevision }),
        },
        expectedRevision: request.expectedRevision,
        ...(request.kind ? { kind: request.kind } : {}),
        ...(request.state ? { state: request.state } : {}),
        ...(request.title !== undefined ? { title: request.title } : {}),
        ...(request.body !== undefined ? { body: request.body } : {}),
        ...(request.mentionMemberKeys ? { mentionMemberKeys: request.mentionMemberKeys } : {}),
        notificationCandidates: (request.mentionMemberKeys ?? []).map((memberKey) => ({
          memberKey,
          reason: 'mention',
        })),
        automaticWatcherCandidates: createTeamIssueAutomaticWatcherCandidates(detail.issue),
        deepLink: createTeamIssueDeepLink(teamId, issueId),
        auditContext,
      })
      if (item.state === 'superseded') {
        await deleteWorkspaceSearchDocumentBestEffort(
          principal.directoryId,
          'context-item',
          `${createTeamIssueAuditEntityId(teamId, issueId)}/context-item/${item.id}`,
          'curated context update',
        )
      } else {
        await projectWorkspaceSearchDocumentBestEffort(
          () => createCuratedContextItemWorkspaceSearchDocument({
            workspaceId: principal.directoryId,
            item,
            projectId: detail.issue.assignedProjectId,
          }),
          'curated context update',
        )
      }
      return c.json({
        item: await requirePermissionSafeCuratedContextItem(
          principal,
          teamId,
          issueId,
          entityKey,
          item,
          detail.issue.assignedProjectId,
          accessToken,
          c,
        ),
      })
    } catch (error) {
      return toCollaborationErrorResponse(c, error)
    }
  })

  /** Work Item presence/typing heartbeat を更新します。 */
  routeApp.put('/api/teams/:teamId/issues/:issueId/presence', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const { context, detail } = await loadAuthorizedTeamIssue(principal, teamId, issueId, 'viewer')
      const body = await readJson<TeamIssuePresenceRequestBody>(c.req) ?? {}
      const typing = readPresenceTyping(body.typing)

      if (typing && !canWriteTeamIssue(principal, context, detail.issue.assignedProjectId)) {
        throw new WorkspaceAccessError(403, 'WorkspaceRoleDenied', 'Comment permission is required.')
      }

      await workItemDependencies.collaboration.heartbeatPresence({
        entityKey: createWorkItemCollaborationEntityKey(principal.directoryId, teamId, issueId),
        memberKey: principal.userKey,
        clientId: readPresenceClientId(body.clientId),
        typing,
      })
      return c.json({})
    } catch (error) {
      return toCollaborationErrorResponse(c, error)
    }
  })

  /** Browser tab の Work Item presence を削除します。 */
  routeApp.delete('/api/teams/:teamId/issues/:issueId/presence/:clientId', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const teamId = c.req.param('teamId')
    const issueId = c.req.param('issueId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      await loadAuthorizedTeamIssue(principal, teamId, issueId, 'viewer')
      await workItemDependencies.collaboration.leavePresence({
        entityKey: createWorkItemCollaborationEntityKey(principal.directoryId, teamId, issueId),
        memberKey: principal.userKey,
        clientId: readPresenceClientId(c.req.param('clientId')),
      })
      return c.json({})
    } catch (error) {
      return toCollaborationErrorResponse(c, error)
    }
  })

  /**
   * Work Item file の approval request で reviewer に選べる member 一覧 endpoint です。Workspace の
   * member 一覧を読む権限を使わずに依頼先を選べるよう、作成時と同じ確認を通る member だけを返します。
   * Approval request 作成と同じ file write を要求します。
   */
  routeApp.get('/api/teams/:teamId/issues/:issueId/approvals/reviewer-candidates', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const { scope, actor } = await loadFileProofingRequestContext(c, principal, 'work-item')
      if (!actor.canWrite || actor.guest) {
        throw new FileProofingError(403, 'FileWriteDenied', 'File write access is required.')
      }
      return c.json(await listApprovalReviewerCandidates(
        createWorkItemFileApprovalReviewerScope(principal.directoryId, scope.teamId, scope.projectId),
        c.req.query('cursor'),
      ))
    } catch (error) {
      return toFileProofingErrorResponse(c, error)
    }
  })

  /** Work Item file version の approval request を作成する endpoint です。 */
  routeApp.post('/api/teams/:teamId/issues/:issueId/approvals', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const { scope, actor, workItem } = await loadFileProofingRequestContext(
        c,
        principal,
        'work-item',
      )
      const canonicalWorkItem = requireCanonicalFileProofingWorkItem(workItem)
      if (!actor.canWrite || actor.guest) {
        throw new FileProofingError(403, 'FileWriteDenied', 'File write access is required.')
      }
      const body = await readFileProofingJson<CreateFileApprovalInput>(c.req)
      if (
        !Array.isArray(body.reviewerMemberKeys) ||
        body.reviewerMemberKeys.length === 0 ||
        body.reviewerMemberKeys.length > FILE_APPROVAL_MAX_REVIEWERS ||
        body.reviewerMemberKeys.some((memberKey) =>
          typeof memberKey !== 'string' || !memberKey.trim() || memberKey.length > 320
        )
      ) {
        throw new FileProofingError(400, 'InvalidApprovalReviewers', 'Approval reviewers are required.')
      }
      const reviewerMemberKeys = [...new Set(
        body.reviewerMemberKeys.map((memberKey) => memberKey.trim().toLowerCase()),
      )]
      if (reviewerMemberKeys.length > FILE_APPROVAL_MAX_REVIEWERS) {
        throw new FileProofingError(400, 'InvalidApprovalReviewers', 'Too many approval reviewers.')
      }
      const collection = await workItemDependencies.fileProofing.list(scope, actor)
      const targetFile = collection.files.find((file) => file.id === body.fileId)
      if (!targetFile || targetFile.currentVersion.id !== body.versionId) {
        throw new FileProofingError(
          409,
          'ApprovalVersionStale',
          'Approval must target the current file version.',
        )
      }
      const reviewerMembers = await requireApprovalReviewers(
        principal.directoryId,
        scope.teamId,
        scope.projectId,
        reviewerMemberKeys,
      )
      if (reviewerMembers.some((member) => member.role === 'guest')) {
        if (!targetFile?.guestAccess) {
          throw new FileProofingError(
            409,
            'ApprovalGuestFileAccessDenied',
            'Guest reviewers require an explicitly guest-shared file.',
          )
        }
      }
      if (body.completionTransition !== undefined) {
        await validateFileApprovalCompletionTransition(
          principal.directoryId,
          scope.teamId,
          canonicalWorkItem,
          body.completionTransition,
        )
      }
      const input = {
        ...body,
        reviewerMemberKeys,
      } satisfies CreateFileApprovalInput
      return c.json({
        approval: await workItemDependencies.fileProofing.createApproval(
          scope,
          actor,
          input,
          createApiMutationContext(c, principal, input),
        ),
      }, 201)
    } catch (error) {
      return toFileProofingErrorResponse(c, error)
    }
  })

  /** Assigned reviewer の approval decision を保存する endpoint です。 */
  routeApp.post('/api/teams/:teamId/issues/:issueId/approvals/:approvalId/decisions', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const { scope, actor, workItem } = await loadFileProofingRequestContext(
        c,
        principal,
        'work-item',
      )
      const canonicalWorkItem = requireCanonicalFileProofingWorkItem(workItem)
      const body = await readFileProofingJson<CreateFileApprovalDecisionInput>(c.req)
      const input = { ...body } satisfies CreateFileApprovalDecisionInput
      const decisionAuditContext = createApiMutationContext(c, principal, input)
      let resolvedCompletionTransition: FileApprovalCompletionTransition | undefined
      const resolveCompletionTransition: FileApprovalCompletionTransitionResolver = async (
        completionTransition,
      ) => {
        // The decider changes the status, so the workflow's transition actor roles apply to them.
        // A reviewer may hold no Team role; then only the assignee role can hold, so that denial
        // leaves the manager role unmet instead of blocking a decision no rule restricts. Any other
        // failure surfaces.
        const deciderContext = await requireTeamPermission(principal, scope.teamId, 'viewer')
          .catch((error: unknown) => {
            if (error instanceof ProjectDataError && error.status === 403) return undefined
            throw error
          })
        const transition = await resolveFileApprovalCompletionTransitionForDecision(
          principal.directoryId,
          scope.teamId,
          canonicalWorkItem,
          completionTransition,
          createPersonWorkflowRulePrincipal(principal, deciderContext),
        )
        // The transition was judged against the decider's roles, so a role change before the
        // decision commits fails it. The decision already writes Planning META, so only the caller's
        // member row and enterprise CONTROL revision are checked here.
        const resolved = transition && {
          ...transition,
          configurationConditionChecks: [
            ...transition.configurationConditionChecks,
            ...createPlanningCallerAuthorizationConditionChecks(
              principal,
              [],
              principal.principalKind !== 'service-account',
            ),
          ],
        }
        const withRequesterNotice = resolved
          ? await addSourceRequesterCompletionNotice(
              principal,
              scope.teamId,
              canonicalWorkItem,
              resolved,
              decisionAuditContext.correlationId,
            )
          : undefined
        resolvedCompletionTransition = withRequesterNotice
        return withRequesterNotice
      }
      const approval = await workItemDependencies.fileProofing.decideApproval(
        scope,
        actor,
        readRequiredRouteId(c.req.param('approvalId'), 'Approval ID'),
        input,
        decisionAuditContext,
        resolveCompletionTransition,
      )
      if (approval.status === 'approved' && resolvedCompletionTransition) {
        await refreshWorkItemSearchDocumentBestEffort(
          principal.directoryId,
          scope.teamId,
          canonicalWorkItem.id,
          'approval completion transition',
        )
      }
      return c.json({ approval })
    } catch (error) {
      return toFileProofingErrorResponse(c, error)
    }
  })

  /** Requester または manager が pending approval を取り消す endpoint です。 */
  routeApp.post('/api/teams/:teamId/issues/:issueId/approvals/:approvalId/cancel', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      const { scope, actor } = await loadFileProofingRequestContext(
        c,
        principal,
        'work-item',
      )
      const body = await readFileProofingJson<CancelFileApprovalInput>(c.req)
      const input = {
        expectedRevision: body.expectedRevision,
      } satisfies CancelFileApprovalInput
      return c.json({
        approval: await workItemDependencies.fileProofing.cancelApproval(
          scope,
          actor,
          readRequiredRouteId(c.req.param('approvalId'), 'Approval ID'),
          input,
          createApiMutationContext(c, principal, input),
        ),
      })
    } catch (error) {
      return toFileProofingErrorResponse(c, error)
    }
  })

  /** 現在 reviewer の未完了 approval を Workspace 横断で返す endpoint です。 */
  routeApp.get('/api/approvals/reviewer', async (c) => {
    const accessToken = readBearerAccessToken(c)
    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      return c.json(await listAuthorizedReviewerApprovals(principal, {
        ...(c.req.query('cursor') ? { cursor: c.req.query('cursor') } : {}),
        ...(c.req.query('limit') ? { limit: Number(c.req.query('limit')) } : {}),
      }))
    } catch (error) {
      return toFileProofingErrorResponse(c, error)
    }
  })

  /**
   * DynamoDB に保存されたプロジェクト遂行 Issue 一覧を返す endpoint です。
   */
  routeApp.get('/api/projects/:projectId/issues', async (c) => {
    const accessToken = readBearerAccessToken(c)
    const projectId = c.req.param('projectId')

    if (!accessToken) {
      return c.json({ message: 'Bearer token is required.' }, 401)
    }

    if (!projectId) {
      return c.json({ message: 'Project ID is required.' }, 400)
    }

    try {
      const principal = await authenticateWorkspacePrincipal(accessToken, undefined, c)
      await requireProjectPermission(principal, projectId, 'viewer')
      const includeArchived = readOptionalIncludeArchivedQuery(c.req.query('includeArchived'))
      const workItemTypeId = readOptionalProjectWorkItemTypeIdQuery(c.req.query('workItemTypeId'))

      const pageQuery = readScopedWorkItemPageQuery((name) => c.req.query(name))
      const scheduleFilter = readScopedWorkItemScheduleFilter((name) => c.req.query(name))
      const scope = {
        kind: 'project',
        id: projectId,
        includeArchived,
        ...(workItemTypeId ? { workItemTypeId } : {}),
        ...(scheduleFilter ? { scheduleFilter } : {}),
      } satisfies ScopedWorkItemListScope
      const canReadCustomerImpact = hasCustomerReadAccess(principal, { projectId })

      if (pageQuery.paged) {
        const page = await readScopedWorkItemPage(principal.directoryId, scope, pageQuery)
        const hydrated = await hydrateProjectIssuesResponse({ projectId, issues: page.issues }, principal.directoryId)
        return c.json({
          projectId,
          issues: hydrated.issues,
          canReadCustomerImpact,
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        } satisfies ProjectWorkItemListPage<TeamIssueResponseItem>)
      }

      const response = await hydrateProjectIssuesResponse({
        projectId,
        issues: await readScopedWorkItemsWithinLegacyLimit(principal.directoryId, scope),
      }, principal.directoryId)
      return c.json({
        ...response,
        canReadCustomerImpact,
      })
    } catch (error) {
      if (error instanceof CognitoServiceError) {
        return toCognitoDirectoryErrorResponse(c, error)
      }

      return toProjectDataErrorResponse(c, error)
    }
  })
}

/** Outcome of looking up the Work Item a Document element was converted into. */
type DocumentWorkItemConversionLookup =
  | {
      /** The element's Work Item exists and is returned. */
      kind: 'replayed'
      /** Response of the create, as the first conversion would have returned it. */
      response: CreateTeamIssueResponse
    }
  | {
      /** The element names a Work Item that no longer exists, so it may be converted again. */
      kind: 'stale'
      /** The reservation the new conversion replaces. */
      stale: DocumentWorkItemConversion
    }

/**
 * Reads the optional `documentSource` of a Web Work Item create body.
 *
 * @param rawBody - Untrusted create body.
 * @returns The Document element, or undefined when the body names none.
 */
function readWebWorkItemCreateDocumentSource(rawBody: unknown) {
  if (!isRecord(rawBody) || rawBody.documentSource === undefined) return undefined
  try {
    return readDocumentWorkItemSource(rawBody.documentSource)
  } catch (error) {
    throw toDocumentConversionProjectDataError(error)
  }
}

/**
 * Reads the optional `duplicateOf` of a Web Work Item create body.
 *
 * @param rawBody - Untrusted create body.
 * @returns The Work Item the create duplicates, or undefined when the body names none.
 * @throws ProjectDataError 400 when `duplicateOf` is not a Team ID and a Work Item ID.
 */
function readWebWorkItemCreateDuplicateSource(rawBody: unknown): WorkItemDuplicateSource | undefined {
  if (!isRecord(rawBody) || rawBody.duplicateOf === undefined) return undefined
  const source = rawBody.duplicateOf
  if (
    !isRecord(source) ||
    Object.keys(source).some((key) => key !== 'teamId' && key !== 'workItemId') ||
    typeof source.teamId !== 'string' ||
    source.teamId.trim() === '' ||
    typeof source.workItemId !== 'string' ||
    source.workItemId.trim() === ''
  ) {
    throw new ProjectDataError(
      400,
      'InvalidWorkItemDuplicateSource',
      'duplicateOf needs only a teamId and a workItemId.',
    )
  }
  return { teamId: source.teamId, workItemId: source.workItemId }
}

/**
 * Reads the origin a duplicate keeps from its source: the kind and channel of external text,
 * never the check, so a person checks the copy again (ADR 0148).
 *
 * @param principal - Creator, who must be able to read the source.
 * @param source - Work Item the create duplicates.
 * @returns The external origin to store, or undefined when a member wrote the source.
 * @throws ProjectDataError 404 when the source does not exist or the creator may not read it; the
 *   two read the same, so the create never tells which Work Items exist.
 */
async function readDuplicatedWorkItemOrigin(
  principal: WorkspacePrincipal,
  source: WorkItemDuplicateSource,
): Promise<ExternalWorkItemOrigin | undefined> {
  /** Builds the one answer for a missing source and for one the creator cannot read. */
  const notFound = () => new ProjectDataError(
    404,
    'WorkItemDuplicateSourceNotFound',
    'The Work Item to duplicate was not found.',
  )
  // The create's principal lists only the target Team's Enterprise access. As for a created Work
  // Item, the source Team is checked with `teams.read`, now evaluated for that Team, and its
  // Projects with `work-items.read` across every Team.
  const readPrincipal = await createWorkItemScheduleScopedPrincipal(principal, 'viewer')
  try {
    const teamContext = await requireTeamPermission(
      withEnterpriseTeamRead(principal, readPrincipal, source.teamId),
      source.teamId,
      'viewer',
    )
    const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
      principal.directoryId,
      source.teamId,
      source.workItemId,
      { consistentIssueRead: true, includeEvents: false },
    ).catch((error: unknown) => {
      if (isTeamIssueNotFoundError(error)) return undefined
      throw error
    })
    if (!detail) throw notFound()
    const readContext: TeamPermissionContext = principal.isSystemAdmin || teamContext.directTeamGrant
      ? teamContext
      : {
          ...teamContext,
          projectAccesses: selectTeamProjectScopeAccesses(
            await getEffectiveProjectScopeAccessList(readPrincipal),
            teamContext.team,
          ),
        }
    requireAssignedProjectPermission(readPrincipal, readContext, detail.issue.assignedProjectId, 'viewer')
    if (!createProjectReadCheck(readPrincipal, readContext)(detail.issue.assignedProjectId)) throw notFound()
    const origin = detail.issue.origin
    return origin && origin.kind !== 'member' ? { kind: origin.kind, channel: origin.channel } : undefined
  } catch (error) {
    if (
      (error instanceof ProjectDataError || error instanceof WorkspaceAccessError) &&
      (error.status === 403 || error.status === 404)
    ) {
      throw notFound()
    }
    throw error
  }
}

/**
 * Gives the Team check of a duplicate's source the creator's own `teams.read` on that Team, which
 * the create's principal does not list because it was authorized for the target Team only.
 *
 * @param principal - Creator as authenticated for the create.
 * @param readPrincipal - Creator rebuilt from `work-items.read` across every Team.
 * @param teamId - Team of the source Work Item.
 * @returns The principal to check the source Team with.
 */
function withEnterpriseTeamRead(
  principal: WorkspacePrincipal,
  readPrincipal: WorkspacePrincipal,
  teamId: string,
): WorkspacePrincipal {
  if (!principal.enterpriseAuthorizationEvaluation || principal.isSystemAdmin) return principal
  const teamRead = hasEnterprisePermissionAtResource(
    principal,
    'teams.read',
    { workspaceId: principal.directoryId, kind: 'team', targetId: teamId },
  )
  return {
    ...readPrincipal,
    enterpriseTeamAccesses: teamRead ? [{ teamId, permissions: ['teams.read'] }] : [],
  }
}

/**
 * Converts a Documents error raised while converting an element to a Work Item route error, so
 * it keeps its status and code.
 *
 * @param error - Error from the Documents module.
 * @returns The error to throw.
 */
function toDocumentConversionProjectDataError(error: unknown): unknown {
  return error instanceof DocumentError
    ? new ProjectDataError(error.status, error.code, error.message)
    : error
}

/**
 * Finds the Work Item a Document element was already converted into, by any member (ADR 0151).
 *
 * @param principal - Creator.
 * @param source - Checklist item or Whiteboard note.
 * @param correlationId - Correlation ID of the request, for the search projection repair.
 * @returns The Work Item to return, a reservation whose Work Item is gone, or undefined when the
 *   element was never converted.
 */
async function replayDocumentWorkItemConversion(
  principal: WorkspacePrincipal,
  source: DocumentWorkItemSource,
  correlationId: string | undefined,
): Promise<DocumentWorkItemConversionLookup | undefined> {
  const reserved = await workItemDependencies.documents.findWorkItemConversion(principal.directoryId, source)
    .catch((error: unknown) => {
      throw toDocumentConversionProjectDataError(error)
    })
  if (!reserved) return undefined
  // Only an editor of the Document converts its elements, so only an editor learns which Work
  // Item an element became.
  await requireDocumentWorkItemConversionEditor(principal, source.documentId)
  const detail = await workItemDependencies.teamIssues.getTeamIssueDetail(
    principal.directoryId,
    reserved.teamId,
    reserved.workItemId,
    { consistentIssueRead: true, includeEvents: false },
  ).catch((error: unknown) => {
    if (isTeamIssueNotFoundError(error)) return undefined
    throw error
  })
  if (!detail) return { kind: 'stale', stale: reserved }
  await requireCreatedWorkItemReadable(principal, reserved.teamId, detail.issue.assignedProjectId)
  // The caller links the returned Work Item to the element, so it must also be a relation target
  // the Documents write accepts. Otherwise the reservation would hand back a Work Item, possibly
  // in another Team, that the Document could never link.
  await requireDocumentConversionLinkable(principal, reserved.teamId, reserved.workItemId)
  const response = await hydrateCreateTeamIssueResponse({ issue: detail.issue }, principal.directoryId)
  await repairReplayedWorkItemSearchDocumentBestEffort(
    principal.directoryId,
    reserved.teamId,
    reserved.workItemId,
    'Work Item creation',
    correlationId,
  )
  return { kind: 'replayed', response }
}

/**
 * Requires that a Work Item a conversion returns is a relation target the Documents write that
 * links it to the element accepts, as every conversion result is linked next.
 *
 * @param principal - Creator.
 * @param teamId - Team of the Work Item.
 * @param workItemId - Work Item ID within the Team.
 * @throws ProjectDataError 403 `DocumentRelationTargetDenied`, or 409 when the Work Item is gone.
 */
async function requireDocumentConversionLinkable(
  principal: WorkspacePrincipal,
  teamId: string,
  workItemId: string,
) {
  try {
    // Reading the Documents principal can also fail with a Documents error, such as an
    // authorization change while it is read, so both share the conversion's error mapping.
    await validateDocumentRelationTargets(await toDocumentApiPrincipal(principal), [{
      kind: 'work-item',
      workItemId: `team/${teamId}/issue/${workItemId}`,
    }])
  } catch (error) {
    throw toDocumentConversionProjectDataError(error)
  }
}

/**
 * Requires that the creator can edit the Document an element belongs to.
 *
 * @param principal - Creator.
 * @param documentId - Document that holds the element.
 * @throws ProjectDataError 403 `DocumentEditDenied`, or 404 when the Document cannot be read.
 */
async function requireDocumentWorkItemConversionEditor(principal: WorkspacePrincipal, documentId: string) {
  // Reading the creator's access can fail with a Documents error too, such as an authorization
  // change while it is read, so it shares the conversion's error mapping with the Document read.
  const document = await createWorkspaceSearchContext(principal)
    .then(({ documentAccess }) => workItemDependencies.documents.get({
      workspaceId: principal.directoryId,
      documentId,
      access: documentAccess,
    }))
    .catch((error: unknown) => {
      throw toDocumentConversionProjectDataError(error)
    })
  if (!document.capabilities.canEdit) {
    throw new ProjectDataError(403, 'DocumentEditDenied', 'Document edit access is denied.')
  }
}

/**
 * Builds the transaction items that reserve a Document element for the Work Item being created.
 * The creator must be able to edit the Document now, and the element must still exist.
 *
 * @param principal - Creator.
 * @param reservation - Element, the Work Item it is reserved for, and any stale reservation.
 * @returns Reservation put and Document row guards, and the creator's authorization generations
 *   the Work Item create fences.
 */
async function prepareDocumentWorkItemConversion(
  principal: WorkspacePrincipal,
  reservation: {
    /** Checklist item or Whiteboard note. */
    source: DocumentWorkItemSource
    /** Team of the new Work Item. */
    teamId: string
    /** Project of the new Work Item, when it is assigned to one. */
    assignedProjectId: string | undefined
    /** Deterministic ID of the new Work Item. */
    workItemId: string
    /** Reservation whose Work Item no longer exists. */
    replacing?: DocumentWorkItemConversion
  },
) {
  const { assignedProjectId, ...reserved } = reservation
  try {
    // The caller links the new Work Item to the element next, and the reservation keeps the
    // element on it, so a Work Item the Document could not link is never created.
    const documentPrincipal = await toDocumentApiPrincipal(principal)
    // The reservation fixes every later conversion of the element on this Work Item, so the
    // creator's own right to create it in the Team and Project is checked again here, from the
    // same Planning generation the create fences.
    const teamAccess = await requireTeamPermission(principal, reservation.teamId, 'member')
    requireAssignedProjectPermission(principal, teamAccess, assignedProjectId, 'member')
    await requireDocumentWorkItemTargetLinkable(documentPrincipal, reservation.teamId, assignedProjectId)
    const { documentAccess, planningRevision } = await createWorkspaceSearchContext(principal)
    // The create fences one Planning generation, so the create permission, the target check, and
    // the Document access must all come from it; a change in between is reported rather than
    // fenced past.
    if ((documentPrincipal.authorizationSnapshots ?? []).some((snapshot) =>
      snapshot.planningRevision !== undefined && snapshot.planningRevision !== planningRevision
    )) {
      throw new ProjectDataError(
        409,
        'DocumentAuthorizationChanged',
        'Document authorization changed. Reload and try again.',
      )
    }
    const contribution = await workItemDependencies.documents.prepareWorkItemConversionTransactWrite({
      workspaceId: principal.directoryId,
      access: documentAccess,
      createdAt: new Date().toISOString(),
      ...reserved,
    })
    return {
      transactItems: contribution.transactItems,
      deletedWorkItemGuard: contribution.deletedWorkItemGuard,
      // The Work Item adapter folds the Planning generation into its own Planning increment.
      authorizationSnapshot: createWorkItemAuthorizationSnapshot(principal, planningRevision),
    }
  } catch (error) {
    throw toDocumentConversionProjectDataError(error)
  }
}

/**
 * Requires that the creator may read a Work Item a retry returns, as the detail GET does.
 *
 * A create route is authorized with `work-items.write`, which under Enterprise roles can grant
 * Project membership without `work-items.read`, and its Team context lists only the Projects
 * the creator may write. A retry returns the stored row as it is now, possibly in another
 * Project, so it is checked against a context built from the creator's read permission.
 *
 * @param principal - Creator, as authorized for the create route.
 * @param teamId - Team that owns the Work Item.
 * @param assignedProjectId - Project the Work Item is assigned to now, if any.
 * @returns Nothing once the creator may read the Work Item.
 * @throws ProjectDataError 403 when the creator may not read the Work Item.
 */
async function requireCreatedWorkItemReadable(
  principal: WorkspacePrincipal,
  teamId: string,
  assignedProjectId: string | undefined,
) {
  // The Team itself is checked with the creator's own Team grant; only the Project list is
  // rebuilt from `work-items.read`, which keeps a Team without Projects readable.
  const teamContext = await requireTeamPermission(principal, teamId, 'viewer')
  const readPrincipal = await createWorkItemScheduleScopedPrincipal(principal, 'viewer')
  const readContext: TeamPermissionContext = principal.isSystemAdmin || teamContext.directTeamGrant
    ? teamContext
    : {
        ...teamContext,
        projectAccesses: selectTeamProjectScopeAccesses(
          await getEffectiveProjectScopeAccessList(readPrincipal),
          teamContext.team,
        ),
      }
  requireAssignedProjectPermission(readPrincipal, readContext, assignedProjectId, 'viewer')
  if (!createProjectReadCheck(readPrincipal, readContext)(assignedProjectId)) {
    throw new ProjectDataError(403, 'ProjectAccessDenied', 'Work Item read access is denied.')
  }
}

/** Deepest nesting a Work Item create body may have; real bodies stay far below it. */
const MAX_WEB_WORK_ITEM_CREATE_DEPTH = 32

/**
 * Checks whether a create body nests deeper than the request digest walks.
 *
 * @param value - Part of the untrusted create body.
 * @param depth - Nesting depth of `value`.
 * @returns True when some array or object lies deeper than the limit.
 */
function exceedsWebWorkItemCreateDepth(value: unknown, depth: number): boolean {
  if (typeof value !== 'object' || value === null) return false
  if (depth >= MAX_WEB_WORK_ITEM_CREATE_DEPTH) return true
  return Object.values(value).some((entry) => exceedsWebWorkItemCreateDepth(entry, depth + 1))
}

/**
 * Checks whether a create body holds a number JSON cannot write back, such as `1e400`.
 *
 * The request digest writes such a number as `null`, so a retry that changed `null` to it
 * would otherwise match the first send.
 *
 * @param value - Part of the untrusted create body, already checked for depth.
 * @returns True when some number in it is not finite.
 */
function containsNonFiniteWebWorkItemCreateNumber(value: unknown): boolean {
  if (typeof value === 'number') return !Number.isFinite(value)
  if (typeof value !== 'object' || value === null) return false
  return Object.values(value).some(containsNonFiniteWebWorkItemCreateNumber)
}

/**
 * Reads the Idempotency-Key of a Work Item create after checking the body the digest walks.
 *
 * @param header - Raw Idempotency-Key header.
 * @param input - Public create fields as the client sent them.
 * @returns The trimmed key, or undefined when the request has none.
 */
function readWebWorkItemCreateIdempotencyKey(header: string | undefined, input: unknown): string | undefined {
  const idempotencyKey = header?.trim()
  if (!idempotencyKey) return undefined
  // The digest walks the body recursively, so a body no valid create nests this deeply is
  // rejected with 400 before it can exhaust the stack.
  if (exceedsWebWorkItemCreateDepth(input, 0)) {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Work Item body is nested too deeply.')
  }
  // Refused before a stored create is looked up, as a create without a key refuses it later.
  if (containsNonFiniteWebWorkItemCreateNumber(input)) {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Work Item body has a number that is not finite.')
  }
  return idempotencyKey
}
